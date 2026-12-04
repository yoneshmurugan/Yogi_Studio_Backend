// src/routes/leads.js
const crypto = require("crypto");
const {
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand
} = require("@aws-sdk/lib-dynamodb");
const { docClient, TABLE_NAME } = require("../utils/db");
const firebaseAdmin = require("../utils/firebaseAdmin");
const { sanitizePhone } = require("../utils/helpers");

const ADMIN_PUSH_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days
const FCM_MULTICAST_LIMIT = 500;

const VALID_LEAD_SOURCES = new Set(["ai_guest", "website_enquiry", "portal_referral"]);
const VALID_LEAD_STATUSES = new Set(["new", "contacted", "quoted", "booked", "archived"]);
const VALID_TRACK_ACTIONS = new Set(["scan", "download"]);
const DUMMY_NAME_TOKENS = [
  "test",
  "testing",
  "asdf",
  "qwer",
  "qwerty",
  "demo",
  "guest",
  "user",
  "null",
  "none",
  "na",
  "n/a",
  "xyz",
  "abc",
  "sample",
  "admin"
];
const INVALID_TOKEN_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token"
]);

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

/**
 * Strict validator for lead/enquiry names.
 * Rules: 2-60 chars, >=2 letters, no digits, no dummy tokens, no 3+ repeated chars.
 */
function validateLeadName(name) {
  if (typeof name !== "string") {
    return { valid: false, error: "Please enter a valid name (2-60 characters)." };
  }

  const trimmed = name.trim();
  if (trimmed.length < 2 || trimmed.length > 60) {
    return { valid: false, error: "Name must be between 2 and 60 characters." };
  }

  if (/\d/.test(trimmed)) {
    return { valid: false, error: "Name cannot contain numbers." };
  }

  const letterCount = (trimmed.match(/[a-zA-Z\u0B80-\u0BFF]/g) || []).length;
  if (letterCount < 2) {
    return { valid: false, error: "Name must contain at least 2 letters." };
  }

  if (/(.)\1{2,}/i.test(trimmed)) {
    return { valid: false, error: "Name cannot contain 3 or more repeated characters." };
  }

  const lower = trimmed.toLowerCase();
  const words = lower.split(/[^a-z\u0B80-\u0BFF]+/).filter(Boolean);
  const hasDummyToken =
    DUMMY_NAME_TOKENS.includes(lower) ||
    DUMMY_NAME_TOKENS.some((token) => words.includes(token));
  if (hasDummyToken) {
    return { valid: false, error: "Please enter your real name." };
  }

  return { valid: true, value: trimmed };
}

/**
 * Strict validator for WhatsApp phone numbers.
 * Uses sanitizePhone; 10-digit India must start with 6-9; international 10-15 digits;
 * rejects repeated digits, sequential patterns, and <3 unique digits.
 */
function validateWhatsAppPhone(phone) {
  if (phone === null || phone === undefined) {
    return { valid: false, error: "WhatsApp phone number is required." };
  }

  const raw = String(phone).trim();
  if (!raw) {
    return { valid: false, error: "WhatsApp phone number is required." };
  }

  const cleanPhone = sanitizePhone(raw);
  if (!cleanPhone) {
    return { valid: false, error: "Please enter a valid WhatsApp phone number." };
  }

  // Reject '+' anywhere other than the leading character
  if (cleanPhone.indexOf("+", 1) !== -1) {
    return { valid: false, error: "Invalid phone number format." };
  }

  const digits = cleanPhone.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) {
    return { valid: false, error: "Phone number must be 10 to 15 digits." };
  }

  // Indian number validation (10-digit local or +91 / 91 prefixed 12-digit)
  let subscriberDigits = digits;
  if (cleanPhone.startsWith("+91") || (digits.startsWith("91") && digits.length === 12)) {
    if (digits.length !== 12) {
      return { valid: false, error: "Indian WhatsApp numbers must have 10 digits after +91." };
    }
    subscriberDigits = digits.slice(2);
    if (!/^[6-9]\d{9}$/.test(subscriberDigits)) {
      return { valid: false, error: "Indian WhatsApp numbers must start with 6, 7, 8, or 9." };
    }
  } else if (!cleanPhone.startsWith("+") && digits.length === 10) {
    if (!/^[6-9]\d{9}$/.test(digits)) {
      return { valid: false, error: "10-digit Indian WhatsApp numbers must start with 6, 7, 8, or 9." };
    }
  }

  // Anti-spam / dummy digit checks
  if (/^(\d)\1+$/.test(subscriberDigits)) {
    return { valid: false, error: "Please enter a valid WhatsApp number (repeated digits not allowed)." };
  }

  if (new Set(subscriberDigits.split("")).size < 3) {
    return { valid: false, error: "Please enter a valid WhatsApp number." };
  }

  const ascSeq = "01234567890123456789";
  const descSeq = "98765432109876543210";
  if (ascSeq.includes(subscriberDigits) || descSeq.includes(subscriberDigits)) {
    return { valid: false, error: "Sequential phone numbers are not allowed." };
  }

  return { valid: true, phone: cleanPhone };
}

