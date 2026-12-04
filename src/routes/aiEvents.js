// src/routes/aiEvents.js
const { PutCommand, QueryCommand, DeleteCommand, UpdateCommand } = require("@aws-sdk/lib-dynamodb");
const { docClient, TABLE_NAME } = require("../utils/db");
const firebaseAdmin = require("../utils/firebaseAdmin");
const { sanitizePhone } = require("../utils/helpers");
const { verifyToken } = require("./customer");
const crypto = require("crypto");

const PUSH_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const CUSTOMER_PUSH_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days
const DEFERRED_LINK_TTL_SECONDS = 15 * 60; // 15 minutes
const FCM_MULTICAST_LIMIT = 500;
const PENDING_EVENT_STATUSES = new Set(["active", "selection_in_progress"]);
const BROADCAST_AUDIENCES = new Set([
  "all_devices",
  "pending_clients",
  "specific_client",
  "ai_event",
  "direct_token"
]);
const INVALID_TOKEN_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token"
]);

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function extractClientIp(headers, requestContext) {
  const forwarded = headers?.["x-forwarded-for"] || headers?.["X-Forwarded-For"] || "";
  const firstForwarded = typeof forwarded === "string" ? forwarded.split(",")[0].trim() : "";
  return (
    firstForwarded ||
    requestContext?.identity?.sourceIp ||
    requestContext?.http?.sourceIp ||
    "unknown"
  );
}

/**
 * Paginated query by PK and optional SK prefix.
 */
async function queryAllByPk(pk, skPrefix = null) {
  const items = [];
  let lastEvaluatedKey;
  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: skPrefix ? "PK = :pk AND begins_with(SK, :skPrefix)" : "PK = :pk",
        ExpressionAttributeValues: skPrefix
          ? { ":pk": pk, ":skPrefix": skPrefix }
          : { ":pk": pk },
        ExclusiveStartKey: lastEvaluatedKey
      })
    );
    items.push(...(res.Items || []));
    lastEvaluatedKey = res.LastEvaluatedKey;
  } while (lastEvaluatedKey);
  return items;
}

/**
 * Paginated query across GSI1 by GSI1_PK.
 */
async function queryAllByGsi1(typePk) {
  const items = [];
  let lastEvaluatedKey;
  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: "GSI1",
        KeyConditionExpression: "GSI1_PK = :typePk",
        ExpressionAttributeValues: { ":typePk": typePk },
        ExclusiveStartKey: lastEvaluatedKey
      })
    );
    items.push(...(res.Items || []));
    lastEvaluatedKey = res.LastEvaluatedKey;
  } while (lastEvaluatedKey);
  return items;
}

/**
 * Filters active, non-expired push device items and deduplicates by deviceToken.
 */
function filterActivePushItems(items) {
  const nowEpochSec = Math.floor(Date.now() / 1000);
  const seen = new Set();
  const active = [];
  for (const item of items) {
    if (!item || typeof item.deviceToken !== "string") continue;
    const token = item.deviceToken.trim();
    if (!token || seen.has(token)) continue;
    if (item.ttl && item.ttl <= nowEpochSec) continue;
    seen.add(token);
    active.push({ ...item, deviceToken: token });
  }
  return active;
}

/**
 * Deletes stale FCM token records in batches of 25 along with global/phone mirrors.
 */
async function deleteStaleTokenItems(staleItems) {
  let cleanedCount = 0;
  for (let i = 0; i < staleItems.length; i += 25) {
    const deleteBatch = staleItems.slice(i, i + 25);
    await Promise.all(
      deleteBatch.map(async (item) => {
        if (!item?.PK || !item?.SK) return;
        await docClient.send(
          new DeleteCommand({
            TableName: TABLE_NAME,
            Key: { PK: item.PK, SK: item.SK }
          })
        );
        cleanedCount += 1;

        const tokenHash = item.tokenHash || (item.deviceToken ? sha256(item.deviceToken) : null);
        if (!tokenHash) return;

        if (item.PK !== "PUSH_DEVICES#ALL") {
          await docClient
            .send(
              new DeleteCommand({
                TableName: TABLE_NAME,
                Key: { PK: "PUSH_DEVICES#ALL", SK: `TOKEN#${tokenHash}` }
              })
            )
            .catch(() => {});
        } else if (item.customerPhone) {
          await docClient
            .send(
              new DeleteCommand({
                TableName: TABLE_NAME,
                Key: { PK: `PHONE#${item.customerPhone}`, SK: `PUSH#${tokenHash}` }
              })
            )
            .catch(() => {});
        }
      })
    );
  }
  return cleanedCount;
}

