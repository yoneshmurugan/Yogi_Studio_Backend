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
const leadsRoutes = require(path.join(BACKEND_ROOT, 'src/routes/leads'));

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

    if (name === 'GetCommand') {
      const ks = keyStr(input.Key);
      const item = store.get(ks);
      return item ? { Item: clone(item) } : {};
    }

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
      const rawUpdate = String(input.UpdateExpression || '').trim();
      const addIdx = rawUpdate.search(/\bADD\s+/i);
      const setPart = addIdx >= 0 ? rawUpdate.slice(0, addIdx).trim() : rawUpdate;
      const addPart = addIdx >= 0 ? rawUpdate.slice(addIdx).replace(/^ADD\s+/i, '').trim() : '';
      const setExpr = setPart.replace(/^SET\s+/i, '').trim();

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
        if (!assign) continue;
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

      if (addPart) {
        for (const addClause of addPart.split(',')) {
          const tokens = addClause.trim().split(/\s+/);
          if (tokens.length === 2) {
            const field = resolveName(tokens[0], names);
            const inc = Number(values[tokens[1]] || 0);
            existing[field] = Number(existing[field] || 0) + inc;
          }
        }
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

test('365d customer session, refresh, customer push binding, user reminders, broadcast & push-history', async () => {
  const mockDb = createInMemoryDynamoMock();
  const origSend = dbModule.docClient.send;
  dbModule.docClient.send = mockDb.send;

  const authInst = firebaseAdmin.auth();
  const messagingInst = firebaseAdmin.messaging();
  const origVerifyIdToken = authInst.verifyIdToken;
  const origSendEach = messagingInst.sendEachForMulticast;
  const sentMulticasts = [];

  authInst.verifyIdToken = async (token) => {
    if (token === 'valid-admin-token') return { email: 'admin@yogi.studio' };
    throw new Error('Invalid token');
  };

  messagingInst.sendEachForMulticast = async (msg) => {
    sentMulticasts.push(msg);
    const responses = msg.tokens.map((tok, i) => {
      if (tok.includes('stale')) {
        return { success: false, error: { code: 'messaging/registration-token-not-registered', message: 'Not registered' } };
      }
      return { success: true, messageId: `msg-${i}` };
    });
    const successCount = responses.filter((r) => r.success).length;
    return {
      successCount,
      failureCount: responses.length - successCount,
      responses
    };
  };

  try {
    const phoneA = '+919876500001';
    const phoneB = '+919876500002';
    const phoneC = '+919876500003';
    const nowIso = new Date().toISOString();

    // Seed profiles & events:
    // phoneA: active event (pending selection)
    // phoneB: selection_in_progress event (pending selection)
    // phoneC: awaiting_approval event (NOT pending selection)
    mockDb.store.set(`PHONE#${phoneA}\u0000PROFILE#${phoneA}`, {
      PK: `PHONE#${phoneA}`,
      SK: `PROFILE#${phoneA}`,
      GSI1_PK: 'TYPE#USER',
      GSI1_SK: `DATE#${nowIso}`,
      name: 'Priya Sharma',
      phone: phoneA,
      status: 'active'
    });
    mockDb.store.set(`PHONE#${phoneA}\u0000EVENT#evt-a1`, {
      PK: `PHONE#${phoneA}`,
      SK: 'EVENT#evt-a1',
      GSI1_PK: 'TYPE#EVENT',
      GSI1_SK: `DATE#${nowIso}`,
      id: 'evt-a1',
      customerPhone: phoneA,
      customerName: 'Priya Sharma',
      eventName: 'Priya Haldi',
      status: 'active',
      createdAt: nowIso,
      updatedAt: nowIso
    });
    mockDb.store.set(`PHONE#${phoneB}\u0000PROFILE#${phoneB}`, {
      PK: `PHONE#${phoneB}`,
      SK: `PROFILE#${phoneB}`,
      GSI1_PK: 'TYPE#USER',
      GSI1_SK: `DATE#${nowIso}`,
      name: 'Arjun Mehta',
      phone: phoneB,
      status: 'active'
    });
    mockDb.store.set(`PHONE#${phoneB}\u0000EVENT#evt-b1`, {
      PK: `PHONE#${phoneB}`,
      SK: 'EVENT#evt-b1',
      GSI1_PK: 'TYPE#EVENT',
      GSI1_SK: `DATE#${nowIso}`,
      id: 'evt-b1',
      customerPhone: phoneB,
      customerName: 'Arjun Mehta',
      eventName: 'Arjun Reception',
      status: 'selection_in_progress',
      createdAt: nowIso,
      updatedAt: nowIso
    });
    mockDb.store.set(`PHONE#${phoneC}\u0000EVENT#evt-c1`, {
      PK: `PHONE#${phoneC}`,
      SK: 'EVENT#evt-c1',
      GSI1_PK: 'TYPE#EVENT',
      GSI1_SK: `DATE#${nowIso}`,
      id: 'evt-c1',
      customerPhone: phoneC,
      customerName: 'Completed Client',
      eventName: 'Completed Wedding',
      status: 'awaiting_approval',
      createdAt: nowIso,
      updatedAt: nowIso
    });

    // --- 1. 365-Day OTP Token & Silent Refresh ---
    const otpRes = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/customer/auth/verify-otp',
      headers: {},
      body: JSON.stringify({ phone: '+91 98765 00001' })
    });
    assert.equal(otpRes.statusCode, 200);
    const otpBody = JSON.parse(otpRes.body);
    assert.equal(otpBody.expiresInDays, 365);
    assert.equal(otpBody.user.phone, phoneA);
    const decodedOtpJwt = jwt.verify(otpBody.token, process.env.JWT_SECRET);
    assert.equal(decodedOtpJwt.phone, phoneA);
    assert.equal(decodedOtpJwt.exp - decodedOtpJwt.iat, 365 * 24 * 60 * 60);

    // Unauthenticated refresh -> 401
    const unauthRefresh = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/customer/auth/refresh',
      headers: {},
      body: null
    });
    assert.equal(unauthRefresh.statusCode, 401);

    // Valid refresh -> 200 with renewed 365d token
    const refreshRes = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/customer/auth/refresh',
      headers: { authorization: `Bearer ${otpBody.token}` },
      body: null
    });
    assert.equal(refreshRes.statusCode, 200);
    const refreshBody = JSON.parse(refreshRes.body);
    assert.equal(refreshBody.expiresInDays, 365);
    assert.equal(refreshBody.user.phone, phoneA);
    const decodedRefreshed = jwt.verify(refreshBody.token, process.env.JWT_SECRET);
    assert.equal(decodedRefreshed.exp - decodedRefreshed.iat, 365 * 24 * 60 * 60);

    // Refresh for deleted/non-existent phone -> 401
    const ghostToken = jwt.sign({ phone: '+919999999999' }, process.env.JWT_SECRET, { expiresIn: '365d' });
    const ghostRefresh = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/customer/auth/refresh',
      headers: { authorization: `Bearer ${ghostToken}` },
      body: null
    });
    assert.equal(ghostRefresh.statusCode, 401);

    // --- 2. Customer Push Register & Unregister ---
    const tokenB = jwt.sign({ phone: phoneB }, process.env.JWT_SECRET, { expiresIn: '365d' });
    const tokenC = jwt.sign({ phone: phoneC }, process.env.JWT_SECRET, { expiresIn: '365d' });

    const regUnauth = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/customer/push/register',
      headers: {},
      body: JSON.stringify({ deviceToken: 'fcm-a-valid', platform: 'ios' })
    });
    assert.equal(regUnauth.statusCode, 401);

    // Register valid + stale token for phoneA, valid for phoneB and phoneC
    const regA1 = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/customer/push/register',
      headers: { authorization: `Bearer ${otpBody.token}` },
      body: JSON.stringify({ deviceToken: 'fcm-a-valid', platform: 'ios' })
    });
    assert.equal(regA1.statusCode, 200);
    assert.deepEqual(JSON.parse(regA1.body).phone, phoneA);
    assert.equal(JSON.parse(regA1.body).registered, true);

    const aHash = crypto.createHash('sha256').update('fcm-a-valid').digest('hex');
    const phoneAPushItem = mockDb.store.get(`PHONE#${phoneA}\u0000PUSH#${aHash}`);
    assert.ok(phoneAPushItem);
    assert.equal(phoneAPushItem.deviceToken, 'fcm-a-valid');
    const nowSec = Math.floor(Date.now() / 1000);
    assert.ok(phoneAPushItem.ttl >= nowSec + 89 * 86400 && phoneAPushItem.ttl <= nowSec + 91 * 86400);

    const globalAItem = mockDb.store.get(`PUSH_DEVICES#ALL\u0000TOKEN#${aHash}`);
    assert.ok(globalAItem);
    assert.equal(globalAItem.customerPhone, phoneA);

    // Subsequent public push-devices/register should NOT wipe customerPhone
    await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/push-devices/register',
      headers: {},
      body: JSON.stringify({ deviceToken: 'fcm-a-valid', platform: 'ios' })
    });
    assert.equal(mockDb.store.get(`PUSH_DEVICES#ALL\u0000TOKEN#${aHash}`).customerPhone, phoneA);

    await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/customer/push/register',
      headers: { authorization: `Bearer ${otpBody.token}` },
      body: JSON.stringify({ deviceToken: 'fcm-a-stale', platform: 'android' })
    });
    await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/customer/push/register',
      headers: { authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ deviceToken: 'fcm-b-valid', platform: 'android' })
    });
    await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/customer/push/register',
      headers: { authorization: `Bearer ${tokenC}` },
      body: JSON.stringify({ deviceToken: 'fcm-c-valid', platform: 'ios' })
    });

    // Anonymous app-only device (no customer account)
    await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/push-devices/register',
      headers: {},
      body: JSON.stringify({ deviceToken: 'fcm-anon-valid', platform: 'ios' })
    });

    // --- 3. Per-User Selection Reminder ---
    // User with no registered devices returns 200 with clear message
    const remindNoDev = await apiHandler.handler({
      httpMethod: 'POST',
      path: `/api/v1/admin/users/${encodeURIComponent('+919876599999')}/remind`,
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({})
    });
    assert.equal(remindNoDev.statusCode, 200);
    const remindNoDevBody = JSON.parse(remindNoDev.body);
    assert.equal(remindNoDevBody.registeredDevices, 0);
    assert.match(remindNoDevBody.message, /hasn't opened/i);

    // Remind phoneA without body params -> auto-detects Priya Sharma & Priya Haldi, cleans stale token
    sentMulticasts.length = 0;
    const remindA = await apiHandler.handler({
      httpMethod: 'POST',
      path: `/api/v1/admin/users/${encodeURIComponent(phoneA)}/remind`,
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({})
    });
    assert.equal(remindA.statusCode, 200);
    const remindABody = JSON.parse(remindA.body);
    assert.equal(remindABody.registeredDevices, 2);
    assert.equal(remindABody.sentCount, 1);
    assert.equal(remindABody.failedCount, 1);
    assert.equal(remindABody.cleanedCount, 1);
    assert.equal(sentMulticasts[0].notification.title, 'Complete Your Photo Selection');
    assert.ok(sentMulticasts[0].notification.body.includes('Priya Sharma'));
    assert.ok(sentMulticasts[0].notification.body.includes('Priya Haldi'));
    assert.equal(sentMulticasts[0].data.route, '/client/photoselection/evt-a1');
    assert.equal(sentMulticasts[0].data.eventId, 'evt-a1');

    // Stale token deleted from both PHONE#A and PUSH_DEVICES#ALL
    const staleHash = crypto.createHash('sha256').update('fcm-a-stale').digest('hex');
    assert.equal(mockDb.store.has(`PHONE#${phoneA}\u0000PUSH#${staleHash}`), false);
    assert.equal(mockDb.store.has(`PUSH_DEVICES#ALL\u0000TOKEN#${staleHash}`), false);

    // --- 4. Admin Broadcast (pending_clients, specific_client, all_devices, ai_event, direct_token) ---
    // 4a. pending_clients -> reaches phoneA + phoneB only (excludes phoneC awaiting_approval and anon)
    sentMulticasts.length = 0;
    const bcPending = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/admin/notifications/broadcast',
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({
        audience: 'pending_clients',
        title: 'Finish Your Album Selection',
        body: 'Tap to review your pending wedding photos.',
        route: '/client',
        templateId: 'selection_reminder'
      })
    });
    assert.equal(bcPending.statusCode, 200);
    const bcPendingBody = JSON.parse(bcPending.body);
    assert.equal(bcPendingBody.audience, 'pending_clients');
    assert.equal(bcPendingBody.registeredDevices, 2);
    assert.equal(bcPendingBody.sentCount, 2);
    assert.deepEqual(sentMulticasts[0].tokens.slice().sort(), ['fcm-a-valid', 'fcm-b-valid']);
    assert.equal(sentMulticasts[0].data.route, '/client');
    assert.equal(sentMulticasts[0].data.templateId, 'selection_reminder');

    // 4b. specific_client -> reaches phoneB only
    sentMulticasts.length = 0;
    const bcSpecific = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/admin/notifications/broadcast',
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({
        audience: 'specific_client',
        targetId: phoneB,
        title: 'VIP Studio Update',
        body: 'Special album offer for Arjun!',
        route: '/client/photoselection/evt-b1'
      })
    });
    assert.equal(bcSpecific.statusCode, 200);
    const bcSpecificBody = JSON.parse(bcSpecific.body);
    assert.equal(bcSpecificBody.sentCount, 1);
    assert.deepEqual(sentMulticasts[0].tokens, ['fcm-b-valid']);

    // 4c. all_devices -> reaches all 4 active global tokens (A, B, C, anon)
    sentMulticasts.length = 0;
    const bcAll = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/admin/notifications/broadcast',
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({
        audience: 'all_devices',
        title: 'Wedding Season Booking Offer',
        body: 'Book your 2027 wedding shoot and save 15%!',
        route: '/#portfolio',
        templateId: 'wedding_season'
      })
    });
    assert.equal(bcAll.statusCode, 200);
    const bcAllBody = JSON.parse(bcAll.body);
    assert.equal(bcAllBody.registeredDevices, 4);
    assert.equal(bcAllBody.sentCount, 4);
    assert.ok(bcAllBody.historyItem.SK.startsWith('HIST#'));

    // 4d. ai_event & direct_token
    await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/ai-events/RECEPTION26/subscribe',
      headers: {},
      body: JSON.stringify({ deviceToken: 'fcm-ai-guest-1', platform: 'ios' })
    });
    const bcAi = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/admin/notifications/broadcast',
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({
        audience: 'ai_event',
        targetId: 'RECEPTION26',
        title: 'Reception AI Gallery Ready',
        body: 'Find your photos instantly!',
        route: '/ai-search'
      })
    });
    assert.equal(bcAi.statusCode, 200);
    assert.equal(JSON.parse(bcAi.body).sentCount, 1);

    await new Promise((r) => setTimeout(r, 5));
    const bcDirect = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/admin/notifications/broadcast',
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({
        audience: 'direct_token',
        deviceToken: 'fcm-direct-test-tok',
        title: 'Direct Test',
        body: 'Testing direct device push',
        route: '/'
      })
    });
    assert.equal(bcDirect.statusCode, 200);
    assert.equal(JSON.parse(bcDirect.body).sentCount, 1);

    // --- 5. Admin Push History & Stats ---
    const histRes = await apiHandler.handler({
      httpMethod: 'GET',
      path: '/api/v1/admin/push-history',
      headers: { authorization: 'Bearer valid-admin-token' },
      queryStringParameters: {}
    });
    assert.equal(histRes.statusCode, 200);
    const histBody = JSON.parse(histRes.body);
    assert.equal(histBody.history.length, 6); // 1 remind + 5 broadcasts
    assert.equal(histBody.history[0].audience, 'direct_token'); // newest first
    assert.equal(histBody.stats.totalRegisteredDevices, 5); // fcm-a, fcm-b, fcm-c, fcm-anon, fcm-ai-guest-1
    assert.equal(histBody.stats.pendingClientsCount, 2); // phoneA + phoneB

    // --- 6. Customer Push Unregister on Sign Out ---
    const unregRes = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/customer/push/unregister',
      headers: { authorization: `Bearer ${otpBody.token}` },
      body: JSON.stringify({ deviceToken: 'fcm-a-valid' })
    });
    assert.equal(unregRes.statusCode, 200);
    assert.equal(JSON.parse(unregRes.body).unregistered, true);
    assert.equal(mockDb.store.has(`PHONE#${phoneA}\u0000PUSH#${aHash}`), false);
    assert.equal(mockDb.store.has(`PUSH_DEVICES#ALL\u0000TOKEN#${aHash}`), true);
  } finally {
    dbModule.docClient.send = origSend;
    authInst.verifyIdToken = origVerifyIdToken;
    messagingInst.sendEachForMulticast = origSendEach;
  }
});

