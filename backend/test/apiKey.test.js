const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { freshDb } = require('./helpers/db');
const { startApp } = require('./helpers/http');
const { generateApiKey, hashKey } = require('../src/utils/apiKeys');
const { createApiKeyAuth } = require('../src/middleware/apiKey');
const { createApiClient } = require('../src/scripts/create-api-client');

let pool, app, client, clock = 1000;
before(async () => {
  pool = await freshDb();
  client = await createApiClient(pool, { businessId: 1, branchId: 1, name: 'Site' });
  app = await startApp(a => {
    a.get('/ping', createApiKeyAuth(pool, { limitPerMinute: 3, now: () => clock }), (req, res) => res.json(req.apiClient));
  });
});
after(async () => { await app.close(); await pool.end(); });

const get = (headers) => fetch(`${app.url}/ping`, { headers });

test('generateApiKey returns a kfk_ key whose hash is its sha-256', () => {
  const { key, hash } = generateApiKey();
  assert.match(key, /^kfk_[0-9a-f]{64}$/);
  assert.equal(hash, hashKey(key));
});

test('a valid Bearer key passes and sets req.apiClient scoped to its business and branch', async () => {
  clock += 120000;
  const r = await get({ Authorization: `Bearer ${client.key}` });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { id: client.id, business_id: 1, branch_id: 1, name: 'Site' });
});

test('X-API-Key header also works', async () => {
  clock += 120000;
  assert.equal((await get({ 'X-API-Key': client.key })).status, 200);
});

test('missing key is 401', async () => { clock += 120000; assert.equal((await get({})).status, 401); });
test('wrong key is 401', async () => { clock += 120000; assert.equal((await get({ Authorization: 'Bearer kfk_nope' })).status, 401); });

test('an inactive client is 401', async () => {
  clock += 120000;
  await pool.query('UPDATE api_clients SET is_active = 0 WHERE id = ?', [client.id]);
  assert.equal((await get({ Authorization: `Bearer ${client.key}` })).status, 401);
  await pool.query('UPDATE api_clients SET is_active = 1 WHERE id = ?', [client.id]);
});

test('the request after the per-minute limit is 429 and the window then resets', async () => {
  clock += 120000;
  const h = { Authorization: `Bearer ${client.key}` };
  for (let i = 0; i < 3; i++) assert.equal((await get(h)).status, 200);
  const r = await get(h);
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get('retry-after')) > 0);
  clock += 61000;
  assert.equal((await get(h)).status, 200);
});

test('the raw key is never stored', async () => {
  const [rows] = await pool.query('SELECT key_hash, webhook_secret FROM api_clients');
  assert.ok(rows.every(r => r.key_hash !== client.key && r.key_hash.length === 64));
});

test('createApiClient refuses a branch from another business', async () => {
  await pool.query("INSERT INTO businesses (id, name) VALUES (2, 'Other')");
  await assert.rejects(() => createApiClient(pool, { businessId: 2, branchId: 1, name: 'x' }), /does not belong/);
});
