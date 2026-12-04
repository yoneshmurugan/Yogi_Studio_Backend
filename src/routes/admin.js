// src/routes/admin.js
const { PutCommand, QueryCommand, ScanCommand, DeleteCommand, UpdateCommand } = require("@aws-sdk/lib-dynamodb");
const { docClient, TABLE_NAME } = require("../utils/db");
const { sanitizePhone, compressFolders, decompressFolders } = require("../utils/helpers");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");

const JWT_SECRET = process.env.JWT_SECRET || "yogi-studio-super-secret-key";

/**
 * 2. Create User (Admin Dashboard)
 * Path: POST /api/v1/admin/users
 */
exports.createUser = async (body, sendResponse) => {
  const { name, phone } = body;
  
  if (!name || !phone) {
    return sendResponse(400, { error: "Name and Phone are required" });
  }

  const cleanPhone = sanitizePhone(phone);
  const timestamp = new Date().toISOString();
  // Using the phone number to form the User ID
  const userId = Date.now(); 

  const newUser = {
    PK: `PHONE#${cleanPhone}`,
    SK: `PROFILE#${cleanPhone}`,
    GSI1_PK: "TYPE#USER",
    GSI1_SK: `DATE#${timestamp}`,
    id: userId,
    name,
    phone: cleanPhone,
    status: "active",
    createdAt: timestamp,
    updatedAt: timestamp
  };

  const command = new PutCommand({
    TableName: TABLE_NAME,
    Item: newUser
  });

  await docClient.send(command);

  return sendResponse(201, {
    message: "User successfully created",
    user: newUser
  });
};

/**
 * 3. List All Users (Admin Dashboard)
 * Path: GET /api/v1/admin/users
 */
exports.listUsers = async (queryStringParameters, sendResponse) => {
  const command = new QueryCommand({
    TableName: TABLE_NAME,
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1_PK = :typePk",
    ExpressionAttributeValues: {
      ":typePk": "TYPE#USER"
    },
    ScanIndexForward: false
  });

  const response = await docClient.send(command);

  return sendResponse(200, {
    totalUsers: response.Items ? response.Items.length : 0,
    users: response.Items || []
  });
};

/**
 * 4. Create Event (Admin Dashboard)
 * Path: POST /api/v1/admin/events
 */
exports.createEvent = async (body, sendResponse) => {
  const { customerPhone, customerName, eventName, category, date, packageType, folders } = body;

  if (!customerPhone || !eventName) {
    return sendResponse(400, { error: "Customer Phone and Event Name are required" });
  }

  const cleanPhone = sanitizePhone(customerPhone);

  // Generate a unique ID for this specific event
  const eventId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  
  // Securely generate a 6-character uppercase access token (e.g., 8F9D2A)
  const accessToken = crypto.randomUUID().split('-')[0].toUpperCase().substring(0, 6);

  // Construct the Single-Table DynamoDB Item
  const newEvent = {
    PK: `PHONE#${cleanPhone}`,             // Primary Access Key for the customer
    SK: `EVENT#${eventId}`,                // Unique identifier for the event
    GSI1_PK: "TYPE#EVENT",                 // Static PK groups all events together
    GSI1_SK: `DATE#${timestamp}`,          // SK sorts them chronologically
    id: eventId,
    customerPhone: cleanPhone,
    customerName: customerName || "Your Gallery",
    eventName,
    category: category || "Wedding",
    eventDate: date || timestamp,
    packageType: packageType || "Essential",
    status: "pending",                     // Matches frontend status
    accessToken,                           // Backend-generated access token
    downloadedAt: null,
    folders: compressFolders(folders || []),                // Array of folder objects containing photos
    createdAt: timestamp,
    updatedAt: timestamp
  };

  const command = new PutCommand({
    TableName: TABLE_NAME,
    Item: newEvent
  });

  await docClient.send(command);

  return sendResponse(201, { 
    message: "Event successfully created", 
    event: newEvent 
  });
};

/**
 * 5. List All Events (Admin Dashboard Analytics)
 * Path: GET /api/v1/admin/events
 */
