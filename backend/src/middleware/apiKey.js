const { hashKey } = require('../utils/apiKeys');

const WINDOW_MS = 60 * 1000;

/**
 * Builds the API-key middleware for a given DB pool.
 * Accepts "Authorization: Bearer <key>" or "X-API-Key: <key>". On success sets
 * req.apiClient = { id, business_id, branch_id, name } — every external query must be scoped by it.
 */
function createApiKeyAuth(pool, { limitPerMinute = 120, now = () => Date.now() } = {}) {
  const hits = new Map(); // api client id -> { start, count }

  return async function authenticateApiKey(req, res, next) {
    try {
      let key = req.headers['x-api-key'];
      const auth = req.headers.authorization;
      if (!key && auth && auth.startsWith('Bearer ')) key = auth.slice(7).trim();
      if (!key) return res.status(401).json({ success: false, code: 'API_KEY_REQUIRED', message: 'API key required' });

      const [[client]] = await pool.query(
        'SELECT id, business_id, branch_id, name, is_active, webhook_url, webhook_secret FROM api_clients WHERE key_hash = ?',
        [hashKey(key)]
      );
      if (!client || Number(client.is_active) !== 1) {
        return res.status(401).json({ success: false, code: 'API_KEY_INVALID', message: 'Invalid or inactive API key' });
      }

      const t = now();
      const w = hits.get(client.id);
      if (!w || t - w.start >= WINDOW_MS) hits.set(client.id, { start: t, count: 1 });
      else if (++w.count > limitPerMinute) {
        res.set('Retry-After', String(Math.ceil((w.start + WINDOW_MS - t) / 1000)));
        return res.status(429).json({ success: false, code: 'RATE_LIMITED', message: 'Too many requests' });
      }

      pool.query('UPDATE api_clients SET last_used_at = NOW() WHERE id = ?', [client.id]).catch(() => {});
      req.apiClient = { id: client.id, business_id: client.business_id, branch_id: client.branch_id, name: client.name };
      next();
    } catch (err) {
      console.error('API key auth error:', err.message);
      res.status(500).json({ success: false, message: 'Server error' });
    }
  };
}

// Default instance on the app's real pool (created lazily so tests and scripts don't need the app's DB env).
let defaultAuth;
function authenticateApiKey(req, res, next) {
  if (!defaultAuth) defaultAuth = createApiKeyAuth(require('../config/db'));
  return defaultAuth(req, res, next);
}

module.exports = { createApiKeyAuth, authenticateApiKey };