function optionalTrimmedString(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed ? trimmed : null;
}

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

async function queryAllByGsi1(typePk, scanIndexForward = true) {
  const items = [];
  let lastEvaluatedKey;
  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: "GSI1",
        KeyConditionExpression: "GSI1_PK = :typePk",
        ExpressionAttributeValues: { ":typePk": typePk },
        ScanIndexForward: scanIndexForward,
        ExclusiveStartKey: lastEvaluatedKey
      })
    );
    items.push(...(res.Items || []));
    lastEvaluatedKey = res.LastEvaluatedKey;
  } while (lastEvaluatedKey);
  return items;
}

function filterActiveAdminPushItems(items) {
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

async function deleteStaleAdminTokens(staleItems) {
  let cleanedCount = 0;
  for (let i = 0; i < staleItems.length; i += 25) {
    const batch = staleItems.slice(i, i + 25);
    await Promise.all(
      batch.map(async (item) => {
        if (!item?.PK || !item?.SK) return;
        await docClient.send(
          new DeleteCommand({
            TableName: TABLE_NAME,
            Key: { PK: item.PK, SK: item.SK }
          })
        );
        cleanedCount += 1;
      })
    );
  }
  return cleanedCount;
}

async function sendAdminHotLeadPush({ title, body, data }) {
  const rawItems = await queryAllByPk("ADMIN_PUSH#DEVICES", "TOKEN#");
  const activeItems = filterActiveAdminPushItems(rawItems);
  if (!activeItems.length) {
    return { registeredDevices: 0, sentCount: 0, failedCount: 0, cleanedCount: 0 };
  }

  let sentCount = 0;
  let failedCount = 0;
  const staleItems = [];

  for (let i = 0; i < activeItems.length; i += FCM_MULTICAST_LIMIT) {
    const chunk = activeItems.slice(i, i + FCM_MULTICAST_LIMIT);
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
      if (!resp.success && chunk[idx]?.PK && chunk[idx]?.SK && INVALID_TOKEN_CODES.has(resp.error?.code)) {
        staleItems.push(chunk[idx]);
      }
    });
  }

  const cleanedCount = await deleteStaleAdminTokens(staleItems);
  return {
    registeredDevices: activeItems.length,
    sentCount,
    failedCount,
    cleanedCount
  };
}

async function createLeadAdminNotification({
  type,
  leadPhone,
  name,
  source,
  eventId,
  shootInterest,
  eventDate,
  eventMonth,
  city,
  notes,
  createdAt
}) {
  const id = crypto.randomUUID();
  const timestamp = createdAt || new Date().toISOString();
  const item = {
    PK: "ADMIN#NOTIFICATIONS",
    SK: `NOTIF#${timestamp}#${id}`,
    GSI1_PK: "TYPE#ADMIN_NOTIFICATION",
    GSI1_SK: `DATE#${timestamp}`,
    id,
    type,
    leadPhone,
    customerPhone: leadPhone,
    customerName: name,
    source,
    eventId: eventId || null,
    eventName: shootInterest || "New Lead Enquiry",
    shootInterest: shootInterest || null,
    eventDate: eventDate || null,
    eventMonth: eventMonth || null,
    city: city || null,
    notes: notes || null,
    createdAt: timestamp,
    readAt: null
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: item
    })
  );

  return item;
}

