// src/utils/firebaseAdmin.js
const admin = require('firebase-admin');

/**
 * Parse FIREBASE_SERVICE_ACCOUNT_JSON from either a raw JSON string or base64-encoded JSON.
 */
function parseServiceAccount(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  if (!trimmed) return null;

  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }

  const jsonStr = trimmed.startsWith('{')
    ? trimmed
    : Buffer.from(trimmed, 'base64').toString('utf8');

  const parsed = JSON.parse(jsonStr);
  if (parsed && typeof parsed.private_key === 'string') {
    parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
  }
  return parsed;
}

// Ensure firebase-admin is initialized only once
if (!admin.apps.length) {
  const projectId = process.env.FIREBASE_PROJECT_ID || 'sib-ceb2d';
  const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

  if (rawServiceAccount && rawServiceAccount.trim()) {
    try {
      const serviceAccount = parseServiceAccount(rawServiceAccount);
      if (serviceAccount && serviceAccount.client_email && serviceAccount.private_key) {
        admin.initializeApp({
          credential: admin.credential.cert(serviceAccount),
          projectId: serviceAccount.project_id || projectId,
        });
      } else {
        console.warn('FIREBASE_SERVICE_ACCOUNT_JSON missing client_email/private_key; falling back to projectId only.');
        admin.initializeApp({ projectId });
      }
    } catch (err) {
      console.error('Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON; falling back to projectId only:', err.message);
      admin.initializeApp({ projectId });
    }
  } else {
    admin.initializeApp({
      // Fallback when running without service account JSON (verifyIdToken works with projectId alone;
      // FCM sendEachForMulticast requires FIREBASE_SERVICE_ACCOUNT_JSON).
      projectId,
    });
  }
}

admin.parseServiceAccount = parseServiceAccount;

module.exports = admin;