/**
 * Sends FCM multicast in chunks of 500 and removes unregistered/invalid tokens.
 */
async function sendFcmMulticast({ items, title, body, data }) {
  let sentCount = 0;
  let failedCount = 0;
  const staleItems = [];
  const errors = [];

  for (let i = 0; i < items.length; i += FCM_MULTICAST_LIMIT) {
    const chunk = items.slice(i, i + FCM_MULTICAST_LIMIT);
    const multicastMessage = {
      tokens: chunk.map((item) => item.deviceToken),
      notification: { title, body },
      data,
      android: { priority: "high" },
      apns: {
        payload: {
          aps: {
            sound: "default"
          }
        }
      }
    };

    const batchResponse = await firebaseAdmin.messaging().sendEachForMulticast(multicastMessage);
    sentCount += batchResponse.successCount || 0;
    failedCount += batchResponse.failureCount || 0;

    (batchResponse.responses || []).forEach((resp, idx) => {
      if (!resp.success) {
        if (resp.error?.code && errors.length < 5) {
          errors.push(`${resp.error.code}: ${resp.error.message || ""}`.trim());
        }
        if (chunk[idx]?.PK && chunk[idx]?.SK && INVALID_TOKEN_CODES.has(resp.error?.code)) {
          staleItems.push(chunk[idx]);
        }
      }
    });
  }

  const cleanedCount = await deleteStaleTokenItems(staleItems);
  return { sentCount, failedCount, cleanedCount, errors };
}

/**
 * Persists a sent push summary entry under ADMIN#PUSH_HISTORY.
 */
async function recordPushHistory({
  audience,
  targetId,
  title,
  body,
  route,
  templateId,
  registeredDevices,
  sentCount,
  failedCount,
  cleanedCount,
  errors
}) {
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const historyItem = {
    PK: "ADMIN#PUSH_HISTORY",
    SK: `HIST#${createdAt}#${id}`,
    GSI1_PK: "TYPE#PUSH_HISTORY",
    GSI1_SK: `DATE#${createdAt}`,
    id,
    audience,
    targetId: targetId || null,
    title,
    body,
    route: route || "/",
    templateId: templateId || null,
    registeredDevices,
    sentCount,
    failedCount,
    cleanedCount,
    errors,
    createdAt
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: historyItem
    })
  );

  return historyItem;
}

/**
 * Upserts a token record into PUSH_DEVICES#ALL without wiping existing customerPhone/lastEventId.
 */
async function upsertGlobalPushDevice({
  deviceToken,
  tokenHash,
  platform,
  nowIso,
  expiresAt,
  ttl,
  customerPhone = null,
  lastEventId = null
}) {
  const setClauses = [
    "GSI1_PK = :gsiPk",
    "GSI1_SK = :gsiSk",
    "deviceToken = :dt",
    "tokenHash = :th",
    "platform = :pf",
    "updatedAt = :u",
    "expiresAt = :exp",
    "#ttl = :ttl"
  ];
  const values = {
    ":gsiPk": "TYPE#PUSH_DEVICE",
    ":gsiSk": `DEVICE#${nowIso}`,
    ":dt": deviceToken,
    ":th": tokenHash,
    ":pf": platform,
    ":u": nowIso,
    ":exp": expiresAt,
    ":ttl": ttl
  };

  if (customerPhone) {
    setClauses.push("customerPhone = :cp");
    values[":cp"] = customerPhone;
  }
  if (lastEventId) {
    setClauses.push("lastEventId = :le");
    values[":le"] = lastEventId;
  }

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: "PUSH_DEVICES#ALL",
        SK: `TOKEN#${tokenHash}`
      },
      UpdateExpression: `SET ${setClauses.join(", ")}`,
      ExpressionAttributeNames: { "#ttl": "ttl" },
      ExpressionAttributeValues: values
    })
  );
}

/**
 * 1. Subscribe device FCM token to an AI event
 * Path: POST /api/v1/public/ai-events/:eventId/subscribe
 */