async function incrementAiEventStat(eventId, counterField, nowIso) {
  const cleanEventId = String(eventId).trim();
  const res = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `AI_EVENT#${cleanEventId}`,
        SK: "STATS"
      },
      UpdateExpression: `SET GSI1_PK = :gsiPk, GSI1_SK = :gsiSk, eventId = :eventId, updatedAt = :now ADD ${counterField} :inc`,
      ExpressionAttributeValues: {
        ":gsiPk": "TYPE#AI_EVENT_STATS",
        ":gsiSk": `EVENT#${cleanEventId}`,
        ":eventId": cleanEventId,
        ":now": nowIso,
        ":inc": 1
      },
      ReturnValues: "ALL_NEW"
    })
  );
  return res.Attributes;
}

async function upsertLeadProfile({
  cleanPhone,
  name,
  source,
  eventId,
  shootInterest,
  eventDate,
  eventMonth,
  city,
  notes,
  marketingOptIn,
  platform,
  nowIso
}) {
  const key = { PK: `LEAD#${cleanPhone}`, SK: "PROFILE" };
  const existingRes = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: key
    })
  );
  const existing = existingRes.Item || null;

  const existingEventIds = Array.isArray(existing?.aiEventIds) ? existing.aiEventIds : [];
  const mergedEventIds = eventId && !existingEventIds.includes(eventId)
    ? [...existingEventIds, eventId]
    : existingEventIds;

  const item = {
    PK: key.PK,
    SK: key.SK,
    GSI1_PK: "TYPE#LEAD",
    GSI1_SK: `LEAD#${nowIso}#${cleanPhone}`,
    phone: cleanPhone,
    name: name || existing?.name || "",
    source: existing?.source === "website_enquiry" && source === "ai_guest"
      ? existing.source
      : (source || existing?.source || "ai_guest"),
    aiEventIds: mergedEventIds,
    shootInterest: shootInterest !== null ? shootInterest : (existing?.shootInterest ?? null),
    eventDate: eventDate !== null ? eventDate : (existing?.eventDate ?? null),
    eventMonth: eventMonth !== null ? eventMonth : (existing?.eventMonth ?? null),
    city: city !== null ? city : (existing?.city ?? null),
    notes: notes !== null ? notes : (existing?.notes ?? null),
    marketingOptIn: marketingOptIn !== undefined ? Boolean(marketingOptIn) : Boolean(existing?.marketingOptIn),
    platform: platform !== null ? platform : (existing?.platform ?? null),
    status: existing?.status || "new",
    convertedClientPhone: existing?.convertedClientPhone ?? null,
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: item
    })
  );

  return item;
}

/**
 * 1. Submit AI Event Lead Capture (Public)
 * Path: POST /api/v1/public/leads
 */
