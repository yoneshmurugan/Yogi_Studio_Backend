// src/routes/customer.js
const { QueryCommand, UpdateCommand, PutCommand } = require("@aws-sdk/lib-dynamodb");
const { docClient, TABLE_NAME } = require("../utils/db");
const { sanitizePhone, compressFolders, decompressFolders } = require("../utils/helpers");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");

// In production, this should be set securely in your AWS environment variables
const JWT_SECRET = process.env.JWT_SECRET || "yogi-studio-super-secret-key";

/**
 * 1. Verify OTP & Create Session
 * Path: POST /api/v1/customer/auth/verify-otp
 */
exports.verifyCustomerOtp = async (body, sendResponse) => {
  const { phone } = body || {};

  if (!phone) {
    return sendResponse(400, { error: "Phone number is required" });
  }

  const cleanPhone = sanitizePhone(phone);

  // Check if this phone number exists in our DynamoDB table
  const command = new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: "PK = :pk",
    ExpressionAttributeValues: { ":pk": `PHONE#${cleanPhone}` }
  });

  const response = await docClient.send(command);

  if (!response.Items || response.Items.length === 0) {
    return sendResponse(404, { error: "No events found for this phone number." });
  }

  // Generate a secure backend session token valid for 365 days (independent of Firebase OTP)
  const token = jwt.sign({ phone: cleanPhone }, JWT_SECRET, { expiresIn: "365d" });

  return sendResponse(200, { 
    message: "Login successful", 
    token,
    user: { phone: cleanPhone },
    expiresInDays: 365
  });
};

/**
 * 1.5 Pre-check Phone (Customer Login)
 * Path: POST /api/v1/customer/auth/check-phone
 * Checks if a phone number exists in the database BEFORE sending OTP to save SMS costs.
 */
exports.checkPhone = async (body, sendResponse) => {
  const { phone } = body || {};
  if (!phone) return sendResponse(400, { error: "Phone number is required" });

  const cleanPhone = sanitizePhone(phone);

  const command = new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: "PK = :pk",
    ExpressionAttributeValues: { ":pk": `PHONE#${cleanPhone}` },
    Limit: 1
  });

  const response = await docClient.send(command);

  if (!response.Items || response.Items.length === 0) {
    return sendResponse(404, { error: "Phone number not registered" });
  }

  return sendResponse(200, { message: "Phone number valid" });
};

/**
 * Helper function to extract and verify the JWT from headers
 */
const verifyToken = (headers) => {
  const authHeader = headers?.Authorization || headers?.authorization;
  if (!authHeader || typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) return null;
  
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (err) {
    return null;
  }
};
exports.verifyToken = verifyToken;

/**
 * 1.6 Silent Session Refresh (365-day sliding renewal)
 * Path: POST /api/v1/customer/auth/refresh
 */
exports.refreshSession = async (headers, sendResponse) => {
  const decoded = verifyToken(headers);
  if (!decoded || !decoded.phone) {
    return sendResponse(401, { error: "Unauthorized or expired token" });
  }

  const cleanPhone = sanitizePhone(String(decoded.phone));
  if (!cleanPhone) {
    return sendResponse(401, { error: "Unauthorized or expired token" });
  }

  const command = new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: "PK = :pk",
    ExpressionAttributeValues: { ":pk": `PHONE#${cleanPhone}` },
    Limit: 1
  });

  const response = await docClient.send(command);
  if (!response.Items || response.Items.length === 0) {
    return sendResponse(401, { error: "Account not found or no longer active" });
  }

  const token = jwt.sign({ phone: cleanPhone }, JWT_SECRET, { expiresIn: "365d" });

  return sendResponse(200, {
    token,
    user: { phone: cleanPhone },
    expiresInDays: 365
  });
};

/**
 * 2. Fetch Active Event Data
 * Path: GET /api/v1/customer/events/current
 */
exports.getCurrentEvent = async (headers, sendResponse) => {
  const decoded = verifyToken(headers);
  if (!decoded) return sendResponse(401, { error: "Unauthorized or expired token" });

  // Fetch everything tied to this phone number (Profile + Events) in a single query
  const command = new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: "PK = :pk",
    ExpressionAttributeValues: { 
      ":pk": `PHONE#${decoded.phone}`
    }
  });

  const response = await docClient.send(command);

  if (!response.Items || response.Items.length === 0) {
    return sendResponse(404, { error: "No data found." });
  }

  // Extract the profile and the events
  const profileItem = response.Items.find(item => item.SK.startsWith("PROFILE#"));
  const events = response.Items.filter(item => item.SK.startsWith("EVENT#")).map(ev => ({
    ...ev,
    folders: decompressFolders(ev.folders)
  }));

  if (events.length === 0) {
    return sendResponse(404, { error: "No active events found." });
  }

  // Retroactively backfill the user's name onto old events that didn't have it saved
  const customerName = profileItem ? profileItem.name : "Your Gallery";
  const updatedEvents = events.map(ev => ({
    ...ev,
    customerName: ev.customerName || customerName
  }));

  // Return all events
  return sendResponse(200, { events: updatedEvents });
};