exports.subscribeAiEvent = async (eventId, body, sendResponse) => {
  const cleanEventId = String(eventId || "").trim();
  const deviceToken = typeof body?.deviceToken === "string" ? body.deviceToken.trim() : "";
  const platform = String(body?.platform || "unknown").trim().toLowerCase() || "unknown";

  if (!cleanEventId || !deviceToken) {
    return sendResponse(400, { error: "eventId and deviceToken are required" });
  }

  const tokenHash = sha256(deviceToken);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + PUSH_TTL_SECONDS * 1000).toISOString();
  const ttl = Math.floor(nowMs / 1000) + PUSH_TTL_SECONDS;

  await Promise.all([
    docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: `AI_EVENT#${cleanEventId}`,
          SK: `PUSH#${tokenHash}`,
          GSI1_PK: "TYPE#AI_PUSH",
          GSI1_SK: `EVENT#${cleanEventId}#${nowIso}`,
          eventId: cleanEventId,
          deviceToken,
          tokenHash,
          platform,
          createdAt: nowIso,
          updatedAt: nowIso,
          expiresAt,
          ttl
        }
      })
    ),
    upsertGlobalPushDevice({
      deviceToken,
      tokenHash,
      platform,
      nowIso,
      expiresAt,
      ttl,
      lastEventId: cleanEventId
    })
  ]);

  return sendResponse(200, {
    message: "Subscribed to event notifications",
    eventId: cleanEventId,
    subscribed: true
  });
};

/**
 * 2. Unsubscribe device FCM token from an AI event
 * Path: POST /api/v1/public/ai-events/:eventId/unsubscribe
 */
exports.unsubscribeAiEvent = async (eventId, body, sendResponse) => {
  const cleanEventId = String(eventId || "").trim();
  const deviceToken = typeof body?.deviceToken === "string" ? body.deviceToken.trim() : "";

  if (!cleanEventId || !deviceToken) {
    return sendResponse(400, { error: "eventId and deviceToken are required" });
  }

  const tokenHash = sha256(deviceToken);

  await docClient.send(
    new DeleteCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `AI_EVENT#${cleanEventId}`,
        SK: `PUSH#${tokenHash}`
      }
    })
  );

  return sendResponse(200, {
    message: "Unsubscribed from event notifications",
    eventId: cleanEventId,
    unsubscribed: true
  });
};

/**
 * 3. Notify all subscribed guests of an AI event via FCM multicast (Admin)
 * Path: POST /api/v1/admin/ai-events/:eventId/notify
 */
exports.notifyAiEventGuests = async (eventId, sendResponse) => {
  const cleanEventId = String(eventId || "").trim();
  if (!cleanEventId) {
    return sendResponse(400, { error: "eventId is required" });
  }

  const items = await queryAllByPk(`AI_EVENT#${cleanEventId}`, "PUSH#");
  const activeItems = filterActivePushItems(items);

  if (activeItems.length === 0) {
    return sendResponse(200, {
      message: "No subscribed devices found for this event",
      sentCount: 0,
      failedCount: 0,
      cleanedCount: 0
    });
  }

  if (!firebaseAdmin.apps?.[0]?.options?.credential) {
    return sendResponse(500, {
      error: "Firebase Admin credentials not configured for FCM messaging"
    });
  }

  const { sentCount, failedCount, cleanedCount } = await sendFcmMulticast({
    items: activeItems,
    title: "New photos added!",
    body: `New photos from ${cleanEventId} are live — your new moments may be available. Tap to check!`,
    data: {
      route: "/ai-search",
      eventId: String(cleanEventId)
    }
  });

  return sendResponse(200, {
    sentCount,
    failedCount,
    cleanedCount
  });
};

/**
 * 4. Store deferred deep link signal before App Store / Play Store redirect
 * Path: POST /api/v1/public/deferred-link
 */