exports.listEvents = async (queryStringParameters, sendResponse) => {
  let allItems = [];
  let lastEvaluatedKey = undefined;

  do {
    const command = new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1_PK = :typePk",
      ExpressionAttributeValues: {
        ":typePk": "TYPE#EVENT"
      },
      ScanIndexForward: false,
      ExclusiveStartKey: lastEvaluatedKey
    });

    const response = await docClient.send(command);
    allItems = allItems.concat(response.Items || []);
    lastEvaluatedKey = response.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  const events = allItems.map(ev => ({
    ...ev,
    folders: ev.folders ? decompressFolders(ev.folders) : []
  }));

  return sendResponse(200, {
    totalEvents: events.length,
    events: events
  });
};

/**
 * 6. Delete User (Admin Dashboard)
 * Path: DELETE /api/v1/admin/users/:phone
 * This cascades and deletes the user profile AND all associated events.
 */
exports.deleteUser = async (phone, sendResponse) => {
  if (!phone) return sendResponse(400, { error: "Phone number is required" });
  const cleanPhone = sanitizePhone(phone);
  
  const queryCommand = new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: "PK = :pk",
    ExpressionAttributeValues: { ":pk": `PHONE#${cleanPhone}` }
  });
  
  const response = await docClient.send(queryCommand);
  
  if (response.Items && response.Items.length > 0) {
    for (const item of response.Items) {
      await docClient.send(new DeleteCommand({
        TableName: TABLE_NAME,
        Key: { PK: item.PK, SK: item.SK }
      }));
    }
  }

  return sendResponse(200, { message: "User and all associated events deleted successfully" });
};

/**
 * 7. Delete Event (Admin Dashboard)
 * Path: DELETE /api/v1/admin/events/:eventId?phone=...
 */
exports.deleteEvent = async (eventId, phone, sendResponse) => {
  if (!eventId || !phone) {
    return sendResponse(400, { error: "Event ID and Customer Phone are required" });
  }
  const cleanPhone = sanitizePhone(phone);

  await docClient.send(new DeleteCommand({
    TableName: TABLE_NAME,
    Key: { 
      PK: `PHONE#${cleanPhone}`, 
      SK: `EVENT#${eventId}` 
    }
  }));

  return sendResponse(200, { message: "Event deleted successfully" });
};

/**
 * 8. Update Event (Admin Dashboard)
 * Path: PATCH /api/v1/admin/events/:eventId?phone=...
 * Can update folders, status, downloadedAt.
 */
exports.updateEvent = async (eventId, phone, body, sendResponse) => {
  if (!eventId || !phone) {
    return sendResponse(400, { error: "Event ID and Customer Phone are required" });
  }
  const cleanPhone = sanitizePhone(phone);

  const updates = [];
  const ExpressionAttributeNames = {};
  const ExpressionAttributeValues = {};

  if (body.folders !== undefined) {
    updates.push("#f = :f");
    ExpressionAttributeNames["#f"] = "folders";
    ExpressionAttributeValues[":f"] = compressFolders(body.folders);
  }
  if (body.status !== undefined) {
    updates.push("#s = :s");
    ExpressionAttributeNames["#s"] = "status";
    ExpressionAttributeValues[":s"] = body.status;
  }
  if (body.downloadedAt !== undefined) {
    updates.push("#d = :d");
    ExpressionAttributeNames["#d"] = "downloadedAt";
    ExpressionAttributeValues[":d"] = body.downloadedAt;
  }

  if (updates.length === 0) {
    return sendResponse(400, { error: "No fields to update" });
  }

  // Always update the timestamp
  updates.push("#u = :u");
  ExpressionAttributeNames["#u"] = "updatedAt";
  ExpressionAttributeValues[":u"] = new Date().toISOString();

  const command = new UpdateCommand({
    TableName: TABLE_NAME,
    Key: { 
      PK: `PHONE#${cleanPhone}`, 
      SK: `EVENT#${eventId}` 
    },
    UpdateExpression: `SET ${updates.join(", ")}`,
    ExpressionAttributeNames,
    ExpressionAttributeValues,
    ReturnValues: "ALL_NEW"
  });

  const response = await docClient.send(command);
  return sendResponse(200, { event: response.Attributes });
};

