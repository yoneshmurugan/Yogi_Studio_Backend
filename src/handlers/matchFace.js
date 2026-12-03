'use strict';

const zlib = require('zlib');

const THRESHOLD = 0.68; // Cosine similarity threshold. Balanced for true positives (0.65 was too strict for some angles)

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Credentials': true,
  'Content-Type': 'application/json',
};

function respond(statusCode, payload) {
  return {
    statusCode,
    headers: CORS_HEADERS,
    body: JSON.stringify(payload),
  };
}

/**
 * Calculate Cosine Similarity between two 1024-d vectors.
 * Returns a value between -1.0 and 1.0 (higher is more similar).
 */
function cosineSimilarity(arr1, arr2, normA) {
  if (!Array.isArray(arr1) || !Array.isArray(arr2)) return 0;
  if (arr1.length !== arr2.length || arr1.length === 0) return 0;
  let dotProduct = 0;
  let normB = 0;
  for (let i = 0; i < arr1.length; i++) {
    dotProduct += arr1[i] * arr2[i];
    normB += arr2[i] * arr2[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Fetch JSON or gzip-compressed JSON safely (handles both pre-decompressed and raw gzip buffers).
 */
async function fetchJsonOrGzip(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch (${response.status}): ${response.statusText}`);
  }
  const arrayBuf = await response.arrayBuffer();
  const buf = Buffer.from(arrayBuf);
  const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  const text = isGzip ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
  return JSON.parse(text);
}

function isBatchUnread(batch, since) {
  if (!since) return true;
  if (!batch || !batch.createdAt) return true;
  const sinceMs = Date.parse(since);
  const batchMs = Date.parse(batch.createdAt);
  if (Number.isFinite(sinceMs) && Number.isFinite(batchMs)) {
    return batchMs > sinceMs;
  }
  return String(batch.createdAt) > String(since);
}

function matchPhotosAgainstVector(photos, selfieVector, selfieNorm, seenUrls) {
  const matched = [];
  if (!Array.isArray(photos)) return matched;

  for (const photo of photos) {
    if (!photo || !photo.photoUrl || seenUrls.has(photo.photoUrl)) continue;
    const faceEmbeddings = photo.faceEmbeddings;
    if (!Array.isArray(faceEmbeddings)) continue;

    let isMatch = false;
    for (const face of faceEmbeddings) {
      const similarity = cosineSimilarity(selfieVector, face, selfieNorm);
      if (similarity > THRESHOLD) {
        isMatch = true;
        break;
      }
    }

    if (isMatch) {
      seenUrls.add(photo.photoUrl);
      matched.push(photo.photoUrl);
    }
  }

  return matched;
}

async function fetchBatchesWithConcurrency(batches, concurrency = 6) {
  const results = [];
  for (let i = 0; i < batches.length; i += concurrency) {
    const chunk = batches.slice(i, i + concurrency);
    const downloaded = await Promise.all(chunk.map((batch) => fetchJsonOrGzip(batch.url)));
    results.push(...downloaded);
  }
  return results;
}

module.exports.handler = async (event) => {
  try {
    const rawBody = event?.isBase64Encoded
      ? Buffer.from(event.body || '', 'base64').toString('utf8')
      : (event?.body || '{}');
    const body = typeof rawBody === 'string' ? JSON.parse(rawBody || '{}') : (rawBody || {});
    const { eventId, selfieVector, indexUrl, manifestUrl, since } = body;

    if (
      !eventId ||
      !selfieVector ||
      !Array.isArray(selfieVector) ||
      selfieVector.length === 0 ||
      (!indexUrl && !manifestUrl)
    ) {
      return respond(400, {
        error: 'Missing eventId, indexUrl/manifestUrl, or invalid selfieVector',
      });
    }

    let selfieNorm = 0;
    for (let i = 0; i < selfieVector.length; i++) {
      selfieNorm += selfieVector[i] * selfieVector[i];
    }

    const seenUrls = new Set();

    // Incremental manifest mode
    if (manifestUrl) {
      let manifest;
      try {
        manifest = await fetchJsonOrGzip(manifestUrl);
      } catch (err) {
        console.error('Error fetching face manifest:', err);
        return respond(404, {
          error: 'Could not find face manifest for this event. Ensure Admin has processed the photos.',
        });
      }

      const batches = Array.isArray(manifest?.batches) ? manifest.batches : [];
      const unreadBatches = batches.filter((batch) => batch && batch.url && isBatchUnread(batch, since));
      const checkedThrough = manifest?.updatedAt || null;

      if (unreadBatches.length === 0) {
        return respond(200, {
          message: 'No new batches to scan',
          matchesFound: 0,
          photos: [],
          newPhotos: [],
          checkedThrough,
          skippedBatches: true,
        });
      }

      let batchPayloads;
      try {
        batchPayloads = await fetchBatchesWithConcurrency(unreadBatches);
      } catch (err) {
        console.error('Error fetching batch file(s):', err);
        return respond(502, {
          error: 'Failed to download one or more face index batches.',
          details: err.message,
        });
      }

      const matchedPhotos = [];
      let scannedPhotoCount = 0;
      for (const batchData of batchPayloads) {
        const photos = Array.isArray(batchData?.photos) ? batchData.photos : [];
        scannedPhotoCount += photos.length;
        const batchMatches = matchPhotosAgainstVector(photos, selfieVector, selfieNorm, seenUrls);
        matchedPhotos.push(...batchMatches);
      }

      const totalIndexedPhotos =
        typeof manifest?.totalPhotos === 'number' ? manifest.totalPhotos : scannedPhotoCount;

      return respond(200, {
        message: 'Search complete',
        matchesFound: matchedPhotos.length,
        photos: matchedPhotos,
        newPhotos: matchedPhotos,
        totalIndexedPhotos,
        checkedThrough,
      });
    }

    // Legacy single-file face_index.json mode
    let indexData;
    try {
      indexData = await fetchJsonOrGzip(indexUrl);
    } catch (err) {
      console.error('Error fetching face index:', err);
      return respond(404, {
        error: 'Could not find face index for this event. Ensure Admin has processed the photos.',
      });
    }

    const photos = Array.isArray(indexData?.photos) ? indexData.photos : [];
    const matchedPhotos = matchPhotosAgainstVector(photos, selfieVector, selfieNorm, seenUrls);

    return respond(200, {
      message: 'Search complete',
      matchesFound: matchedPhotos.length,
      photos: matchedPhotos,
      newPhotos: matchedPhotos,
      totalIndexedPhotos: photos.length,
    });
  } catch (error) {
    console.error('matchFace Error:', error);
    return respond(500, { error: 'Internal Server Error', details: error.message });
  }
};