exports.createDeferredLink = async (body, headers, requestContext, sendResponse) => {
  const { route, eventId, platform, timezone, screenWidth, screenHeight } = body || {};

  if (!route && !eventId) {
    return sendResponse(400, { error: "route or eventId is required" });
  }

  const clientIp = extractClientIp(headers, requestContext);
  const ipHash = sha256(clientIp);
  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + DEFERRED_LINK_TTL_SECONDS * 1000).toISOString();
  const ttl = Math.floor(nowMs / 1000) + DEFERRED_LINK_TTL_SECONDS;
  const id = crypto.randomUUID();
  const normalizedPlatform = String(platform || "unknown").trim().toLowerCase() || "unknown";
  const resolvedRoute = route
    ? String(route)
    : `/ai-search?eventId=${encodeURIComponent(String(eventId))}`;

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: "DEFERRED_LINK#RECENT",
        SK: `LINK#${createdAt}#${id}`,
        id,
        route: resolvedRoute,
        eventId: eventId !== undefined && eventId !== null ? String(eventId) : null,
        platform: normalizedPlatform,
        timezone: timezone ? String(timezone) : null,
        screenWidth: screenWidth !== undefined && screenWidth !== null ? Number(screenWidth) || null : null,
        screenHeight: screenHeight !== undefined && screenHeight !== null ? Number(screenHeight) || null : null,
        ipHash,
        createdAt,
        expiresAt,
        ttl,
        claimed: false
      }
    })
  );

  return sendResponse(201, {
    message: "Deferred link stored",
    id,
    expiresAt
  });
};

/**
 * 5. Claim matching deferred deep link on first native app launch
 * Path: POST /api/v1/public/deferred-link/claim
 */
exports.claimDeferredLink = async (body, headers, requestContext, sendResponse) => {
  const { platform, timezone, screenWidth } = body || {};

  const clientIp = extractClientIp(headers, requestContext);
  const ipHash = sha256(clientIp);
  const reqPlatform = platform ? String(platform).trim().toLowerCase() : null;
  const reqTimezone = timezone ? String(timezone) : null;
  const reqScreenWidth =
    screenWidth !== undefined && screenWidth !== null ? Number(screenWidth) || null : null;
  const nowMs = Date.now();

  const res = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
      ExpressionAttributeValues: {
        ":pk": "DEFERRED_LINK#RECENT",
        ":skPrefix": "LINK#"
      },
      ScanIndexForward: false,
      Limit: 50
    })
  );

  const candidates = (res.Items || []).filter((item) => {
    if (!item || item.claimed) return false;
    if (item.expiresAt && Date.parse(item.expiresAt) <= nowMs) return false;
    if (item.ipHash !== ipHash) return false;
    if (
      reqPlatform &&
      reqPlatform !== "unknown" &&
      item.platform &&
      item.platform !== "unknown" &&
      item.platform !== reqPlatform
    ) {
      return false;
    }
    return true;
  });

  if (candidates.length === 0) {
    return sendResponse(200, { found: false });
  }

  let best = candidates[0];
  let bestScore = -1;
  for (const cand of candidates) {
    let score = 0;
    if (reqTimezone && cand.timezone && cand.timezone === reqTimezone) score += 2;
    if (reqScreenWidth && cand.screenWidth && Number(cand.screenWidth) === reqScreenWidth) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }

  try {
    await docClient.send(
      new DeleteCommand({
        TableName: TABLE_NAME,
        Key: { PK: best.PK, SK: best.SK },
        ConditionExpression: "attribute_exists(PK)"
      })
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      return sendResponse(200, { found: false });
    }
    throw err;
  }

  return sendResponse(200, {
    found: true,
    route: best.route,
    eventId: best.eventId || null
  });
};

/**
 * 6. Register device FCM token globally on native app launch (for admin test & diagnostics)
 * Path: POST /api/v1/public/push-devices/register
 */
exports.registerPushDevice = async (body, sendResponse) => {
  const deviceToken = typeof body?.deviceToken === "string" ? body.deviceToken.trim() : "";
  const platform = String(body?.platform || "unknown").trim().toLowerCase() || "unknown";

  if (!deviceToken) {
    return sendResponse(400, { error: "deviceToken is required" });
  }

  const tokenHash = sha256(deviceToken);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + PUSH_TTL_SECONDS * 1000).toISOString();
  const ttl = Math.floor(nowMs / 1000) + PUSH_TTL_SECONDS;

  await upsertGlobalPushDevice({
    deviceToken,
    tokenHash,
    platform,
    nowIso,
    expiresAt,
    ttl
  });

  return sendResponse(200, {
    registered: true,
    platform,
    updatedAt: nowIso
  });
};

/**
 * 7. Trigger a test FCM push notification from Admin Dashboard
 * Path: POST /api/v1/admin/push/test
 */