/**
 * 9. List Admin Notifications
 * Path: GET /api/v1/admin/notifications
 */
exports.listNotifications = async (queryStringParameters, sendResponse) => {
  const requestedLimit = parseInt(queryStringParameters?.limit, 10);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(Math.max(requestedLimit, 1), 100)
    : 40;

  const command = new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
    ExpressionAttributeValues: {
      ":pk": "ADMIN#NOTIFICATIONS",
      ":skPrefix": "NOTIF#"
    },
    ScanIndexForward: false,
    Limit: limit
  });

  const response = await docClient.send(command);
  const items = response.Items || [];
  const unreadCount = items.filter((n) => !n.readAt).length;
  const notifications =
    queryStringParameters?.unreadOnly === "true"
      ? items.filter((n) => !n.readAt)
      : items;

  return sendResponse(200, {
    unreadCount,
    notifications
  });
};

/**
 * 10. Mark Single Admin Notification as Read
 * Path: PATCH /api/v1/admin/notifications/:notifId/read
 */
exports.markNotificationRead = async (notifId, sendResponse) => {
  const rawId = decodeURIComponent(String(notifId || "")).trim();
  if (!rawId) {
    return sendResponse(400, { error: "Notification ID is required" });
  }

  let targetSk = rawId.startsWith("NOTIF#") ? rawId : null;

  if (!targetSk) {
    let lastEvaluatedKey;
    do {
      const res = await docClient.send(
        new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
          ExpressionAttributeValues: {
            ":pk": "ADMIN#NOTIFICATIONS",
            ":skPrefix": "NOTIF#"
          },
          ScanIndexForward: false,
          ExclusiveStartKey: lastEvaluatedKey
        })
      );
      const match = (res.Items || []).find((item) => item.id === rawId || item.SK === rawId);
      if (match) {
        targetSk = match.SK;
        break;
      }
      lastEvaluatedKey = res.LastEvaluatedKey;
    } while (lastEvaluatedKey);
  }

  if (!targetSk) {
    return sendResponse(404, { error: "Notification not found" });
  }

  const nowIso = new Date().toISOString();
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: "ADMIN#NOTIFICATIONS",
          SK: targetSk
        },
        UpdateExpression: "SET readAt = :now",
        ExpressionAttributeValues: {
          ":now": nowIso
        },
        ConditionExpression: "attribute_exists(PK)"
      })
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      return sendResponse(404, { error: "Notification not found" });
    }
    throw err;
  }

  return sendResponse(200, {
    message: "Notification marked as read",
    id: rawId,
    readAt: nowIso
  });
};

/**
 * 11. Mark All Admin Notifications as Read
 * Path: POST /api/v1/admin/notifications/read-all
 */
exports.markAllNotificationsRead = async (sendResponse) => {
  const nowIso = new Date().toISOString();
  const unreadItems = [];
  let lastEvaluatedKey;

  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
        FilterExpression: "attribute_not_exists(readAt) OR readAt = :nullVal",
        ExpressionAttributeValues: {
          ":pk": "ADMIN#NOTIFICATIONS",
          ":skPrefix": "NOTIF#",
          ":nullVal": null
        },
        ExclusiveStartKey: lastEvaluatedKey
      })
    );
    unreadItems.push(...(res.Items || []));
    lastEvaluatedKey = res.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  let updatedCount = 0;
  for (let i = 0; i < unreadItems.length; i += 25) {
    const batch = unreadItems.slice(i, i + 25);
    await Promise.all(
      batch.map((item) =>
        docClient
          .send(
            new UpdateCommand({
              TableName: TABLE_NAME,
              Key: { PK: item.PK, SK: item.SK },
              UpdateExpression: "SET readAt = :now",
              ExpressionAttributeValues: { ":now": nowIso }
            })
          )
          .then(() => {
            updatedCount += 1;
          })
      )
    );
  }

  return sendResponse(200, {
    message: "All notifications marked as read",
    updatedCount,
    readAt: nowIso
  });
};

