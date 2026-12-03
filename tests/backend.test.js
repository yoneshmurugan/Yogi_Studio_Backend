'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const BACKEND_ROOT = path.resolve(__dirname, '..');
process.env.DYNAMODB_TABLE = 'YogiStudioData-test';
process.env.JWT_SECRET = 'unit-test-jwt-secret';
process.env.ADMIN_EMAIL = 'admin@yogi.studio,nsbalamurukan1980@gmail.com';

const { privateKey: TEST_RSA_PRIVATE_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});

const TEST_SERVICE_ACCOUNT = {
  type: 'service_account',
  project_id: 'sib-ceb2d',
  private_key_id: 'test-key-id',
  private_key: TEST_RSA_PRIVATE_KEY,
  client_email: 'firebase-adminsdk-test@sib-ceb2d.iam.gserviceaccount.com',
  client_id: '1234567890',
  auth_uri: 'https://accounts.google.com/o/oauth2/auth',
  token_uri: 'https://oauth2.googleapis.com/token'
};

process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify(TEST_SERVICE_ACCOUNT);

const jwt = require('jsonwebtoken');
const { compressFolders } = require(path.join(BACKEND_ROOT, 'src/utils/helpers'));
const dbModule = require(path.join(BACKEND_ROOT, 'src/utils/db'));
const firebaseAdmin = require(path.join(BACKEND_ROOT, 'src/utils/firebaseAdmin'));
const matchFace = require(path.join(BACKEND_ROOT, 'src/handlers/matchFace'));
const apiHandler = require(path.join(BACKEND_ROOT, 'src/handlers/apiHandler'));

/**
 * Estimate DynamoDB item byte size conservatively.
 */
function estimateDynamoItemSize(val) {
  if (val === null || val === undefined) return 1;
  if (typeof val === 'boolean') return 1;
  if (typeof val === 'number') return 21;
  if (typeof val === 'string') return Buffer.byteLength(val, 'utf8');
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) return val.length;
  if (Array.isArray(val)) {
    let total = 3;
    for (const el of val) total += 1 + estimateDynamoItemSize(el);
    return total;
  }
  if (typeof val === 'object') {
    let total = 3;
    for (const [k, v] of Object.entries(val)) {
      if (v === undefined) continue;
      total += Buffer.byteLength(k, 'utf8') + estimateDynamoItemSize(v);
    }
    return total;
  }
  return 0;
}

/**
 * In-memory DynamoDB DocumentClient mock that validates nested update paths
 * (throwing ValidationException if parent map does not exist yet).
 */