exports.sendTestPush = async (body, sendResponse) => {
  const cleanEventId = typeof body?.eventId === "string" ? body.eventId.trim() : "";
  const directToken = typeof body?.deviceToken === "string" ? body.deviceToken.trim() : "";
  const customTitle = typeof body?.title === "string" ? body.title.trim() : "";
  const customBody = typeof body?.body === "string" ? body.body.trim() : "";

  let activeItems = [];
  let targetScope = "all_devices";

  if (directToken) {
    targetScope = "direct_token";
    activeItems = [{ deviceToken: directToken, PK: null, SK: null }];
  } else {
    const queryPk = cleanEventId ? `AI_EVENT#${cleanEventId}` : "PUSH_DEVICES#ALL";
    const queryPrefix = cleanEventId ? "PUSH#" : "TOKEN#";
    targetScope = cleanEventId ? `event:${cleanEventId}` : "all_devices";

    const items = await queryAllByPk(queryPk, queryPrefix);
    activeItems = filterActivePushItems(items);
  }

  if (activeItems.length === 0) {
    return sendResponse(200, {
      targetScope,
      registeredDevices: 0,
      sentCount: 0,
      failedCount: 0,
      cleanedCount: 0,
      errors: [],
      message: cleanEventId
        ? `No subscribed devices found for event "${cleanEventId}".`
        : "No push-registered app devices found yet. Open the YogiStudio app on a phone and allow notifications first."
    });
  }

  if (!firebaseAdmin.apps?.[0]?.options?.credential) {
    return sendResponse(500, {
      error: "Firebase Admin credentials not configured for FCM messaging"
    });
  }

  const title = customTitle || "Yogi Studio Test Notification";
  const notificationBody =
    customBody ||
    (cleanEventId
      ? `Test notification for ${cleanEventId} — push notifications are working!`
      : "Push notifications from Yogi Studio Admin Portal are working!");

  const { sentCount, failedCount, cleanedCount, errors } = await sendFcmMulticast({
    items: activeItems,
    title,
    body: notificationBody,
    data: {
      route: cleanEventId ? "/ai-search" : "/",
      ...(cleanEventId ? { eventId: String(cleanEventId) } : {}),
      test: "true"
    }
  });

  return sendResponse(200, {
    targetScope,
    registeredDevices: activeItems.length,
    sentCount,
    failedCount,
    cleanedCount,
    errors,
    message:
      sentCount > 0
        ? `Sent test notification to ${sentCount} device(s).`
        : "Push attempt completed with 0 deliveries."
  });
};

/**
 * 8. Bind a logged-in customer's FCM token to their PHONE#<phone> partition (90d TTL)
 * Path: POST /api/v1/customer/push/register
 */
exports.registerCustomerPush = async (body, headers, sendResponse) => {
  const decoded = verifyToken(headers);
  if (!decoded || !decoded.phone) {
    return sendResponse(401, { error: "Unauthorized or expired token" });
  }

  const cleanPhone = sanitizePhone(String(decoded.phone));
  if (!cleanPhone) {
    return sendResponse(401, { error: "Unauthorized or expired token" });
  }

  const deviceToken = typeof body?.deviceToken === "string" ? body.deviceToken.trim() : "";
  const platform = String(body?.platform || "unknown").trim().toLowerCase() || "unknown";

  if (!deviceToken) {
    return sendResponse(400, { error: "deviceToken is required" });
  }

  const tokenHash = sha256(deviceToken);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + CUSTOMER_PUSH_TTL_SECONDS * 1000).toISOString();
  const ttl = Math.floor(nowMs / 1000) + CUSTOMER_PUSH_TTL_SECONDS;

  await Promise.all([
    docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: `PHONE#${cleanPhone}`,
          SK: `PUSH#${tokenHash}`,
          GSI1_PK: "TYPE#CUSTOMER_PUSH",
          GSI1_SK: `PHONE#${cleanPhone}#${nowIso}`,
          customerPhone: cleanPhone,
          deviceToken,
          tokenHash,
          platform,
          createdAt: nowIso,
          updatedAt: nowIso,
          expiresAt,
          ttl
        }
      })
    ),
    upsertGlobalPushDevice({
      deviceToken,
      tokenHash,
      platform,
      nowIso,
      expiresAt,
      ttl,
      customerPhone: cleanPhone
    })
  ]);

  return sendResponse(200, {
    registered: true,
    phone: cleanPhone,
    platform,
    updatedAt: nowIso
  });
};