/**
 * 12. Acknowledge Folder Download (sets folderProgress.#fid.adminDownloadedAt)
 * Path: PATCH /api/v1/admin/events/:eventId/folders/:folderId/acknowledge
 */
exports.acknowledgeFolderDownload = async (eventId, folderId, phone, body, sendResponse) => {
  const cleanEventId = String(eventId || "").trim();
  const cleanFolderId = String(folderId || "").trim();

  if (!cleanEventId || !cleanFolderId) {
    return sendResponse(400, { error: "Event ID and Folder ID are required" });
  }

  const rawPhone = phone || body?.phone;
  let eventItem = null;

  if (rawPhone) {
    const cleanPhone = sanitizePhone(String(rawPhone));
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND SK = :sk",
        ExpressionAttributeValues: {
          ":pk": `PHONE#${cleanPhone}`,
          ":sk": `EVENT#${cleanEventId}`
        }
      })
    );
    eventItem = res.Items?.[0] || null;
  }

  if (!eventItem) {
    let lastEvaluatedKey;
    do {
      const res = await docClient.send(
        new QueryCommand({
          TableName: TABLE_NAME,
          IndexName: "GSI1",
          KeyConditionExpression: "GSI1_PK = :typePk",
          ExpressionAttributeValues: {
            ":typePk": "TYPE#EVENT"
          },
          ScanIndexForward: false,
          ExclusiveStartKey: lastEvaluatedKey
        })
      );
      const found = (res.Items || []).find(
        (item) => String(item.id) === cleanEventId || item.SK === `EVENT#${cleanEventId}`
      );
      if (found) {
        eventItem = found;
        break;
      }
      lastEvaluatedKey = res.LastEvaluatedKey;
    } while (lastEvaluatedKey);
  }

  if (!eventItem) {
    return sendResponse(404, { error: "Event not found" });
  }

  const nowIso = new Date().toISOString();
  const folderKey = String(cleanFolderId);
  const existingMap =
    eventItem.folderProgress &&
    typeof eventItem.folderProgress === "object" &&
    !Array.isArray(eventItem.folderProgress)
      ? eventItem.folderProgress
      : null;

  if (!existingMap) {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: eventItem.PK, SK: eventItem.SK },
        UpdateExpression: "SET folderProgress = if_not_exists(folderProgress, :emptyMap)",
        ExpressionAttributeValues: { ":emptyMap": {} }
      })
    );
  }

  let updatedEntry;
  if (existingMap && existingMap[folderKey]) {
    const seenAt = existingMap[folderKey].adminSeenAt || nowIso;
    const res = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: eventItem.PK, SK: eventItem.SK },
        UpdateExpression:
          "SET folderProgress.#fid.adminDownloadedAt = :now, folderProgress.#fid.adminSeenAt = :seenAt, updatedAt = :now",
        ExpressionAttributeNames: {
          "#fid": folderKey
        },
        ExpressionAttributeValues: {
          ":now": nowIso,
          ":seenAt": seenAt
        },
        ReturnValues: "ALL_NEW"
      })
    );
    updatedEntry = res.Attributes?.folderProgress?.[folderKey] || {
      ...existingMap[folderKey],
      adminSeenAt: seenAt,
      adminDownloadedAt: nowIso
    };
  } else {
    updatedEntry = {
      status: "downloaded",
      savedAt: null,
      selectedCount: 0,
      rejectedCount: 0,
      totalCount: 0,
      revision: 0,
      adminSeenAt: nowIso,
      adminDownloadedAt: nowIso
    };
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: eventItem.PK, SK: eventItem.SK },
        UpdateExpression: "SET folderProgress.#fid = :entry, updatedAt = :now",
        ExpressionAttributeNames: {
          "#fid": folderKey
        },
        ExpressionAttributeValues: {
          ":entry": updatedEntry,
          ":now": nowIso
        }
      })
    );
  }

  return sendResponse(200, {
    message: "Folder download acknowledged",
    eventId: cleanEventId,
    folderId: folderKey,
    adminDownloadedAt: nowIso,
    folderProgressEntry: updatedEntry
  });
};