function createInMemoryDynamoMock() {
  const store = new Map(); // key = `${PK}\u0000${SK}` -> item

  const keyStr = (k) => `${k.PK}\u0000${k.SK}`;
  const clone = (v) => {
    if (Buffer.isBuffer(v)) return Buffer.from(v);
    if (v instanceof Uint8Array) return Buffer.from(v);
    if (Array.isArray(v)) return v.map(clone);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) out[k] = clone(val);
      return out;
    }
    return v;
  };

  function resolveName(part, names) {
    return part.startsWith('#') && names && names[part] !== undefined ? names[part] : part;
  }

  function resolveExprValue(expr, values, item, names) {
    const ifNotExistsMatch = expr.match(/^if_not_exists\((.+),\s*(:\w+)\)$/);
    if (ifNotExistsMatch) {
      const pathParts = ifNotExistsMatch[1].trim().split('.').map((p) => resolveName(p, names));
      let cur = item;
      let exists = Boolean(cur);
      for (const p of pathParts) {
        if (!cur || typeof cur !== 'object' || !(p in cur)) {
          exists = false;
          break;
        }
        cur = cur[p];
      }
      return exists ? clone(cur) : clone(values[ifNotExistsMatch[2]]);
    }
    return clone(values[expr]);
  }

  async function send(command) {
    const name = command.constructor?.name;
    const input = command.input || {};

    if (name === 'PutCommand') {
      const item = clone(input.Item);
      const ks = keyStr(item);
      if (input.ConditionExpression === 'attribute_not_exists(PK)' && store.has(ks)) {
        const err = new Error('The conditional request failed');
        err.name = 'ConditionalCheckFailedException';
        throw err;
      }
      store.set(ks, item);
      return {};
    }

    if (name === 'DeleteCommand') {
      const ks = keyStr(input.Key);
      if (input.ConditionExpression === 'attribute_exists(PK)' && !store.has(ks)) {
        const err = new Error('The conditional request failed');
        err.name = 'ConditionalCheckFailedException';
        throw err;
      }
      store.delete(ks);
      return {};
    }

    if (name === 'QueryCommand') {
      const values = input.ExpressionAttributeValues || {};
      let items = Array.from(store.values()).map(clone);

      if (input.IndexName === 'GSI1') {
        const gsiPk = values[':typePk'];
        items = items.filter((it) => it.GSI1_PK === gsiPk);
        items.sort((a, b) => String(a.GSI1_SK || '').localeCompare(String(b.GSI1_SK || '')));
      } else {
        const pk = values[':pk'];
        items = items.filter((it) => it.PK === pk);
        if (values[':sk'] !== undefined) {
          items = items.filter((it) => it.SK === values[':sk']);
        } else if (values[':skPrefix'] !== undefined) {
          const prefix = String(values[':skPrefix']);
          items = items.filter((it) => String(it.SK || '').startsWith(prefix));
        }
        items.sort((a, b) => String(a.SK || '').localeCompare(String(b.SK || '')));
      }

      if (input.ScanIndexForward === false) {
        items.reverse();
      }

      if (input.FilterExpression && input.FilterExpression.includes('readAt = :nullVal')) {
        items = items.filter((it) => it.readAt === undefined || it.readAt === null);
      }

      if (input.Limit && items.length > input.Limit) {
        items = items.slice(0, input.Limit);
      }

      return { Items: items };
    }

    if (name === 'UpdateCommand') {
      const ks = keyStr(input.Key);
      if (input.ConditionExpression === 'attribute_exists(PK)' && !store.has(ks)) {
        const err = new Error('The conditional request failed');
        err.name = 'ConditionalCheckFailedException';
        throw err;
      }
      const existing = store.get(ks) ? clone(store.get(ks)) : { PK: input.Key.PK, SK: input.Key.SK };
      const names = input.ExpressionAttributeNames || {};
      const values = input.ExpressionAttributeValues || {};
      const setExpr = String(input.UpdateExpression || '').replace(/^SET\s+/i, '');

      // Split top-level assignments while ignoring commas inside if_not_exists(...)
      const assignments = [];
      let depth = 0;
      let start = 0;
      for (let i = 0; i < setExpr.length; i++) {
        if (setExpr[i] === '(') depth++;
        else if (setExpr[i] === ')') depth--;
        else if (setExpr[i] === ',' && depth === 0) {
          assignments.push(setExpr.slice(start, i).trim());
          start = i + 1;
        }
      }
      if (start < setExpr.length) assignments.push(setExpr.slice(start).trim());

      for (const assign of assignments) {
        const eqIdx = assign.indexOf('=');
        const lhs = assign.slice(0, eqIdx).trim();
        const rhs = assign.slice(eqIdx + 1).trim();
        const parts = lhs.split('.').map((p) => resolveName(p.trim(), names));
        const newVal = resolveExprValue(rhs, values, existing, names);

        let cur = existing;
        for (let i = 0; i < parts.length - 1; i++) {
          const seg = parts[i];
          if (!cur || typeof cur !== 'object' || !(seg in cur) || cur[seg] === null || typeof cur[seg] !== 'object') {
            const err = new Error('The document path provided in the update expression is invalid for update');
            err.name = 'ValidationException';
            throw err;
          }
          cur = cur[seg];
        }
        cur[parts[parts.length - 1]] = newVal;
      }

      store.set(ks, existing);
      return { Attributes: clone(existing) };
    }

    throw new Error(`Unsupported mock Dynamo command: ${name}`);
  }

  return { store, send };
}

