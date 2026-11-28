// src/utils/helpers.js

/**
 * Strips all spaces, dashes, and non-digit characters from a phone number,
 * keeping only the leading '+' sign if present.
 * Example: "+91 98765 43210" -> "+919876543210"
 */
exports.sanitizePhone = (phone) => {
  if (!phone) return "";
  return phone.replace(/[^\d+]/g, '');
};

const zlib = require('zlib');

exports.compressFolders = (foldersArray) => {
  if (!foldersArray || !Array.isArray(foldersArray)) return foldersArray;
  const jsonStr = JSON.stringify(foldersArray);
  if (jsonStr.length < 50000) {
    return foldersArray;
  }
  // Store as raw binary Buffer with max compression (level 9)
  // This avoids base64 33% inflation and stays well below DynamoDB 400KB limit
  return zlib.gzipSync(jsonStr, { level: 9 });
};

exports.decompressFolders = (foldersData) => {
  if (Buffer.isBuffer(foldersData) || foldersData instanceof Uint8Array) {
    try {
      const decompressed = zlib.unzipSync(foldersData).toString('utf-8');
      return JSON.parse(decompressed);
    } catch(err) {
      console.error("Error decompressing binary folders:", err);
      return [];
    }
  }
  if (typeof foldersData === 'string' && foldersData.startsWith('GZIP:')) {
    try {
      const base64Data = foldersData.substring(5);
      const decompressed = zlib.unzipSync(Buffer.from(base64Data, 'base64')).toString('utf-8');
      return JSON.parse(decompressed);
    } catch(err) {
      console.error("Error decompressing base64 folders:", err);
      return [];
    }
  }
  return foldersData || [];
};