/**
 * 13. Update User Phone Number (migrates PROFILE# and EVENT# items cleanly)
 * Path: PATCH /api/v1/admin/users/:phone/phone
 */
exports.updateUserPhone = async (oldPhone, body, sendResponse) => {
  const cleanOldPhone = sanitizePhone(String(oldPhone || ""));
  const rawNewPhone = body?.newPhone || body?.phone;
  const cleanNewPhone = sanitizePhone(String(rawNewPhone || ""));

  if (!cleanOldPhone || !cleanNewPhone) {
    return sendResponse(400, { error: "Current phone and new phone are required" });
  }

  if (cleanOldPhone === cleanNewPhone) {
    return sendResponse(400, { error: "New phone number must be different from current phone" });
  }

  // Load all items for the existing user (PROFILE# and EVENT# items)
  const oldItems = [];
  let lastEvaluatedKey;
  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": `PHONE#${cleanOldPhone}` },
        ExclusiveStartKey: lastEvaluatedKey
      })
    );
    oldItems.push(...(res.Items || []));
    lastEvaluatedKey = res.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  if (oldItems.length === 0) {
    return sendResponse(404, { error: "User not found" });
  }

  // Ensure target phone partition has no existing items
  const existingTarget = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk",
      ExpressionAttributeValues: { ":pk": `PHONE#${cleanNewPhone}` },
      Limit: 1
    })
  );

  if (existingTarget.Items && existingTarget.Items.length > 0) {
    return sendResponse(409, { error: "A user with this new phone number already exists" });
  }

  const nowIso = new Date().toISOString();
  const migratedItems = oldItems.map((item) => {
    const nextItem = {
      ...item,
      PK: `PHONE#${cleanNewPhone}`,
      updatedAt: nowIso
    };
    if (String(item.SK || "").startsWith("PROFILE#")) {
      nextItem.SK = `PROFILE#${cleanNewPhone}`;
      nextItem.phone = cleanNewPhone;
    } else if (String(item.SK || "").startsWith("EVENT#") || String(item.SK || "").startsWith("PUSH#")) {
      nextItem.customerPhone = cleanNewPhone;
    }
    return nextItem;
  });

  // Insert all migrated items first; roll back written items if any conditional put fails
  const writtenKeys = [];
  try {
    for (const item of migratedItems) {
      await docClient.send(
        new PutCommand({
          TableName: TABLE_NAME,
          Item: item,
          ConditionExpression: "attribute_not_exists(PK)"
        })
      );
      writtenKeys.push({ PK: item.PK, SK: item.SK });
    }
  } catch (err) {
    await Promise.all(
      writtenKeys.map((key) =>
        docClient.send(new DeleteCommand({ TableName: TABLE_NAME, Key: key })).catch(() => {})
      )
    );
    if (err.name === "ConditionalCheckFailedException") {
      return sendResponse(409, { error: "A user with this new phone number already exists" });
    }
    throw err;
  }

  // Delete old items after all migrated copies succeeded
  for (let i = 0; i < oldItems.length; i += 25) {
    const batch = oldItems.slice(i, i + 25);
    await Promise.all(
      batch.map((item) =>
        docClient.send(
          new DeleteCommand({
            TableName: TABLE_NAME,
            Key: { PK: item.PK, SK: item.SK }
          })
        )
      )
    );
  }

  const updatedProfile = migratedItems.find((item) => String(item.SK || "").startsWith("PROFILE#")) || null;

  return sendResponse(200, {
    message: "Phone number updated successfully",
    oldPhone: cleanOldPhone,
    newPhone: cleanNewPhone,
    migratedCount: migratedItems.length,
    user: updatedProfile
  });
};