/**
 * 9. Unbind customer push token on Sign Out (best-effort)
 * Path: POST /api/v1/customer/push/unregister
 */
exports.unregisterCustomerPush = async (body, headers, sendResponse) => {
  const decoded = verifyToken(headers);
  if (!decoded || !decoded.phone) {
    return sendResponse(401, { error: "Unauthorized or expired token" });
  }

  const cleanPhone = sanitizePhone(String(decoded.phone));
  if (!cleanPhone) {
    return sendResponse(401, { error: "Unauthorized or expired token" });
  }

  const deviceToken = typeof body?.deviceToken === "string" ? body.deviceToken.trim() : "";
  const removeGlobal = body?.removeGlobal === true;

  if (!deviceToken && body?.all !== true) {
    return sendResponse(400, { error: "deviceToken is required" });
  }

  if (deviceToken) {
    const tokenHash = sha256(deviceToken);
    const ops = [
      docClient.send(
        new DeleteCommand({
          TableName: TABLE_NAME,
          Key: { PK: `PHONE#${cleanPhone}`, SK: `PUSH#${tokenHash}` }
        })
      )
    ];
    if (removeGlobal) {
      ops.push(
        docClient.send(
          new DeleteCommand({
            TableName: TABLE_NAME,
            Key: { PK: "PUSH_DEVICES#ALL", SK: `TOKEN#${tokenHash}` }
          })
        )
      );
    }
    await Promise.all(ops);
    return sendResponse(200, { unregistered: true, phone: cleanPhone });
  }

  const phonePushItems = await queryAllByPk(`PHONE#${cleanPhone}`, "PUSH#");
  let removedCount = 0;
  for (let i = 0; i < phonePushItems.length; i += 25) {
    const batch = phonePushItems.slice(i, i + 25);
    await Promise.all(
      batch.map(async (item) => {
        await docClient.send(
          new DeleteCommand({
            TableName: TABLE_NAME,
            Key: { PK: item.PK, SK: item.SK }
          })
        );
        removedCount += 1;
        if (removeGlobal) {
          const hash = item.tokenHash || (item.deviceToken ? sha256(item.deviceToken) : null);
          if (hash) {
            await docClient
              .send(
                new DeleteCommand({
                  TableName: TABLE_NAME,
                  Key: { PK: "PUSH_DEVICES#ALL", SK: `TOKEN#${hash}` }
                })
              )
              .catch(() => {});
          }
        }
      })
    );
  }

  return sendResponse(200, { unregistered: true, phone: cleanPhone, removedCount });
};

/**
 * 10. Per-User Selection Reminder Push (Admin)
 * Path: POST /api/v1/admin/users/:phone/remind
 */