/**
 * 3. Submit Photo Selections
 * Path: POST /api/v1/customer/events/:eventId/submit-selections
 */
exports.submitSelections = async (eventId, body, headers, sendResponse) => {
  const decoded = verifyToken(headers);
  if (!decoded) return sendResponse(401, { error: "Unauthorized or expired token" });

  const { selectedPhotoIds, photoComments } = body; // selectedPhotoIds: ['id1', 'id2'], photoComments: { 'id1': 'comment' }

  if (!selectedPhotoIds || !Array.isArray(selectedPhotoIds)) {
    return sendResponse(400, { error: "Invalid selection payload" });
  }

  // We can directly fetch the event because we know the phone number (PK) from the JWT
  const command = new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: "PK = :pk AND SK = :sk",
    ExpressionAttributeValues: {
      ":pk": `PHONE#${decoded.phone}`,
      ":sk": `EVENT#${eventId}`
    }
  });

  const eventData = await docClient.send(command);

  if (!eventData.Items || eventData.Items.length === 0) {
    return sendResponse(404, { error: "Event not found or you don't have access" });
  }

  const event = eventData.Items[0];
  event.folders = decompressFolders(event.folders);

  // Map through the folders and photos to flip the `is_selected` boolean
  const updatedFolders = (event.folders || []).map(folder => ({
    ...folder,
    photos: (folder.photos || []).map(photo => ({
      ...photo,
      is_selected: selectedPhotoIds.includes(photo.id),
      comment: photoComments && photoComments[photo.id] !== undefined ? photoComments[photo.id] : (photo.comment || "")
    }))
  }));

  const nowIso = new Date().toISOString();

  // Save the updated array back to DynamoDB and change the status to 'awaiting_approval'
  const updateCommand = new UpdateCommand({
    TableName: TABLE_NAME,
    Key: { 
      PK: event.PK, 
      SK: event.SK 
    },
    UpdateExpression: "SET folders = :folders, #st = :status, selectedPhotoIds = :sel, photoComments = :com, updatedAt = :u",
    ExpressionAttributeNames: { "#st": "status" },
    ExpressionAttributeValues: {
      ":folders": compressFolders(updatedFolders),
      ":status": "awaiting_approval",
      ":sel": selectedPhotoIds,
      ":com": photoComments || {},
      ":u": nowIso
    }
  });

  try {
    await docClient.send(updateCommand);
  } catch (err) {
    if (err.name === 'ValidationException' || (err.message && err.message.includes('size'))) {
      console.warn("Item size exceeded when saving folders. Saving selections and status directly without mutating folders in DynamoDB.");
      const fallbackCommand = new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { 
          PK: event.PK, 
          SK: event.SK 
        },
        UpdateExpression: "SET #st = :status, selectedPhotoIds = :sel, photoComments = :com, updatedAt = :u",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":status": "awaiting_approval",
          ":sel": selectedPhotoIds,
          ":com": photoComments || {},
          ":u": nowIso
        }
      });
      await docClient.send(fallbackCommand);
    } else {
      throw err;
    }
  }

  const totalCount = (event.folders || []).reduce(
    (sum, folder) => sum + (Array.isArray(folder.photos) ? folder.photos.length : 0),
    0
  );
  const rejectedCount = Array.isArray(event.rejectedPhotoIds) ? event.rejectedPhotoIds.length : 0;

  await createAdminNotification({
    type: "event_finalised",
    eventId,
    eventName: event.eventName,
    customerPhone: event.customerPhone || decoded.phone,
    customerName: event.customerName,
    folderId: null,
    folderName: null,
    selectedCount: selectedPhotoIds.length,
    rejectedCount,
    totalCount,
    revision: 1,
    createdAt: nowIso
  });

  return sendResponse(200, { 
    message: "Selections successfully submitted!",
    status: "awaiting_approval"
  });
};

