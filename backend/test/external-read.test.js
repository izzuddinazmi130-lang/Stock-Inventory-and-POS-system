const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { freshDb, seedItem } = require('./helpers/db');
const { startApp } = require('./helpers/http');
const { createApiKeyAuth } = require('../src/middleware/apiKey');
const { createExternalRouter } = require('../src/routes/external');
const { createApiClient } = require('../src/scripts/create-api-client');

let pool, app, key;
before(async () => {
  pool = await freshDb();
  ({ key } = await createApiClient(pool, { businessId: 1, branchId: 1, name: 'Site' }));
  await seedItem(pool, { sku: 'KF-DHIA-BLACK-XL', design: 'Dhia', colour: 'Black', size: 'XL', qty: 1, price: 159 });
  await seedItem(pool, { sku: 'KF-MUTIARA-NAVY-XL', design: 'Mutiara', colour: 'Navy ', size: 'XL', qty: 3, price: 159 });
  await seedItem(pool, { sku: 'KF-OLD-RED-XL', design: 'Old', colour: 'Red', size: 'XL', qty: 5, status: 'discontinued' });
  await pool.query("INSERT INTO businesses (id, name) VALUES (2, 'Other')");
  await pool.query("INSERT INTO branches (id, business_id, name, branch_code) VALUES (2, 2, 'Other HQ', 'OTH')");
  await seedItem(pool, { sku: 'OTHER-SKU-1', businessId: 2, branchId: 2, qty: 9 });
  app = await startApp(a => a.use('/api/external/v1', createExternalRouter(pool, createApiKeyAuth(pool))));
});
after(async () => { await app.close(); await pool.end(); });

const call = (path, body) => fetch(`${app.url}/api/external/v1${path}`, {
  method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

test('catalog lists only the client business items with price in sen', async () => {
  const { items } = await (await call('/catalog')).json();
  const skus = items.map(i => i.sku);
  assert.ok(skus.includes('KF-DHIA-BLACK-XL') && skus.includes('KF-MUTIARA-NAVY-XL'));
  assert.ok(!skus.includes('OTHER-SKU-1'));
  const dhia = items.find(i => i.sku === 'KF-DHIA-BLACK-XL');
  assert.deepEqual([dhia.design, dhia.colour, dhia.size, dhia.price_sen, dhia.quantity, dhia.status], ['Dhia', 'Black', 'XL', 15900, 1, 'available']);
});

test('colour values are trimmed', async () => {
  const { items } = await (await call('/catalog')).json();
  assert.equal(items.find(i => i.sku === 'KF-MUTIARA-NAVY-XL').colour, 'Navy');
});

test('discontinued items are listed with status discontinued', async () => {
  const { items } = await (await call('/catalog')).json();
  assert.equal(items.find(i => i.sku === 'KF-OLD-RED-XL').status, 'discontinued');
});

test('catalog ?since returns only items changed after it', async () => {
  const all = (await (await call('/catalog')).json()).items;
  const newest = all.map(i => i.updated_at).sort().pop();
  assert.equal((await (await call(`/catalog?since=${newest}`)).json()).items.length, 0);
  await new Promise(r => setTimeout(r, 1100));
  await pool.query("UPDATE product_branch_stock SET quantity = 7 WHERE product_id = (SELECT id FROM products WHERE sku = 'KF-DHIA-BLACK-XL')");
  const changed = (await (await call(`/catalog?since=${newest}`)).json()).items;
  assert.deepEqual(changed.map(i => [i.sku, i.quantity]), [['KF-DHIA-BLACK-XL', 7]]);
});

test('availability: enough, not enough, unknown, and another business sku', async () => {
  await pool.query("UPDATE product_branch_stock SET quantity = 1 WHERE product_id = (SELECT id FROM products WHERE sku = 'KF-DHIA-BLACK-XL')");
  const r = await (await call('/availability', { lines: [
    { sku: 'KF-DHIA-BLACK-XL', qty: 1 }, { sku: 'KF-MUTIARA-NAVY-XL', qty: 2 }, { sku: 'KF-DHIA-BLACK-XL', qty: 2 },
    { sku: 'NOPE', qty: 1 }, { sku: 'OTHER-SKU-1', qty: 1 }, { sku: 'KF-OLD-RED-XL', qty: 1 } ] })).json();
  assert.deepEqual(r.lines.map(l => [l.ok, l.available, l.reason]),
    [[true, 1, undefined], [true, 3, undefined], [false, 1, undefined], [false, 0, 'unknown_sku'], [false, 0, 'unknown_sku'], [false, 0, undefined]]);
  assert.equal(r.all_ok, false);
});

test('requests without a key are rejected', async () => {
  assert.equal((await fetch(`${app.url}/api/external/v1/catalog`)).status, 401);
});
