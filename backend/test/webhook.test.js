const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { freshDb, seedItem } = require('./helpers/db');
const { signBody, queueStockChange, drainWebhooks } = require('../src/utils/webhookPush');
const { createApiClient } = require('../src/scripts/create-api-client');

let pool, clientId, secret, pid;
before(async () => {
  pool = await freshDb();
  ({ id: clientId, webhookSecret: secret } = await createApiClient(pool, { businessId: 1, branchId: 1, name: 'Site', webhookUrl: 'https://site.test/stock_webhook.php' }));
  // a second client without a webhook URL must be ignored
  await createApiClient(pool, { businessId: 1, branchId: 1, name: 'No hook' });
  pid = await seedItem(pool, { sku: 'W-1', design: 'Dhia', colour: 'Black', size: 'XL', qty: 4, price: 159 });
});
beforeEach(async () => { await pool.query('DELETE FROM webhook_outbox'); });
after(async () => { await pool.end(); });

test('signBody matches a fixed HMAC-SHA256 vector', () => {
  assert.equal(signBody('secret', '1700000000', '{"a":1}'), '49f24e537407743fa4a0242bb63b94b9a47ee99cbbe071ccd8a22550ae411686');
});

test('queueStockChange queues one row per client with a webhook url, with post-change quantity and seq = row id', async () => {
  await pool.query('UPDATE product_branch_stock SET quantity = 2 WHERE product_id = ?', [pid]);
  await queueStockChange(pool, { businessId: 1, branchId: 1, productIds: [pid] });
  const [rows] = await pool.query('SELECT id, api_client_id, sku, status, payload FROM webhook_outbox');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].api_client_id, clientId);
  const p = typeof rows[0].payload === 'string' ? JSON.parse(rows[0].payload) : rows[0].payload;
  assert.deepEqual([p.sku, p.design, p.colour, p.size, p.price_sen, p.quantity, p.status, p.seq], ['W-1', 'Dhia', 'Black', 'XL', 15900, 2, 'available', rows[0].id]);
});

test('queueStockChange never throws, even for unknown products', async () => {
  await queueStockChange(pool, { businessId: 1, branchId: 1, productIds: [999999] });
  await queueStockChange(pool, { businessId: 99, branchId: 99, productIds: [pid] });
  const [[{ n }]] = await pool.query('SELECT COUNT(*) n FROM webhook_outbox');
  assert.equal(n, 0);
});

test('drainWebhooks posts a signed request and marks the row sent on 200', async () => {
  await queueStockChange(pool, { businessId: 1, branchId: 1, productIds: [pid] });
  const calls = [];
  const fakeFetch = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; };
  const r = await drainWebhooks(pool, fakeFetch);
  assert.deepEqual(r, { sent: 1, failed: 0, retry: 0 });
  assert.equal(calls[0].url, 'https://site.test/stock_webhook.php');
  const ts = calls[0].init.headers['X-Timestamp'];
  assert.equal(calls[0].init.headers['X-Signature'], signBody(secret, ts, calls[0].init.body));
  assert.equal(JSON.parse(calls[0].init.body).sku, 'W-1');
  const [[row]] = await pool.query('SELECT status, attempts FROM webhook_outbox');
  assert.deepEqual([row.status, row.attempts], ['sent', 1]);
});

test('a 500 schedules a retry in the future and keeps the row pending', async () => {
  await queueStockChange(pool, { businessId: 1, branchId: 1, productIds: [pid] });
  const r = await drainWebhooks(pool, async () => ({ ok: false, status: 500 }));
  assert.deepEqual(r, { sent: 0, failed: 0, retry: 1 });
  const [[row]] = await pool.query("SELECT status, attempts, next_try_at > NOW() AS future, last_error FROM webhook_outbox");
  assert.deepEqual([row.status, row.attempts, row.future], ['pending', 1, 1]);
  assert.match(row.last_error, /500/);
  // not due yet, so a second drain does nothing
  assert.deepEqual(await drainWebhooks(pool, async () => { throw new Error('should not be called'); }), { sent: 0, failed: 0, retry: 0 });
});

test('after the 5th failed attempt the row is failed and never retried', async () => {
  await queueStockChange(pool, { businessId: 1, branchId: 1, productIds: [pid] });
  let last;
  for (let i = 0; i < 5; i++) {
    await pool.query('UPDATE webhook_outbox SET next_try_at = NOW() - INTERVAL 1 SECOND');
    last = await drainWebhooks(pool, async () => { throw new Error('network down'); });
  }
  assert.deepEqual(last, { sent: 0, failed: 1, retry: 0 });
  const [[row]] = await pool.query('SELECT status, attempts FROM webhook_outbox');
  assert.deepEqual([row.status, row.attempts], ['failed', 5]);
});

test('queueStockChange with branchId null reaches clients of every branch of the business (price/status edits)', async () => {
  await pool.query("INSERT INTO branches (id, business_id, name, branch_code) VALUES (2, 1, 'Pop-up', 'KAF-PU')");
  await createApiClient(pool, { businessId: 1, branchId: 2, name: 'Pop-up site', webhookUrl: 'https://popup.test/hook' });
  await queueStockChange(pool, { businessId: 1, branchId: null, productIds: [pid] });
  const [[{ n }]] = await pool.query('SELECT COUNT(DISTINCT api_client_id) n FROM webhook_outbox');
  assert.equal(n, 2);
});