/**
 * 4. Revert Photo Selections (Edit Response)
 * Path: POST /api/v1/customer/events/:eventId/revert-selections
 */
exports.revertSelections = async (eventId, headers, sendResponse) => {
  const decoded = verifyToken(headers);
  if (!decoded) return sendResponse(401, { error: "Unauthorized or expired token" });

  const command = new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: "PK = :pk AND SK = :sk",
    ExpressionAttributeValues: {
      ":pk": `PHONE#${decoded.phone}`,
      ":sk": `EVENT#${eventId}`
    }
  });

  const eventData = await docClient.send(command);

  if (!eventData.Items || eventData.Items.length === 0) {
    return sendResponse(404, { error: "Event not found or you don't have access" });
  }

  const event = eventData.Items[0];

  const updateCommand = new UpdateCommand({
    TableName: TABLE_NAME,
    Key: { 
      PK: event.PK, 
      SK: event.SK 
    },
    UpdateExpression: "SET #st = :status",
    ExpressionAttributeNames: { "#st": "status" },
    ExpressionAttributeValues: {
      ":status": "selection_in_progress"
    }
  });

  await docClient.send(updateCommand);

  return sendResponse(200, { 
    message: "Selections reverted, you can now edit.",
    status: "selection_in_progress"
  });
};

/**
 * 5. Save Partial Selections (Cross-device sync)
 * Path: PATCH /api/v1/customer/events/:eventId/progress
 */
exports.saveProgress = async (eventId, body, headers, sendResponse) => {
  const decoded = verifyToken(headers);
  if (!decoded) return sendResponse(401, { error: "Unauthorized or expired token" });

  const { selectedPhotoIds = [], rejectedPhotoIds = [], photoComments = {} } = body || {};
  const nowIso = new Date().toISOString();

  const command = new UpdateCommand({
    TableName: TABLE_NAME,
    Key: {
      "PK": `PHONE#${decoded.phone}`,
      "SK": `EVENT#${eventId}`
    },
    UpdateExpression: "SET selectedPhotoIds = :sel, rejectedPhotoIds = :rej, photoComments = :com, updatedAt = :u",
    ExpressionAttributeValues: {
      ":sel": selectedPhotoIds,
      ":rej": rejectedPhotoIds,
      ":com": photoComments,
      ":u": nowIso
    },
    ConditionExpression: "attribute_exists(PK)" // Ensure the event actually exists
  });

  try {
    await docClient.send(command);
    return sendResponse(200, { message: "Progress saved successfully" });
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      return sendResponse(404, { error: "Event not found" });
    }
    console.error("Error saving progress:", err);
    return sendResponse(500, { error: "Failed to save progress" });
  }
};

/**
 * Helper to insert an Admin notification record into ADMIN#NOTIFICATIONS
 */
async function createAdminNotification({
  type,
  eventId,
  eventName,
  customerPhone,
  customerName,
  folderId,
  folderName,
  selectedCount,
  rejectedCount,
  totalCount,
  revision,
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
    eventId: String(eventId),
    eventName: eventName || "Event",
    customerPhone: customerPhone || "",
    customerName: customerName || "Client",
    folderId: folderId !== undefined && folderId !== null ? String(folderId) : null,
    folderName: folderName || null,
    selectedCount: Number(selectedCount || 0),
    rejectedCount: Number(rejectedCount || 0),
    totalCount: Number(totalCount || 0),
    revision: Number(revision || 1),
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

async function ensureFolderProgressMap(key) {
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: key,
      UpdateExpression: "SET folderProgress = if_not_exists(folderProgress, :emptyMap)",
      ExpressionAttributeValues: { ":emptyMap": {} }
    })
  );
}

/**
 * 6. Save Per-Folder Selection Progress & Notify Admin Portal
 * Path: POST /api/v1/customer/events/:eventId/folders/:folderId/save
 */
