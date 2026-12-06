const crypto = require('crypto');
const { loadCatalog } = require('./catalog');

const MAX_ATTEMPTS = 5;
const BACKOFF_SECONDS = [30, 120, 600, 3600]; // after failure 1..4; the 5th failure is final

function signBody(secret, timestamp, body) {
  return crypto.createHmac('sha256', String(secret)).update(`${timestamp}.${body}`).digest('hex');
}

/**
 * Call AFTER the database change has committed. Queues one webhook per client of this business/branch that has a
 * webhook_url, carrying each product's current catalogue row. Never throws: a failure here must not break a sale.
 * `seq` is the outbox row id, so receivers can ignore anything older than what they already hold.
 */
async function queueStockChange(pool, { businessId, branchId, productIds }) {
  try {
    const ids = [...new Set((productIds || []).map(Number).filter(Boolean))];
    if (!ids.length) return;
    // branchId null = every branch of the business (a price or status change affects all of them)
    const [clients] = await pool.query(
      `SELECT id, business_id, branch_id FROM api_clients WHERE business_id = ? ${branchId == null ? '' : 'AND branch_id = ?'} AND is_active = 1 AND webhook_url IS NOT NULL AND webhook_url <> ''`,
      branchId == null ? [businessId] : [businessId, branchId]);
    if (!clients.length) return;
    const [skuRows] = await pool.query(`SELECT sku FROM products WHERE business_id = ? AND id IN (${ids.map(() => '?').join(',')})`, [businessId, ...ids]);
    const skus = skuRows.map(r => String(r.sku).trim());
    if (!skus.length) return;
    for (const c of clients) {
      const items = await loadCatalog(pool, c, { skus });
      for (const item of items) {
        const [r] = await pool.query("INSERT INTO webhook_outbox (api_client_id, sku, payload) VALUES (?, ?, '{}')", [c.id, item.sku]);
        await pool.query('UPDATE webhook_outbox SET payload = ? WHERE id = ?', [JSON.stringify({ ...item, seq: r.insertId }), r.insertId]);
      }
    }
  } catch (err) {
    console.error('queueStockChange failed:', err.message);
  }
}

/** Sends due webhooks (oldest first). Returns counts. `fetchImpl` is injectable for tests. */
async function drainWebhooks(pool, fetchImpl = fetch, limit = 50) {
  const out = { sent: 0, failed: 0, retry: 0 };
  const [rows] = await pool.query(
    `SELECT o.id, o.payload, o.attempts, c.webhook_url, c.webhook_secret
     FROM webhook_outbox o JOIN api_clients c ON c.id = o.api_client_id
     WHERE o.status = 'pending' AND o.next_try_at <= NOW() ORDER BY o.id LIMIT ?`, [limit]);
  for (const row of rows) {
    const body = typeof row.payload === 'string' ? row.payload : JSON.stringify(row.payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    let error = null;
    try {
      const res = await fetchImpl(row.webhook_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Timestamp': timestamp, 'X-Signature': signBody(row.webhook_secret, timestamp, body) },
        body,
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(8000) : undefined,
      });
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (e) {
      error = String(e.message || e).slice(0, 200);
    }
    const attempts = row.attempts + 1;
    if (!error) {
      await pool.query("UPDATE webhook_outbox SET status = 'sent', attempts = ?, last_error = NULL WHERE id = ?", [attempts, row.id]);
      out.sent++;
    } else if (attempts >= MAX_ATTEMPTS) {
      await pool.query("UPDATE webhook_outbox SET status = 'failed', attempts = ?, last_error = ? WHERE id = ?", [attempts, error, row.id]);
      out.failed++;
    } else {
      await pool.query('UPDATE webhook_outbox SET attempts = ?, last_error = ?, next_try_at = NOW() + INTERVAL ? SECOND WHERE id = ?',
        [attempts, error, BACKOFF_SECONDS[attempts - 1], row.id]);
      out.retry++;
    }
  }
  return out;
}

module.exports = { signBody, queueStockChange, drainWebhooks };