exports.remindUserSelection = async (phone, body, sendResponse) => {
  const cleanPhone = sanitizePhone(String(phone || ""));
  if (!cleanPhone) {
    return sendResponse(400, { error: "Valid phone number is required" });
  }

  const payload = body || {};
  const requestedEventId =
    payload.eventId !== undefined && payload.eventId !== null ? String(payload.eventId).trim() : "";
  const requestedEventName = typeof payload.eventName === "string" ? payload.eventName.trim() : "";
  const requestedUserName = typeof payload.userName === "string" ? payload.userName.trim() : "";
  const customMessage = typeof payload.message === "string" ? payload.message.trim() : "";

  const userItems = await queryAllByPk(`PHONE#${cleanPhone}`);
  const pushItems = userItems.filter((item) => String(item.SK || "").startsWith("PUSH#"));
  const activeItems = filterActivePushItems(pushItems);

  if (activeItems.length === 0) {
    return sendResponse(200, {
      phone: cleanPhone,
      registeredDevices: 0,
      sentCount: 0,
      failedCount: 0,
      cleanedCount: 0,
      errors: [],
      message: "Client hasn't opened the YogiStudio mobile app or enabled notifications yet."
    });
  }

  if (!firebaseAdmin.apps?.[0]?.options?.credential) {
    return sendResponse(500, {
      error: "Firebase Admin credentials not configured for FCM messaging"
    });
  }

  const profileItem = userItems.find((item) => String(item.SK || "").startsWith("PROFILE#")) || null;
  const eventItems = userItems.filter((item) => String(item.SK || "").startsWith("EVENT#"));

  let resolvedEventId = requestedEventId;
  let matchedEvent = null;

  if (requestedEventId) {
    matchedEvent =
      eventItems.find(
        (ev) => String(ev.id || "") === requestedEventId || ev.SK === `EVENT#${requestedEventId}`
      ) || null;
  } else {
    const pendingEvents = eventItems
      .filter((ev) => PENDING_EVENT_STATUSES.has(String(ev.status || "").toLowerCase()))
      .sort((a, b) =>
        String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || ""))
      );
    matchedEvent = pendingEvents[0] || eventItems[0] || null;
    if (pendingEvents[0]) {
      resolvedEventId = String(
        pendingEvents[0].id || String(pendingEvents[0].SK || "").replace(/^EVENT#/, "")
      );
    }
  }

  const displayName =
    requestedUserName || profileItem?.name || matchedEvent?.customerName || eventItems[0]?.customerName || "there";
  const displayEventName = requestedEventName || matchedEvent?.eventName || "event";
  const title = "Complete Your Photo Selection";
  const reminderBody =
    customMessage ||
    `Hi ${displayName}, your ${displayEventName} photos are waiting! Tap to complete your selection.`;
  const route = resolvedEventId ? `/client/photoselection/${resolvedEventId}` : "/client";
  const data = {
    route,
    ...(resolvedEventId ? { eventId: String(resolvedEventId) } : {})
  };

  const { sentCount, failedCount, cleanedCount, errors } = await sendFcmMulticast({
    items: activeItems,
    title,
    body: reminderBody,
    data
  });

  const historyItem = await recordPushHistory({
    audience: "user_reminder",
    targetId: cleanPhone,
    title,
    body: reminderBody,
    route,
    templateId: "selection_reminder",
    registeredDevices: activeItems.length,
    sentCount,
    failedCount,
    cleanedCount,
    errors
  });

  return sendResponse(200, {
    phone: cleanPhone,
    eventId: resolvedEventId || null,
    registeredDevices: activeItems.length,
    sentCount,
    failedCount,
    cleanedCount,
    errors,
    historyItem,
    message:
      sentCount > 0
        ? `Reminder sent to ${sentCount} device(s).`
        : "Reminder push attempt completed with 0 deliveries."
  });
};

/**
 * 11. Admin Promotional / Targeted Broadcast Push
 * Path: POST /api/v1/admin/notifications/broadcast
 */