exports.submitAiLead = async (body, sendResponse) => {
  const payload = body || {};
  const nameCheck = validateLeadName(payload.name);
  if (!nameCheck.valid) {
    console.warn("submitAiLead rejected name:", nameCheck.error);
    return sendResponse(400, { error: nameCheck.error });
  }

  const phoneCheck = validateWhatsAppPhone(payload.phone);
  if (!phoneCheck.valid) {
    console.warn("submitAiLead rejected phone:", phoneCheck.error);
    return sendResponse(400, { error: phoneCheck.error });
  }

  const rawSource = optionalTrimmedString(payload.source) || "ai_guest";
  const source = VALID_LEAD_SOURCES.has(rawSource) ? rawSource : "ai_guest";
  const eventId = optionalTrimmedString(payload.eventId);
  const shootInterest = optionalTrimmedString(payload.shootInterest);
  const eventDate = optionalTrimmedString(payload.eventDate);
  const eventMonth = optionalTrimmedString(payload.eventMonth);
  const city = optionalTrimmedString(payload.city);
  const notes = optionalTrimmedString(payload.notes);
  const platform = optionalTrimmedString(payload.platform);
  const marketingOptIn = payload.marketingOptIn !== undefined ? Boolean(payload.marketingOptIn) : undefined;
  const nowIso = new Date().toISOString();

  const lead = await upsertLeadProfile({
    cleanPhone: phoneCheck.phone,
    name: nameCheck.value,
    source,
    eventId,
    shootInterest,
    eventDate,
    eventMonth,
    city,
    notes,
    marketingOptIn,
    platform,
    nowIso
  });

  if (eventId) {
    await incrementAiEventStat(eventId, "leadsCount", nowIso);
  }

  const isHotLead = Boolean(shootInterest || eventDate);
  let notificationId = null;
  let pushResult = null;

  if (isHotLead) {
    const notif = await createLeadAdminNotification({
      type: "hot_lead",
      leadPhone: phoneCheck.phone,
      name: nameCheck.value,
      source,
      eventId,
      shootInterest,
      eventDate,
      eventMonth,
      city,
      notes,
      createdAt: nowIso
    });
    notificationId = notif.id;

    try {
      const details = [shootInterest, eventDate, city].filter(Boolean).join(" • ");
      pushResult = await sendAdminHotLeadPush({
        title: `Hot Lead: ${nameCheck.value}`,
        body: details ? `${details} (${phoneCheck.phone})` : `New shoot interest from ${phoneCheck.phone}`,
        data: {
          type: "hot_lead",
          leadPhone: phoneCheck.phone,
          notificationId: notif.id,
          route: "/admin/leads"
        }
      });
    } catch (err) {
      console.error("Failed to send hot lead admin push:", err);
    }
  }

  return sendResponse(200, {
    success: true,
    lead,
    hotLead: isHotLead,
    notificationId,
    push: pushResult
  });
};

/**
 * 2. Submit Website Enquiry (Public)
 * Path: POST /api/v1/public/enquiries
 */
exports.submitEnquiry = async (body, sendResponse) => {
  const payload = body || {};
  const nameCheck = validateLeadName(payload.name);
  if (!nameCheck.valid) {
    return sendResponse(400, { error: nameCheck.error });
  }

  const phoneCheck = validateWhatsAppPhone(payload.phone);
  if (!phoneCheck.valid) {
    return sendResponse(400, { error: phoneCheck.error });
  }

  const eventType = optionalTrimmedString(payload.eventType) || optionalTrimmedString(payload.shootInterest);
  if (!eventType || eventType.length < 2 || eventType.length > 60) {
    return sendResponse(400, { error: "eventType is required (2-60 characters)." });
  }

  const eventDate = optionalTrimmedString(payload.eventDate);
  const eventMonth = optionalTrimmedString(payload.eventMonth);
  if (!eventDate && !eventMonth) {
    return sendResponse(400, { error: "eventDate or eventMonth is required." });
  }

  const city = optionalTrimmedString(payload.city);
  if (city && city.length > 80) {
    return sendResponse(400, { error: "city must be 80 characters or fewer." });
  }

  const notes = optionalTrimmedString(payload.notes);
  if (notes && notes.length > 1000) {
    return sendResponse(400, { error: "notes must be 1000 characters or fewer." });
  }

  const platform = optionalTrimmedString(payload.platform);
  const marketingOptIn = payload.marketingOptIn !== undefined ? Boolean(payload.marketingOptIn) : true;
  const nowIso = new Date().toISOString();

  const lead = await upsertLeadProfile({
    cleanPhone: phoneCheck.phone,
    name: nameCheck.value,
    source: "website_enquiry",
    eventId: null,
    shootInterest: eventType,
    eventDate,
    eventMonth,
    city,
    notes,
    marketingOptIn,
    platform,
    nowIso
  });

  const notif = await createLeadAdminNotification({
    type: "website_enquiry",
    leadPhone: phoneCheck.phone,
    name: nameCheck.value,
    source: "website_enquiry",
    eventId: null,
    shootInterest: eventType,
    eventDate,
    eventMonth,
    city,
    notes,
    createdAt: nowIso
  });

  let pushResult = null;
  try {
    const timing = eventDate || eventMonth;
    const summary = [eventType, timing, city].filter(Boolean).join(" • ");
    pushResult = await sendAdminHotLeadPush({
      title: `New Enquiry: ${nameCheck.value}`,
      body: `${summary} (${phoneCheck.phone})`,
      data: {
        type: "website_enquiry",
        leadPhone: phoneCheck.phone,
        notificationId: notif.id,
        route: "/admin/leads"
      }
    });
  } catch (err) {
    console.error("Failed to send enquiry admin push:", err);
  }

  return sendResponse(200, {
    success: true,
    lead,
    notificationId: notif.id,
    push: pushResult
  });
};

