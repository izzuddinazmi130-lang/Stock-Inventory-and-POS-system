const crypto = require('crypto');

// Keys look like "kfk_" + 64 hex chars. Only the SHA-256 hash is stored.
function hashKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

function generateApiKey() {
  const key = `kfk_${crypto.randomBytes(32).toString('hex')}`;
  return { key, hash: hashKey(key) };
}

module.exports = { generateApiKey, hashKey };