test('firebaseAdmin initializes credential.cert from JSON/base64 and handles fallback cleanly', () => {
  const rawJson = JSON.stringify(TEST_SERVICE_ACCOUNT);
  const parsedDirect = firebaseAdmin.parseServiceAccount(rawJson);
  assert.equal(parsedDirect.project_id, 'sib-ceb2d');
  assert.ok(parsedDirect.private_key.includes('BEGIN PRIVATE KEY'));

  const b64 = Buffer.from(rawJson, 'utf8').toString('base64');
  const parsedB64 = firebaseAdmin.parseServiceAccount(b64);
  assert.equal(parsedB64.client_email, parsedDirect.client_email);

  // Verify boot initialized real Firebase credential on default app
  assert.ok(firebaseAdmin.apps.length >= 1);
  assert.ok(firebaseAdmin.apps[0].options.credential);
  assert.equal(firebaseAdmin.apps[0].options.projectId, 'sib-ceb2d');
  assert.equal(typeof firebaseAdmin.messaging().sendEachForMulticast, 'function');

  // Verify credential.cert also works with base64-decoded service account
  const cert = firebaseAdmin.credential.cert(parsedB64);
  assert.ok(cert);

  // Verify empty input returns null cleanly
  assert.equal(firebaseAdmin.parseServiceAccount(''), null);
});

test('matchFace supports manifest delta filtering, gzipped batches, deduplication, and legacy fallback', async () => {
  const originalFetch = global.fetch;
  const fetchLog = [];

  const vecA = [1, 0, 0, 0];
  const vecOther = [0, 1, 0, 0];

  const manifest = {
    eventId: 'WEDDING2026',
    updatedAt: '2026-12-03T12:00:00.000Z',
    totalPhotos: 4,
    batches: [
      {
        batchId: 'b1',
        url: 'https://example.com/batches/b1.json.gz',
        createdAt: '2026-12-02T10:00:00.000Z',
        photoCount: 2
      },
      {
        batchId: 'b2',
        url: 'https://example.com/batches/b2.json.gz',
        createdAt: '2026-12-03T12:00:00.000Z',
        photoCount: 2
      }
    ]
  };

  const batch1Payload = {
    batchId: 'b1',
    createdAt: '2026-12-02T10:00:00.000Z',
    photos: [
      { photoUrl: 'https://cdn.example.com/old_match.jpg', faceEmbeddings: [vecA] },
      { photoUrl: 'https://cdn.example.com/old_miss.jpg', faceEmbeddings: [vecOther] }
    ]
  };

  const batch2Payload = {
    batchId: 'b2',
    createdAt: '2026-12-03T12:00:00.000Z',
    photos: [
      { photoUrl: 'https://cdn.example.com/new_match.jpg', faceEmbeddings: [vecOther, vecA] },
      { photoUrl: 'https://cdn.example.com/new_match.jpg', faceEmbeddings: [vecA] }, // duplicate URL
      { photoUrl: 'https://cdn.example.com/new_miss.jpg', faceEmbeddings: [vecOther] }
    ]
  };

  const legacyIndex = {
    photos: [
      { photoUrl: 'https://cdn.example.com/legacy1.jpg', faceEmbeddings: [vecA] },
      { photoUrl: 'https://cdn.example.com/legacy1.jpg', faceEmbeddings: [vecA] },
      { photoUrl: 'https://cdn.example.com/legacy2.jpg', faceEmbeddings: [vecOther] }
    ]
  };

  global.fetch = async (url) => {
    fetchLog.push(url);
    let buf;
    if (url === 'https://example.com/manifest.json') {
      buf = Buffer.from(JSON.stringify(manifest), 'utf8');
    } else if (url === 'https://example.com/batches/b1.json.gz') {
      buf = zlib.gzipSync(JSON.stringify(batch1Payload));
    } else if (url === 'https://example.com/batches/b2.json.gz') {
      // Test gzip buffer directly
      buf = zlib.gzipSync(JSON.stringify(batch2Payload));
    } else if (url === 'https://example.com/legacy_face_index.json') {
      // Plain JSON buffer
      buf = Buffer.from(JSON.stringify(legacyIndex), 'utf8');
    } else {
      return { ok: false, status: 404, statusText: 'Not Found' };
    }
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    };
  };

  try {
    // 1. Incremental delta since 2026-12-02T10:00:00.000Z -> must skip b1 and fetch ONLY b2
    fetchLog.length = 0;
    const resDelta = await matchFace.handler({
      body: JSON.stringify({
        eventId: 'WEDDING2026',
        manifestUrl: 'https://example.com/manifest.json',
        selfieVector: vecA,
        since: '2026-12-02T10:00:00.000Z'
      })
    });
    assert.equal(resDelta.statusCode, 200);
    const deltaBody = JSON.parse(resDelta.body);
    assert.equal(deltaBody.matchesFound, 1);
    assert.deepEqual(deltaBody.photos, ['https://cdn.example.com/new_match.jpg']);
    assert.deepEqual(deltaBody.newPhotos, ['https://cdn.example.com/new_match.jpg']);
    assert.equal(deltaBody.totalIndexedPhotos, 4);
    assert.equal(deltaBody.checkedThrough, '2026-12-03T12:00:00.000Z');
    assert.ok(!fetchLog.includes('https://example.com/batches/b1.json.gz'));
    assert.ok(fetchLog.includes('https://example.com/batches/b2.json.gz'));

    // 2. Zero unread batches -> skippedBatches: true
    fetchLog.length = 0;
    const resZero = await matchFace.handler({
      body: JSON.stringify({
        eventId: 'WEDDING2026',
        manifestUrl: 'https://example.com/manifest.json',
        selfieVector: vecA,
        since: '2026-12-03T12:00:00.000Z'
      })
    });
    assert.equal(resZero.statusCode, 200);
    const zeroBody = JSON.parse(resZero.body);
    assert.equal(zeroBody.skippedBatches, true);
    assert.equal(zeroBody.matchesFound, 0);
    assert.deepEqual(zeroBody.photos, []);
    assert.deepEqual(zeroBody.newPhotos, []);
    assert.equal(zeroBody.checkedThrough, '2026-12-03T12:00:00.000Z');
    assert.equal(fetchLog.length, 1); // Only manifest.json fetched

    // 3. Legacy indexUrl fallback with deduplication
    const resLegacy = await matchFace.handler({
      body: JSON.stringify({
        eventId: 'LEGACY',
        indexUrl: 'https://example.com/legacy_face_index.json',
        selfieVector: vecA
      })
    });
    assert.equal(resLegacy.statusCode, 200);
    const legacyBody = JSON.parse(resLegacy.body);
    assert.equal(legacyBody.matchesFound, 1);
    assert.deepEqual(legacyBody.photos, ['https://cdn.example.com/legacy1.jpg']);
  } finally {
    global.fetch = originalFetch;
  }
});