/**
 * 3. Track AI Event Funnel Metric (Public)
 * Path: POST /api/v1/public/ai-events/:eventId/track
 */
exports.trackAiEventMetric = async (eventId, body, sendResponse) => {
  const cleanEventId = optionalTrimmedString(eventId);
  if (!cleanEventId) {
    return sendResponse(400, { error: "eventId is required." });
  }

  const action = optionalTrimmedString(body?.action)?.toLowerCase();
  if (!action || !VALID_TRACK_ACTIONS.has(action)) {
    return sendResponse(400, { error: "action must be 'scan' or 'download'." });
  }

  const counterField = action === "scan" ? "scansCount" : "downloadsCount";
  const nowIso = new Date().toISOString();
  const updated = await incrementAiEventStat(cleanEventId, counterField, nowIso);

  return sendResponse(200, {
    tracked: true,
    eventId: cleanEventId,
    action,
    stats: {
      eventId: cleanEventId,
      scansCount: Number(updated?.scansCount || 0),
      downloadsCount: Number(updated?.downloadsCount || 0),
      leadsCount: Number(updated?.leadsCount || 0),
      updatedAt: updated?.updatedAt || nowIso
    }
  });
};

/**
 * 4a. Register Admin Push Token (Admin)
 * Path: POST /api/v1/admin/push/register
 */
exports.registerAdminPush = async (body, sendResponse) => {
  const deviceToken = optionalTrimmedString(body?.deviceToken);
  if (!deviceToken) {
    return sendResponse(400, { error: "deviceToken is required." });
  }

  const platform = (optionalTrimmedString(body?.platform) || "unknown").toLowerCase();
  const tokenHash = sha256(deviceToken);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const ttl = Math.floor(nowMs / 1000) + ADMIN_PUSH_TTL_SECONDS;
  const expiresAt = new Date(nowMs + ADMIN_PUSH_TTL_SECONDS * 1000).toISOString();

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: "ADMIN_PUSH#DEVICES",
        SK: `TOKEN#${tokenHash}`,
        deviceToken,
        tokenHash,
        platform,
        ttl,
        expiresAt,
        createdAt: nowIso,
        updatedAt: nowIso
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
 * 4b. Unregister Admin Push Token (Admin)
 * Path: POST /api/v1/admin/push/unregister
 */
exports.unregisterAdminPush = async (body, sendResponse) => {
  const deviceToken = optionalTrimmedString(body?.deviceToken);
  if (!deviceToken) {
    return sendResponse(400, { error: "deviceToken is required." });
  }

  const tokenHash = sha256(deviceToken);
  await docClient.send(
    new DeleteCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: "ADMIN_PUSH#DEVICES",
        SK: `TOKEN#${tokenHash}`
      }
    })
  );

  return sendResponse(200, { unregistered: true });
};

/**
 * 5. List Leads (Admin, newest-first via GSI1)
 * Path: GET /api/v1/admin/leads
 */
exports.listLeads = async (query, sendResponse) => {
  const allLeads = await queryAllByGsi1("TYPE#LEAD", false);

  const sourceFilter = optionalTrimmedString(query?.source);
  const eventIdFilter = optionalTrimmedString(query?.eventId);
  const statusFilter = optionalTrimmedString(query?.status);
  const hotOnly = query?.hotOnly === "true" || query?.hotOnly === true;

  const filtered = allLeads.filter((lead) => {
    if (sourceFilter && lead.source !== sourceFilter) return false;
    if (statusFilter && lead.status !== statusFilter) return false;
    if (eventIdFilter && (!Array.isArray(lead.aiEventIds) || !lead.aiEventIds.includes(eventIdFilter))) {
      return false;
    }
    if (hotOnly && !lead.shootInterest && !lead.eventDate) return false;
    return true;
  });

  return sendResponse(200, {
    leads: filtered,
    count: filtered.length
  });
};