test('Phase 3: lead validators, capture, website enquiry, event funnel stats & admin hot-lead push', async () => {
  // --- 1. Validator unit checks ---
  assert.equal(leadsRoutes.validateLeadName('Priya Sharma').valid, true);
  assert.equal(leadsRoutes.validateLeadName('A. K').valid, true);
  assert.equal(leadsRoutes.validateLeadName('யோனேஷ்').valid, true);
  assert.equal(leadsRoutes.validateLeadName('Artest').valid, true);
  assert.equal(leadsRoutes.validateLeadName('A').valid, false);
  assert.equal(leadsRoutes.validateLeadName('A'.repeat(61)).valid, false);
  assert.equal(leadsRoutes.validateLeadName('Rahul123').valid, false);
  assert.equal(leadsRoutes.validateLeadName('A.').valid, false); // < 2 letters
  assert.equal(leadsRoutes.validateLeadName('Raaahul').valid, false); // 3+ repeated chars
  for (const dummy of ['test', 'Test User', 'Yonesh Test', 'asdf', 'qwerty', 'demo', 'guest', 'user', 'null', 'none']) {
    assert.equal(leadsRoutes.validateLeadName(dummy).valid, false, `Expected dummy name "${dummy}" to fail`);
  }

  assert.equal(leadsRoutes.validateWhatsAppPhone('+91 98401 23456').valid, true);
  assert.equal(leadsRoutes.validateWhatsAppPhone('+91 98401 23456').phone, '+919840123456');
  assert.equal(leadsRoutes.validateWhatsAppPhone('9840123456').valid, true);
  assert.equal(leadsRoutes.validateWhatsAppPhone('+1 415 555 2671').valid, true);
  assert.equal(leadsRoutes.validateWhatsAppPhone('5840123456').valid, false); // India must start 6-9
  assert.equal(leadsRoutes.validateWhatsAppPhone('+915840123456').valid, false);
  assert.equal(leadsRoutes.validateWhatsAppPhone('9999999999').valid, false); // repeated
  assert.equal(leadsRoutes.validateWhatsAppPhone('1234567890').valid, false); // sequential
  assert.equal(leadsRoutes.validateWhatsAppPhone('9876543210').valid, false); // sequential
  assert.equal(leadsRoutes.validateWhatsAppPhone('9191919191').valid, false); // <3 unique digits
  assert.equal(leadsRoutes.validateWhatsAppPhone('12345').valid, false); // too short

  const mockDb = createInMemoryDynamoMock();
  const origSend = dbModule.docClient.send;
  dbModule.docClient.send = mockDb.send;

  const authInst = firebaseAdmin.auth();
  const origVerifyIdToken = authInst.verifyIdToken;
  authInst.verifyIdToken = async (token) => {
    if (token === 'valid-admin-token') {
      return { email: 'admin@yogi.studio', uid: 'admin-uid-1' };
    }
    throw new Error('Invalid token');
  };

  const messagingInst = firebaseAdmin.messaging();
  const origSendEach = messagingInst.sendEachForMulticast;
  const fcmCalls = [];
  messagingInst.sendEachForMulticast = async (msg) => {
    fcmCalls.push(msg);
    const responses = msg.tokens.map((tok) => {
      if (tok === 'stale-admin-token') {
        return { success: false, error: { code: 'messaging/registration-token-not-registered', message: 'Expired' } };
      }
      return { success: true, messageId: `msg-${tok}` };
    });
    return {
      successCount: responses.filter((r) => r.success).length,
      failureCount: responses.filter((r) => !r.success).length,
      responses
    };
  };

  try {
    // --- 2. Register Admin Push Tokens (1 valid, 1 stale) ---
    const regAdmin1 = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/admin/push/register',
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ deviceToken: 'valid-admin-token', platform: 'android' })
    });
    assert.equal(regAdmin1.statusCode, 200);
    assert.equal(JSON.parse(regAdmin1.body).registered, true);

    await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/admin/push/register',
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ deviceToken: 'stale-admin-token', platform: 'web' })
    });

    const validAdminHash = crypto.createHash('sha256').update('valid-admin-token').digest('hex');
    const adminTokenItem = mockDb.store.get(`ADMIN_PUSH#DEVICES\u0000TOKEN#${validAdminHash}`);
    assert.ok(adminTokenItem);
    assert.ok(adminTokenItem.ttl > Math.floor(Date.now() / 1000) + 89 * 86400);

    // --- 3. Track AI Event Funnel Metrics (scan & download) ---
    const scanRes = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/ai-events/WED26/track',
      headers: {},
      body: JSON.stringify({ action: 'scan' })
    });
    assert.equal(scanRes.statusCode, 200);
    assert.equal(JSON.parse(scanRes.body).stats.scansCount, 1);

    await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/ai-events/WED26/track',
      headers: {},
      body: JSON.stringify({ action: 'download' })
    });
    const badTrack = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/ai-events/WED26/track',
      headers: {},
      body: JSON.stringify({ action: 'invalid' })
    });
    assert.equal(badTrack.statusCode, 400);

    // --- 4. Submit AI Guest Cold Lead (no shootInterest/eventDate -> no admin push) ---
    const coldLeadRes = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/leads',
      headers: {},
      body: JSON.stringify({
        name: 'Karthik Raja',
        phone: '+91 98401 23456',
        eventId: 'WED26',
        marketingOptIn: true,
        platform: 'web'
      })
    });
    assert.equal(coldLeadRes.statusCode, 200);
    const coldLeadBody = JSON.parse(coldLeadRes.body);
    assert.equal(coldLeadBody.hotLead, false);
    assert.deepEqual(coldLeadBody.lead.aiEventIds, ['WED26']);
    assert.equal(fcmCalls.length, 0);

    // --- 5. Same lead returns on another event + becomes Hot Lead ---
    await new Promise((r) => setTimeout(r, 5));
    const hotLeadRes = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/leads',
      headers: {},
      body: JSON.stringify({
        name: 'Karthik Raja',
        phone: '+91 98401 23456',
        eventId: 'REC26',
        shootInterest: 'Wedding Candid',
        eventDate: '2027-02-14',
        city: 'Chennai'
      })
    });
    assert.equal(hotLeadRes.statusCode, 200);
    const hotLeadBody = JSON.parse(hotLeadRes.body);
    assert.equal(hotLeadBody.hotLead, true);
    assert.deepEqual(hotLeadBody.lead.aiEventIds, ['WED26', 'REC26']);
    assert.ok(hotLeadBody.notificationId);
    assert.equal(fcmCalls.length, 1);
    assert.equal(hotLeadBody.push.sentCount, 1);
    assert.equal(hotLeadBody.push.cleanedCount, 1); // stale-admin-token cleaned

    // --- 6. Submit Website Enquiry ---
    await new Promise((r) => setTimeout(r, 5));
    const badEnquiry = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/enquiries',
      headers: {},
      body: JSON.stringify({ name: 'Test User', phone: '9840123457', eventType: 'Wedding', eventMonth: 'March 2027' })
    });
    assert.equal(badEnquiry.statusCode, 400);

    const enquiryRes = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/public/enquiries',
      headers: {},
      body: JSON.stringify({
        name: 'Divya Bharathi',
        phone: '9840234567',
        eventType: 'Maternity Shoot',
        eventMonth: 'April 2027',
        city: 'Madurai',
        notes: 'Outdoor sunrise session'
      })
    });
    assert.equal(enquiryRes.statusCode, 200);
    const enquiryBody = JSON.parse(enquiryRes.body);
    assert.equal(enquiryBody.lead.source, 'website_enquiry');
    assert.equal(fcmCalls.length, 2);

    // --- 7. List Leads with filters (newest-first) ---
    const listAll = await apiHandler.handler({
      httpMethod: 'GET',
      path: '/api/v1/admin/leads',
      headers: { authorization: 'Bearer valid-admin-token' },
      queryStringParameters: {}
    });
    assert.equal(listAll.statusCode, 200);
    const listAllBody = JSON.parse(listAll.body);
    assert.equal(listAllBody.leads.length, 2);
    assert.equal(listAllBody.leads[0].phone, '9840234567'); // newest first

    const listByEvent = await apiHandler.handler({
      httpMethod: 'GET',
      path: '/api/v1/admin/leads',
      headers: { authorization: 'Bearer valid-admin-token' },
      queryStringParameters: { eventId: 'WED26', hotOnly: 'true' }
    });
    assert.equal(JSON.parse(listByEvent.body).leads.length, 1);

    // --- 8. Update & Delete Lead ---
    const patchRes = await apiHandler.handler({
      httpMethod: 'PATCH',
      path: '/api/v1/admin/leads/9840234567',
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ status: 'quoted', notes: 'Sent package PDF' })
    });
    assert.equal(patchRes.statusCode, 200);
    assert.equal(JSON.parse(patchRes.body).lead.status, 'quoted');

    const badPatch = await apiHandler.handler({
      httpMethod: 'PATCH',
      path: '/api/v1/admin/leads/9840234567',
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ status: 'invalid_status' })
    });
    assert.equal(badPatch.statusCode, 400);

    const delRes = await apiHandler.handler({
      httpMethod: 'DELETE',
      path: '/api/v1/admin/leads/9840234567',
      headers: { authorization: 'Bearer valid-admin-token' }
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(JSON.parse(delRes.body).deleted, true);

    const delMissing = await apiHandler.handler({
      httpMethod: 'DELETE',
      path: '/api/v1/admin/leads/9840234567',
      headers: { authorization: 'Bearer valid-admin-token' }
    });
    assert.equal(delMissing.statusCode, 404);

    // --- 9. Get AI Event Stats & Unregister Admin Push ---
    const statsRes = await apiHandler.handler({
      httpMethod: 'GET',
      path: '/api/v1/admin/ai-events/stats',
      headers: { authorization: 'Bearer valid-admin-token' }
    });
    assert.equal(statsRes.statusCode, 200);
    const { statsByEvent } = JSON.parse(statsRes.body);
    assert.equal(statsByEvent.WED26.scansCount, 1);
    assert.equal(statsByEvent.WED26.downloadsCount, 1);
    assert.equal(statsByEvent.WED26.leadsCount, 1);
    assert.equal(statsByEvent.REC26.leadsCount, 1);

    const unregAdmin = await apiHandler.handler({
      httpMethod: 'POST',
      path: '/api/v1/admin/push/unregister',
      headers: { authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ deviceToken: 'valid-admin-token' })
    });
    assert.equal(unregAdmin.statusCode, 200);
    assert.equal(mockDb.store.has(`ADMIN_PUSH#DEVICES\u0000TOKEN#${validAdminHash}`), false);
  } finally {
    dbModule.docClient.send = origSend;
    authInst.verifyIdToken = origVerifyIdToken;
    messagingInst.sendEachForMulticast = origSendEach;
  }
});
