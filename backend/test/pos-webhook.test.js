// End-to-end: a real POS sale through the real /api/qr/pos-transaction route queues a webhook.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { freshDb, seedItem } = require('./helpers/db');

let pool, app, token, cleanup;
before(async () => {
  process.env.JWT_SECRET = 'test-secret';
  pool = await freshDb();
  const cfg = pool.pool.config.connectionConfig;
  Object.assign(process.env, { DB_HOST: cfg.host, DB_PORT: String(cfg.port), DB_USER: cfg.user, DB_PASS: cfg.password, DB_NAME: cfg.database });
  const { startApp } = require('./helpers/http');
  const cookieParser = require('cookie-parser');
  const jwt = require('jsonwebtoken');
  const { createApiClient } = require('../src/scripts/create-api-client');
  await createApiClient(pool, { businessId: 1, branchId: 1, name: 'Site', webhookUrl: 'https://site.test/hook' });
  const [u] = await pool.query("INSERT INTO users (email, username, password_hash, full_name, role, status, is_active, business_id, branch_id) VALUES ('a@b.c', 'a', 'x', 'Cashier', 'admin', 'active', 1, 1, 1)");
  token = jwt.sign({ id: u.insertId }, 'test-secret');
  app = await startApp(a => { a.use(cookieParser()); a.use('/api/qr', require('../src/routes/qr')); });
  cleanup = async () => { await app.close(); require('../src/config/db').end(); };
});
after(async () => { await cleanup(); await pool.end(); });

test('a POS sale queues one webhook per sold SKU with the post-sale quantity', async () => {
  const a = await seedItem(pool, { sku: 'P-1', qty: 3 });
  await seedItem(pool, { sku: 'P-2', qty: 2 });
  const r = await fetch(`${app.url}/api/qr/pos-transaction`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: [{ product_id: a, quantity: 2 }, { sku: 'P-2', quantity: 1 }] }) });
  assert.equal(r.status, 200, await r.clone().text());
  await new Promise(res => setTimeout(res, 300)); // queueStockChange runs after the response
  const [rows] = await pool.query('SELECT sku, payload FROM webhook_outbox ORDER BY sku');
  assert.deepEqual(rows.map(x => [x.sku, (typeof x.payload === 'string' ? JSON.parse(x.payload) : x.payload).quantity]), [['P-1', 1], ['P-2', 1]]);
});