exports.saveFolderProgress = async (eventId, folderId, body, headers, sendResponse) => {
  const decoded = verifyToken(headers);
  if (!decoded) return sendResponse(401, { error: "Unauthorized or expired token" });

  const cleanEventId = String(eventId || "").trim();
  const cleanFolderId = String(folderId || "").trim();
  if (!cleanEventId || !cleanFolderId) {
    return sendResponse(400, { error: "eventId and folderId are required" });
  }

  const queryRes = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND SK = :sk",
      ExpressionAttributeValues: {
        ":pk": `PHONE#${decoded.phone}`,
        ":sk": `EVENT#${cleanEventId}`
      }
    })
  );

  if (!queryRes.Items || queryRes.Items.length === 0) {
    return sendResponse(404, { error: "Event not found or you don't have access" });
  }

  const event = queryRes.Items[0];
  const folders = decompressFolders(event.folders);
  const targetFolder = (folders || []).find((f) => String(f.id) === cleanFolderId);

  if (!targetFolder) {
    return sendResponse(404, { error: "Folder not found in this event" });
  }

  const payload = body || {};
  const selectedPhotoIds = Array.isArray(payload.selectedPhotoIds)
    ? payload.selectedPhotoIds
    : Array.isArray(event.selectedPhotoIds)
      ? event.selectedPhotoIds
      : [];
  const rejectedPhotoIds = Array.isArray(payload.rejectedPhotoIds)
    ? payload.rejectedPhotoIds
    : Array.isArray(event.rejectedPhotoIds)
      ? event.rejectedPhotoIds
      : [];
  const photoComments =
    payload.photoComments && typeof payload.photoComments === "object" && !Array.isArray(payload.photoComments)
      ? payload.photoComments
      : event.photoComments && typeof event.photoComments === "object"
        ? event.photoComments
        : {};

  // Compute authoritative counts for this folder without touching compressed binary `folders`
  const folderPhotos = Array.isArray(targetFolder.photos) ? targetFolder.photos : [];
  const totalCount = folderPhotos.length;
  const selectedSet = new Set(selectedPhotoIds.map(String));
  const rejectedSet = new Set(rejectedPhotoIds.map(String));

  let selectedCount = 0;
  let rejectedCount = 0;
  for (const photo of folderPhotos) {
    const pid = photo && photo.id !== undefined && photo.id !== null ? String(photo.id) : null;
    if (!pid) continue;
    if (selectedSet.has(pid)) {
      selectedCount += 1;
    } else if (rejectedSet.has(pid)) {
      rejectedCount += 1;
    }
  }

  const folderKey = String(targetFolder.id);
  const folderName = targetFolder.name || payload.folderName || "Untitled Folder";
  const existingMap =
    event.folderProgress && typeof event.folderProgress === "object" && !Array.isArray(event.folderProgress)
      ? event.folderProgress
      : null;
  const prevEntry = existingMap ? existingMap[folderKey] : null;
  const prevRev = prevEntry && typeof prevEntry.revision === "number" ? prevEntry.revision : 0;
  const revision = prevRev + 1;
  const nowIso = new Date().toISOString();

  const folderEntry = {
    status: "saved",
    folderName,
    savedAt: nowIso,
    selectedCount,
    rejectedCount,
    totalCount,
    revision,
    adminSeenAt: null,
    adminDownloadedAt: null
  };

  const eventKey = { PK: event.PK, SK: event.SK };
  if (!existingMap) {
    await ensureFolderProgressMap(eventKey);
  }

  const updateParams = {
    TableName: TABLE_NAME,
    Key: eventKey,
    UpdateExpression:
      "SET selectedPhotoIds = :sel, rejectedPhotoIds = :rej, photoComments = :com, folderProgress.#fid = :fp, lastSavedFolderAt = :now, updatedAt = :now",
    ExpressionAttributeNames: {
      "#fid": folderKey
    },
    ExpressionAttributeValues: {
      ":sel": selectedPhotoIds,
      ":rej": rejectedPhotoIds,
      ":com": photoComments,
      ":fp": folderEntry,
      ":now": nowIso
    }
  };

  try {
    await docClient.send(new UpdateCommand(updateParams));
  } catch (err) {
    if (err.name === "ValidationException" && err.message && err.message.includes("document path")) {
      await ensureFolderProgressMap(eventKey);
      await docClient.send(new UpdateCommand(updateParams));
    } else {
      throw err;
    }
  }

  const notif = await createAdminNotification({
    type: prevRev ? "folder_updated" : "folder_saved",
    eventId: cleanEventId,
    eventName: event.eventName,
    customerPhone: event.customerPhone || decoded.phone,
    customerName: event.customerName,
    folderId: folderKey,
    folderName,
    selectedCount,
    rejectedCount,
    totalCount,
    revision,
    createdAt: nowIso
  });

  const mergedFolderProgress = {
    ...(existingMap || {}),
    [folderKey]: folderEntry
  };

  return sendResponse(200, {
    message: "Folder saved successfully",
    folderId: folderKey,
    folderName,
    folderProgress: mergedFolderProgress,
    savedFolder: folderEntry,
    notificationId: notif.id
  });
};