exports.broadcastAdminPush = async (body, sendResponse) => {
  const payload = body || {};
  const audience = String(payload.audience || "").trim();
  const targetId =
    typeof payload.targetId === "string"
      ? payload.targetId.trim()
      : payload.targetId !== undefined && payload.targetId !== null
        ? String(payload.targetId).trim()
        : "";
  const explicitDeviceToken = typeof payload.deviceToken === "string" ? payload.deviceToken.trim() : "";
  const title = typeof payload.title === "string" ? payload.title.trim() : "";
  const messageBody = typeof payload.body === "string" ? payload.body.trim() : "";
  const route = typeof payload.route === "string" && payload.route.trim() ? payload.route.trim() : "/";
  const templateId =
    typeof payload.templateId === "string" && payload.templateId.trim() ? payload.templateId.trim() : null;

  if (!BROADCAST_AUDIENCES.has(audience)) {
    return sendResponse(400, {
      error: "Valid audience is required (all_devices, pending_clients, specific_client, ai_event, direct_token)"
    });
  }
  if (!title || !messageBody) {
    return sendResponse(400, { error: "Notification title and body are required" });
  }

  let activeItems = [];
  let resolvedTargetId = targetId || null;

  if (audience === "all_devices") {
    const items = await queryAllByPk("PUSH_DEVICES#ALL", "TOKEN#");
    activeItems = filterActivePushItems(items);
  } else if (audience === "pending_clients") {
    const events = await queryAllByGsi1("TYPE#EVENT");
    const pendingPhones = new Set();
    for (const ev of events) {
      if (!PENDING_EVENT_STATUSES.has(String(ev.status || "").toLowerCase())) continue;
      const rawPhone = ev.customerPhone || String(ev.PK || "").replace(/^PHONE#/, "");
      const cleanPhone = sanitizePhone(String(rawPhone || ""));
      if (cleanPhone) pendingPhones.add(cleanPhone);
    }

    const phoneList = Array.from(pendingPhones);
    const pushRows = [];
    for (let i = 0; i < phoneList.length; i += 10) {
      const batch = phoneList.slice(i, i + 10);
      const results = await Promise.all(batch.map((p) => queryAllByPk(`PHONE#${p}`, "PUSH#")));
      for (const list of results) pushRows.push(...list);
    }
    activeItems = filterActivePushItems(pushRows);
  } else if (audience === "specific_client") {
    const cleanPhone = sanitizePhone(targetId);
    if (!cleanPhone) {
      return sendResponse(400, { error: "targetId (client phone) is required for specific_client audience" });
    }
    resolvedTargetId = cleanPhone;
    const items = await queryAllByPk(`PHONE#${cleanPhone}`, "PUSH#");
    activeItems = filterActivePushItems(items);
  } else if (audience === "ai_event") {
    if (!targetId) {
      return sendResponse(400, { error: "targetId (eventId) is required for ai_event audience" });
    }
    const items = await queryAllByPk(`AI_EVENT#${targetId}`, "PUSH#");
    activeItems = filterActivePushItems(items);
  } else if (audience === "direct_token") {
    const directToken = explicitDeviceToken || targetId;
    if (!directToken) {
      return sendResponse(400, { error: "deviceToken or targetId is required for direct_token audience" });
    }
    resolvedTargetId = "direct_token";
    activeItems = [{ deviceToken: directToken, PK: null, SK: null }];
  }

  if (activeItems.length === 0) {
    return sendResponse(200, {
      audience,
      registeredDevices: 0,
      sentCount: 0,
      failedCount: 0,
      cleanedCount: 0,
      errors: [],
      historyItem: null,
      message: "No registered mobile devices matched this audience yet."
    });
  }

  if (!firebaseAdmin.apps?.[0]?.options?.credential) {
    return sendResponse(500, {
      error: "Firebase Admin credentials not configured for FCM messaging"
    });
  }

  const data = {
    route,
    ...(audience === "ai_event" && targetId ? { eventId: String(targetId) } : {}),
    ...(templateId ? { templateId: String(templateId) } : {})
  };

  const { sentCount, failedCount, cleanedCount, errors } = await sendFcmMulticast({
    items: activeItems,
    title,
    body: messageBody,
    data
  });

  const historyItem = await recordPushHistory({
    audience,
    targetId: resolvedTargetId,
    title,
    body: messageBody,
    route,
    templateId,
    registeredDevices: activeItems.length,
    sentCount,
    failedCount,
    cleanedCount,
    errors
  });

  return sendResponse(200, {
    audience,
    registeredDevices: activeItems.length,
    sentCount,
    failedCount,
    cleanedCount,
    errors,
    historyItem,
    message:
      sentCount > 0
        ? `Sent notification to ${sentCount} device(s).`
        : "Push broadcast completed with 0 deliveries."
  });
};

/**
 * 12. Fetch Admin Push Campaign History & Live Device / Pending Client Stats
 * Path: GET /api/v1/admin/push-history
 */
exports.getAdminPushHistory = async (queryStringParameters, sendResponse) => {
  const requestedLimit = parseInt(queryStringParameters?.limit, 10);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(Math.max(requestedLimit, 1), 100)
    : 30;

  const [historyRes, allDeviceItems, allEvents] = await Promise.all([
    docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
        ExpressionAttributeValues: {
          ":pk": "ADMIN#PUSH_HISTORY",
          ":skPrefix": "HIST#"
        },
        ScanIndexForward: false,
        Limit: limit
      })
    ),
    queryAllByPk("PUSH_DEVICES#ALL", "TOKEN#"),
    queryAllByGsi1("TYPE#EVENT")
  ]);

  const activeDevices = filterActivePushItems(allDeviceItems);
  const pendingPhones = new Set();
  for (const ev of allEvents) {
    if (!PENDING_EVENT_STATUSES.has(String(ev.status || "").toLowerCase())) continue;
    const rawPhone = ev.customerPhone || String(ev.PK || "").replace(/^PHONE#/, "");
    const cleanPhone = sanitizePhone(String(rawPhone || ""));
    if (cleanPhone) pendingPhones.add(cleanPhone);
  }

  return sendResponse(200, {
    history: historyRes.Items || [],
    stats: {
      totalRegisteredDevices: activeDevices.length,
      pendingClientsCount: pendingPhones.size
    }
  });
};