/**
 * 6. Update Lead (Admin)
 * Path: PATCH /api/v1/admin/leads/:phone
 */
exports.updateLead = async (phone, body, sendResponse) => {
  const cleanPhone = sanitizePhone(String(phone || "").trim());
  if (!cleanPhone) {
    return sendResponse(400, { error: "Valid phone number is required." });
  }

  const key = { PK: `LEAD#${cleanPhone}`, SK: "PROFILE" };
  const existingRes = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: key
    })
  );

  if (!existingRes.Item) {
    return sendResponse(404, { error: "Lead not found." });
  }

  const payload = body || {};
  const existing = existingRes.Item;

  if (payload.status !== undefined && !VALID_LEAD_STATUSES.has(payload.status)) {
    return sendResponse(400, {
      error: "Invalid status. Must be one of: new, contacted, quoted, booked, archived."
    });
  }

  let updatedName = existing.name;
  if (payload.name !== undefined) {
    const nameCheck = validateLeadName(payload.name);
    if (!nameCheck.valid) {
      return sendResponse(400, { error: nameCheck.error });
    }
    updatedName = nameCheck.value;
  }

  const nowIso = new Date().toISOString();
  const updatedLead = {
    ...existing,
    name: updatedName,
    status: payload.status !== undefined ? payload.status : existing.status,
    notes: payload.notes !== undefined ? optionalTrimmedString(payload.notes) : existing.notes,
    shootInterest:
      payload.shootInterest !== undefined
        ? optionalTrimmedString(payload.shootInterest)
        : existing.shootInterest,
    eventDate:
      payload.eventDate !== undefined ? optionalTrimmedString(payload.eventDate) : existing.eventDate,
    eventMonth:
      payload.eventMonth !== undefined ? optionalTrimmedString(payload.eventMonth) : existing.eventMonth,
    city: payload.city !== undefined ? optionalTrimmedString(payload.city) : existing.city,
    marketingOptIn:
      payload.marketingOptIn !== undefined ? Boolean(payload.marketingOptIn) : existing.marketingOptIn,
    convertedClientPhone:
      payload.convertedClientPhone !== undefined
        ? (sanitizePhone(String(payload.convertedClientPhone || "").trim()) || null)
        : existing.convertedClientPhone,
    GSI1_SK: `LEAD#${nowIso}#${cleanPhone}`,
    updatedAt: nowIso
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: updatedLead
    })
  );

  return sendResponse(200, { lead: updatedLead });
};

/**
 * 7. Delete Lead (Admin)
 * Path: DELETE /api/v1/admin/leads/:phone
 */
exports.deleteLead = async (phone, sendResponse) => {
  const cleanPhone = sanitizePhone(String(phone || "").trim());
  if (!cleanPhone) {
    return sendResponse(400, { error: "Valid phone number is required." });
  }

  try {
    await docClient.send(
      new DeleteCommand({
        TableName: TABLE_NAME,
        Key: { PK: `LEAD#${cleanPhone}`, SK: "PROFILE" },
        ConditionExpression: "attribute_exists(PK)"
      })
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      return sendResponse(404, { error: "Lead not found." });
    }
    throw err;
  }

  return sendResponse(200, { deleted: true, phone: cleanPhone });
};

/**
 * 8. Get AI Event Funnel Stats (Admin)
 * Path: GET /api/v1/admin/ai-events/stats
 */
exports.getAiEventStats = async (sendResponse) => {
  const items = await queryAllByGsi1("TYPE#AI_EVENT_STATS", true);
  const statsByEvent = {};

  for (const item of items) {
    const eventId = item.eventId || String(item.PK || "").replace(/^AI_EVENT#/, "");
    if (!eventId) continue;
    statsByEvent[eventId] = {
      eventId,
      scansCount: Number(item.scansCount || 0),
      downloadsCount: Number(item.downloadsCount || 0),
      leadsCount: Number(item.leadsCount || 0),
      updatedAt: item.updatedAt || null
    };
  }

  return sendResponse(200, { statsByEvent });
};

exports.validateLeadName = validateLeadName;
exports.validateWhatsAppPhone = validateWhatsAppPhone;