test('apiHandler routes: AI push subscribe/notify/cleanup, deferred links, folder save & DynamoDB 400KB size safety', async (t) => {
  const mockDb = createInMemoryDynamoMock();
  const origSend = dbModule.docClient.send;
  dbModule.docClient.send = mockDb.send;

  const authInst = firebaseAdmin.auth();
  const messagingInst = firebaseAdmin.messaging();
  const origVerifyIdToken = authInst.verifyIdToken;
  const origSendEach = messagingInst.sendEachForMulticast;
  let capturedMulticast = null;

  authInst.verifyIdToken = async (token) => {
    if (token === 'valid-admin-token') return { email: 'admin@yogi.studio' };
    throw new Error('Invalid token');
  };

  messagingInst.sendEachForMulticast = async (msg) => {
    capturedMulticast = msg;
    return {
      successCount: 1,
      failureCount: 1,
      responses: [
        { success: true, messageId: 'msg-1' },
        {
          success: false,
          error: { code: 'messaging/registration-token-not-registered' }
        }
      ]
    };
  };

  try {
    // --- A. AI Push subscribe, notify, cleanup & unsubscribe ---
    const sub1 = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/ai-events/HALDI%202026/subscribe',
      headers: { origin: 'https://www.yogidigitalstudio.in' },
      body: JSON.stringify({ deviceToken: 'token-valid-1', platform: 'ios' })
    });
    assert.equal(sub1.statusCode, 200);

    const sub2 = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/ai-events/HALDI%202026/subscribe',
      headers: { origin: 'https://www.yogidigitalstudio.in' },
      body: JSON.stringify({ deviceToken: 'token-stale-2', platform: 'android' })
    });
    assert.equal(sub2.statusCode, 200);

    // Verify unauthorized notify blocked
    const unauthNotify = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/admin/ai-events/HALDI%202026/notify',
      headers: {},
      body: null
    });
    assert.equal(unauthNotify.statusCode, 401);

    // Authorized notify
    const notifyRes = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/admin/ai-events/HALDI%202026/notify',
      headers: { authorization: 'Bearer valid-admin-token' },
      body: null
    });
    assert.equal(notifyRes.statusCode, 200);
    const notifyBody = JSON.parse(notifyRes.body);
    assert.equal(notifyBody.sentCount, 1);
    assert.equal(notifyBody.failedCount, 1);
    assert.equal(notifyBody.cleanedCount, 1);
    assert.equal(capturedMulticast.data.route, '/ai-search');
    assert.equal(capturedMulticast.data.eventId, 'HALDI 2026');
    assert.ok(capturedMulticast.notification.body.includes('HALDI 2026'));

    // Stale token was deleted; valid token remains until explicit unsubscribe
    const remainingPushItems = Array.from(mockDb.store.values()).filter((i) => i.PK === 'AI_EVENT#HALDI 2026');
    assert.equal(remainingPushItems.length, 1);
    assert.equal(remainingPushItems[0].deviceToken, 'token-valid-1');

    const unsub1 = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/ai-events/HALDI%202026/unsubscribe',
      headers: {},
      body: JSON.stringify({ deviceToken: 'token-valid-1' })
    });
    assert.equal(unsub1.statusCode, 200);
    const afterUnsubItems = Array.from(mockDb.store.values()).filter((i) => i.PK === 'AI_EVENT#HALDI 2026');
    assert.equal(afterUnsubItems.length, 0);

    // --- B. Deferred Link create & single-use claim ---
    const dlCreate = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/deferred-link',
      headers: { 'x-forwarded-for': '203.0.113.42, 10.0.0.1' },
      body: JSON.stringify({
        route: '/ai-search?eventId=HALDI2026',
        eventId: 'HALDI2026',
        platform: 'ios',
        timezone: 'Asia/Kolkata',
        screenWidth: 390,
        screenHeight: 844
      })
    });
    assert.equal(dlCreate.statusCode, 201);

    const dlClaim = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/deferred-link/claim',
      headers: { 'x-forwarded-for': '203.0.113.42' },
      body: JSON.stringify({ platform: 'ios', timezone: 'Asia/Kolkata', screenWidth: 390 })
    });
    assert.equal(dlClaim.statusCode, 200);
    assert.deepEqual(JSON.parse(dlClaim.body), {
      found: true,
      route: '/ai-search?eventId=HALDI2026',
      eventId: 'HALDI2026'
    });

    // Second claim must return found: false
    const dlClaim2 = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/deferred-link/claim',
      headers: { 'x-forwarded-for': '203.0.113.42' },
      body: JSON.stringify({ platform: 'ios' })
    });
    assert.equal(dlClaim2.statusCode, 200);
    assert.deepEqual(JSON.parse(dlClaim2.body), { found: false });

    // --- C. Per-folder Save & DynamoDB 400KB safety check on Pava-Pramoth (9,027 photos) ---
    const eventsRaw = JSON.parse(fs.readFileSync(path.join(BACKEND_ROOT, 'events.json'), 'utf8'));
    const eventsList = Array.isArray(eventsRaw) ? eventsRaw : eventsRaw.events;
    const bigEvent = eventsList.reduce(
      (max, ev) => ((ev.folders?.length || 0) > (max.folders?.length || 0) ? ev : max),
      eventsList[0]
    );
    const compressedFolders = compressFolders(bigEvent.folders);
    const compressedSnapshot = Buffer.from(compressedFolders);

    const seededItem = {
      PK: `PHONE#${bigEvent.customerPhone}`,
      SK: `EVENT#${bigEvent.id}`,
      GSI1_PK: 'TYPE#EVENT',
      GSI1_SK: `DATE#${bigEvent.createdAt}`,
      id: bigEvent.id,
      customerPhone: bigEvent.customerPhone,
      customerName: bigEvent.customerName,
      eventName: bigEvent.eventName,
      status: 'active',
      folders: compressedFolders,
      createdAt: bigEvent.createdAt,
      updatedAt: bigEvent.updatedAt
    };
    mockDb.store.set(`${seededItem.PK}\u0000${seededItem.SK}`, seededItem);

    const customerJwt = jwt.sign({ phone: bigEvent.customerPhone }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const firstFolder = bigEvent.folders[0];
    const selectedIds = firstFolder.photos.slice(0, 5).map((p) => p.id);
    const rejectedIds = firstFolder.photos.slice(5, 8).map((p) => p.id);

    // Revision 1 save (exercises missing folderProgress initialization too)
    const saveRes1 = await apiHandler.handler({
      httpMethod: 'POST',
      path: `/api/v1/customer/events/${bigEvent.id}/folders/${firstFolder.id}/save`,
      headers: { authorization: `Bearer ${customerJwt}` },
      body: JSON.stringify({
        selectedPhotoIds: selectedIds,
        rejectedPhotoIds: rejectedIds,
        photoComments: { [selectedIds[0]]: 'Retouch skin softly' }
      })
    });
    assert.equal(saveRes1.statusCode, 200);
    const saveBody1 = JSON.parse(saveRes1.body);
    assert.equal(saveBody1.savedFolder.selectedCount, 5);
    assert.equal(saveBody1.savedFolder.rejectedCount, 3);
    assert.equal(saveBody1.savedFolder.totalCount, firstFolder.photos.length);
    assert.equal(saveBody1.savedFolder.revision, 1);

    // Verify compressed folders binary was NOT mutated
    const storedAfterSave = mockDb.store.get(`${seededItem.PK}\u0000${seededItem.SK}`);
    assert.ok(Buffer.isBuffer(storedAfterSave.folders));
    assert.equal(Buffer.compare(storedAfterSave.folders, compressedSnapshot), 0);

    // Revision 2 save with 0 selected photos allowed
    const saveRes2 = await apiHandler.handler({
      httpMethod: 'POST',
      path: `/api/v1/customer/events/${bigEvent.id}/folders/${firstFolder.id}/save`,
      headers: { authorization: `Bearer ${customerJwt}` },
      body: JSON.stringify({
        selectedPhotoIds: [],
        rejectedPhotoIds: [],
        photoComments: {}
      })
    });
    assert.equal(saveRes2.statusCode, 200);
    const saveBody2 = JSON.parse(saveRes2.body);
    assert.equal(saveBody2.savedFolder.selectedCount, 0);
    assert.equal(saveBody2.savedFolder.revision, 2);

    // Simulate saving ALL 15 folders in Pava-Pramoth and check DynamoDB 400KB (409,600 B) limit
    for (const f of bigEvent.folders.slice(1)) {
      const fRes = await apiHandler.handler({
        httpMethod: 'POST',
        path: `/api/v1/customer/events/${bigEvent.id}/folders/${f.id}/save`,
        headers: { authorization: `Bearer ${customerJwt}` },
        body: JSON.stringify({
          selectedPhotoIds: f.photos.slice(0, 10).map((p) => p.id),
          rejectedPhotoIds: [],
          photoComments: {}
        })
      });
      assert.equal(fRes.statusCode, 200);
    }

    const finalBigItem = mockDb.store.get(`${seededItem.PK}\u0000${seededItem.SK}`);
    const estimatedBytes = estimateDynamoItemSize(finalBigItem);
    t.diagnostic(`Pava-Pramoth (15 folders, 9027 photos) compressed item size: ${estimatedBytes} bytes (limit 409600)`);
    assert.ok(
      estimatedBytes < 409600,
      `Expected DynamoDB item size < 409600 bytes, got ${estimatedBytes} bytes`
    );

    // PATCH progress stamps updatedAt
    const prevUpdatedAt = finalBigItem.updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    const progRes = await apiHandler.handler({
      httpMethod: 'PATCH',
      path: `/api/v1/customer/events/${bigEvent.id}/progress`,
      headers: { authorization: `Bearer ${customerJwt}` },
      body: JSON.stringify({ selectedPhotoIds: [selectedIds[0]], rejectedPhotoIds: [], photoComments: {} })
    });
    assert.equal(progRes.statusCode, 200);
    assert.notEqual(mockDb.store.get(`${seededItem.PK}\u0000${seededItem.SK}`).updatedAt, prevUpdatedAt);

    // Admin notifications list, read single (by UUID and SK), read-all & folder acknowledge (via GSI1)
    const notifListRes = await apiHandler.handler({
      httpMethod: 'GET',
      path: '/api/v1/admin/notifications',
      headers: { authorization: 'Bearer valid-admin-token' },
      queryStringParameters: {}
    });
    assert.equal(notifListRes.statusCode, 200);
    const notifListBody = JSON.parse(notifListRes.body);
    assert.equal(notifListBody.unreadCount, 16); // 15 folders + 1 revision-2 update
    assert.equal(notifListBody.notifications[0].type, 'folder_saved');
    assert.ok(notifListBody.notifications.some((n) => n.type === 'folder_updated'));

    // Mark one notification read by UUID id
    const targetNotif = notifListBody.notifications[0];
    const readOneRes = await apiHandler.handler({
      httpMethod: 'PATCH',
      path: `/api/v1/admin/notifications/${targetNotif.id}/read`,
      headers: { authorization: 'Bearer valid-admin-token' }
    });
    assert.equal(readOneRes.statusCode, 200);

    // Mark all notifications read
    const readAllRes = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/admin/notifications/read-all',
      headers: { authorization: 'Bearer valid-admin-token' }
    });
    assert.equal(readAllRes.statusCode, 200);
    assert.equal(JSON.parse(readAllRes.body).updatedCount, 15);

    // Acknowledge folder download without ?phone= (exercises GSI1 lookup)
    const ackRes = await apiHandler.handler({
      httpMethod: 'PATCH',
      path: `/api/v1/admin/events/${bigEvent.id}/folders/${firstFolder.id}/acknowledge`,
      headers: { authorization: 'Bearer valid-admin-token' },
      queryStringParameters: {}
    });
    assert.equal(ackRes.statusCode, 200);
    const ackBody = JSON.parse(ackRes.body);
    assert.ok(ackBody.adminDownloadedAt);
    assert.ok(ackBody.folderProgressEntry);
    assert.equal(ackBody.folderProgressEntry.status, 'saved');
    assert.equal(ackBody.folderProgressEntry.folderName, firstFolder.name);
    assert.equal(ackBody.folderProgressEntry.revision, 2);
    assert.equal(ackBody.folderProgressEntry.adminDownloadedAt, ackBody.adminDownloadedAt);
    assert.equal(ackBody.folderProgressEntry.adminSeenAt, ackBody.adminDownloadedAt);
    assert.equal(
      mockDb.store.get(`${seededItem.PK}\u0000${seededItem.SK}`).folderProgress[String(firstFolder.id)]
        .adminDownloadedAt,
      ackBody.adminDownloadedAt
    );

    // Submit selections writes event_finalised notification
    const submitRes = await apiHandler.handler({
      httpMethod: 'POST',
      path: `/api/v1/customer/events/${bigEvent.id}/submit-selections`,
      headers: { authorization: `Bearer ${customerJwt}` },
      body: JSON.stringify({ selectedPhotoIds: [selectedIds[0]], photoComments: {} })
    });
    assert.equal(submitRes.statusCode, 200);

    const afterSubmitNotifs = await apiHandler.handler({
      httpMethod: 'GET',
      path: '/api/v1/admin/notifications',
      headers: { authorization: 'Bearer valid-admin-token' },
      queryStringParameters: {}
    });
    const afterSubmitBody = JSON.parse(afterSubmitNotifs.body);
    assert.equal(afterSubmitBody.unreadCount, 1);
    assert.equal(afterSubmitBody.notifications[0].type, 'event_finalised');

    // --- D. Admin User Phone Update (404, 409 collision, and clean migration) ---
    const oldPhone = bigEvent.customerPhone;
    const takenPhone = '+919900000099';
    const targetPhone = '+919988776655';

    // Seed user profile for oldPhone and a separate profile for takenPhone
    mockDb.store.set(`PHONE#${oldPhone}\u0000PROFILE#${oldPhone}`, {
      PK: `PHONE#${oldPhone}`,
      SK: `PROFILE#${oldPhone}`,
      GSI1_PK: 'TYPE#USER',
      GSI1_SK: `DATE#${bigEvent.createdAt}`,
      id: 101,
      name: bigEvent.customerName,
      phone: oldPhone,
      status: 'active',
      createdAt: bigEvent.createdAt,
      updatedAt: bigEvent.updatedAt
    });
    mockDb.store.set(`PHONE#${takenPhone}\u0000PROFILE#${takenPhone}`, {
      PK: `PHONE#${takenPhone}`,
      SK: `PROFILE#${takenPhone}`,
      GSI1_PK: 'TYPE#USER',
      GSI1_SK: `DATE#${bigEvent.createdAt}`,
      id: 102,
      name: 'Existing User',
      phone: takenPhone,
      status: 'active',
      createdAt: bigEvent.createdAt,
      updatedAt: bigEvent.updatedAt
    });

    // 404 when source user does not exist
    const missingUserRes = await apiHandler.handler({
      httpMethod: 'PATCH',
      path: `/api/v1/admin/users/${encodeURIComponent('+919900000001')}/phone`,
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ newPhone: targetPhone })
    });
    assert.equal(missingUserRes.statusCode, 404);

    // 409 when target phone already exists
    const collisionRes = await apiHandler.handler({
      httpMethod: 'PATCH',
      path: `/api/v1/admin/users/${encodeURIComponent(oldPhone)}/phone`,
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ newPhone: takenPhone })
    });
    assert.equal(collisionRes.statusCode, 409);

    // 200 clean migration of PROFILE# and EVENT# (preserving compressed binary folders)
    const preMigrateFolders = Buffer.from(
      mockDb.store.get(`PHONE#${oldPhone}\u0000EVENT#${bigEvent.id}`).folders
    );
    const migrateRes = await apiHandler.handler({
      httpMethod: 'PATCH',
      path: `/api/v1/admin/users/${encodeURIComponent(oldPhone)}/phone`,
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ newPhone: targetPhone })
    });
    assert.equal(migrateRes.statusCode, 200);
    const migrateBody = JSON.parse(migrateRes.body);
    assert.equal(migrateBody.oldPhone, oldPhone);
    assert.equal(migrateBody.newPhone, targetPhone);
    assert.equal(migrateBody.migratedCount, 2);
    assert.equal(migrateBody.user.phone, targetPhone);

    // Old items removed; new items exist with preserved binary folders
    const oldLeftovers = Array.from(mockDb.store.values()).filter((i) => i.PK === `PHONE#${oldPhone}`);
    assert.equal(oldLeftovers.length, 0);
    const newProfile = mockDb.store.get(`PHONE#${targetPhone}\u0000PROFILE#${targetPhone}`);
    const newEvent = mockDb.store.get(`PHONE#${targetPhone}\u0000EVENT#${bigEvent.id}`);
    assert.ok(newProfile);
    assert.ok(newEvent);
    assert.equal(newEvent.customerPhone, targetPhone);
    assert.ok(Buffer.isBuffer(newEvent.folders));
    assert.equal(Buffer.compare(newEvent.folders, preMigrateFolders), 0);

    // Also accept { phone } payload variant (from targetPhone -> +919988776600)
    const secondTarget = '+919988776600';
    const migrateAltRes = await apiHandler.handler({
      httpMethod: 'PATCH',
      path: `/api/v1/admin/users/${encodeURIComponent(targetPhone)}/phone`,
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ phone: secondTarget })
    });
    assert.equal(migrateAltRes.statusCode, 200);
    assert.equal(JSON.parse(migrateAltRes.body).newPhone, secondTarget);
    // --- E. Global Push Device Registration & Admin Test Push ---
    messagingInst.sendEachForMulticast = async (msg) => ({
      successCount: msg.tokens.length,
      failureCount: 0,
      responses: msg.tokens.map((_, i) => ({ success: true, messageId: `test-msg-${i}` }))
    });

    const regDeviceRes = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/push-devices/register',
      body: JSON.stringify({ deviceToken: 'tok-global-device-1', platform: 'ios' })
    });
    assert.equal(regDeviceRes.statusCode, 200);
    assert.equal(JSON.parse(regDeviceRes.body).registered, true);

    const testPushAllRes = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/admin/push/test',
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ title: 'Admin Check', body: 'Hello from dashboard' })
    });
    assert.equal(testPushAllRes.statusCode, 200);
    const testPushAllBody = JSON.parse(testPushAllRes.body);
    assert.equal(testPushAllBody.targetScope, 'all_devices');
    assert.ok(testPushAllBody.registeredDevices >= 1);
    assert.equal(testPushAllBody.sentCount, testPushAllBody.registeredDevices);
    assert.equal(testPushAllBody.failedCount, 0);

    const testPushEmptyEventRes = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/admin/push/test',
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ eventId: 'NON_EXISTENT_EVENT' })
    });
    assert.equal(testPushEmptyEventRes.statusCode, 200);
    assert.equal(JSON.parse(testPushEmptyEventRes.body).registeredDevices, 0);
  } finally {
    dbModule.docClient.send = origSend;
    authInst.verifyIdToken = origVerifyIdToken;
    messagingInst.sendEachForMulticast = origSendEach;
  }
});
