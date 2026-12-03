// src/routes/aiEvents.js
const { PutCommand, QueryCommand, DeleteCommand } = require("@aws-sdk/lib-dynamodb");
const { docClient, TABLE_NAME } = require("../utils/db");
const firebaseAdmin = require("../utils/firebaseAdmin");
const crypto = require("crypto");

const PUSH_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const DEFERRED_LINK_TTL_SECONDS = 15 * 60; // 15 minutes
const FCM_MULTICAST_LIMIT = 500;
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
    docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: "PUSH_DEVICES#ALL",
          SK: `TOKEN#${tokenHash}`,
          GSI1_PK: "TYPE#PUSH_DEVICE",
          GSI1_SK: `DEVICE#${nowIso}`,
          deviceToken,
          tokenHash,
          platform,
          lastEventId: cleanEventId,
          updatedAt: nowIso,
          expiresAt,
          ttl
        }
      })
    )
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

  let items = [];
  let lastEvaluatedKey;
  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
        ExpressionAttributeValues: {
          ":pk": `AI_EVENT#${cleanEventId}`,
          ":skPrefix": "PUSH#"
        },
        ExclusiveStartKey: lastEvaluatedKey
      })
    );
    items = items.concat(res.Items || []);
    lastEvaluatedKey = res.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  const nowEpochSec = Math.floor(Date.now() / 1000);
  const activeItems = items.filter(
    (item) => item && typeof item.deviceToken === "string" && item.deviceToken.trim() && (!item.ttl || item.ttl > nowEpochSec)
  );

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

  let sentCount = 0;
  let failedCount = 0;
  let cleanedCount = 0;
  const staleItems = [];

  for (let i = 0; i < activeItems.length; i += FCM_MULTICAST_LIMIT) {
    const chunk = activeItems.slice(i, i + FCM_MULTICAST_LIMIT);
    const multicastMessage = {
      tokens: chunk.map((item) => item.deviceToken),
      notification: {
        title: "New photos added!",
        body: `New photos from ${cleanEventId} are live — your new moments may be available. Tap to check!`
      },
      data: {
        route: "/ai-search",
        eventId: String(cleanEventId)
      },
      android: {
        priority: "high"
      },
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
      if (!resp.success && INVALID_TOKEN_CODES.has(resp.error?.code)) {
        staleItems.push(chunk[idx]);
      }
    });
  }

  for (let i = 0; i < staleItems.length; i += 25) {
    const deleteBatch = staleItems.slice(i, i + 25);
    await Promise.all(
      deleteBatch.map((item) =>
        docClient
          .send(
            new DeleteCommand({
              TableName: TABLE_NAME,
              Key: { PK: item.PK, SK: item.SK }
            })
          )
          .then(() => {
            cleanedCount += 1;
          })
      )
    );
  }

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

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: "PUSH_DEVICES#ALL",
        SK: `TOKEN#${tokenHash}`,
        GSI1_PK: "TYPE#PUSH_DEVICE",
        GSI1_SK: `DEVICE#${nowIso}`,
        deviceToken,
        tokenHash,
        platform,
        updatedAt: nowIso,
        expiresAt,
        ttl
      }
    })
  );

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

    let items = [];
    let lastEvaluatedKey;
    do {
      const res = await docClient.send(
        new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
          ExpressionAttributeValues: {
            ":pk": queryPk,
            ":skPrefix": queryPrefix
          },
          ExclusiveStartKey: lastEvaluatedKey
        })
      );
      items = items.concat(res.Items || []);
      lastEvaluatedKey = res.LastEvaluatedKey;
    } while (lastEvaluatedKey);

    const nowEpochSec = Math.floor(Date.now() / 1000);
    activeItems = items.filter(
      (item) =>
        item &&
        typeof item.deviceToken === "string" &&
        item.deviceToken.trim() &&
        (!item.ttl || item.ttl > nowEpochSec)
    );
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

  let sentCount = 0;
  let failedCount = 0;
  let cleanedCount = 0;
  const staleItems = [];
  const errors = [];

  for (let i = 0; i < activeItems.length; i += FCM_MULTICAST_LIMIT) {
    const chunk = activeItems.slice(i, i + FCM_MULTICAST_LIMIT);
    const multicastMessage = {
      tokens: chunk.map((item) => item.deviceToken),
      notification: {
        title,
        body: notificationBody
      },
      data: {
        route: cleanEventId ? "/ai-search" : "/",
        ...(cleanEventId ? { eventId: String(cleanEventId) } : {}),
        test: "true"
      },
      android: {
        priority: "high"
      },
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

  for (let i = 0; i < staleItems.length; i += 25) {
    const deleteBatch = staleItems.slice(i, i + 25);
    await Promise.all(
      deleteBatch.map((item) =>
        docClient
          .send(
            new DeleteCommand({
              TableName: TABLE_NAME,
              Key: { PK: item.PK, SK: item.SK }
            })
          )
          .then(() => {
            cleanedCount += 1;
          })
      )
    );
  }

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
