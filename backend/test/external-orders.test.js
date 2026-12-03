const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { freshDb, seedItem } = require('./helpers/db');
const { startApp } = require('./helpers/http');
const { createApiKeyAuth } = require('../src/middleware/apiKey');
const { createExternalRouter } = require('../src/routes/external');
const { createApiClient } = require('../src/scripts/create-api-client');
const { recordOnlineOrder } = require('../src/utils/onlineOrder');

let pool, app, key, client, alerts;
const order = (ref, lines, extra = {}) => ({
  external_ref: ref, paid_at: '2026-12-03T10:00:00Z', payment_method: 'fpx',
  customer: { name: 'Aina', phone: '0123456789', email: 'aina@example.com' }, shipping_sen: 800, lines, ...extra });
const stockOf = async (sku) => (await pool.query('SELECT pbs.quantity q FROM product_branch_stock pbs JOIN products p ON p.id = pbs.product_id WHERE p.sku = ?', [sku]))[0][0].q;
const post = (body) => fetch(`${app.url}/api/external/v1/orders`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

before(async () => {
  pool = await freshDb();
  ({ key, id: client } = await createApiClient(pool, { businessId: 1, branchId: 1, name: 'Kaftanasia website' }));
  alerts = [];
  app = await startApp(a => a.use('/api/external/v1', createExternalRouter(pool, createApiKeyAuth(pool), { onOversold: (d) => alerts.push(d) })));
});
beforeEach(() => { alerts.length = 0; });
after(async () => { await app.close(); await pool.end(); });

test('records a sale and deducts stock', async () => {
  await seedItem(pool, { sku: 'A-1', qty: 3 });
  const r = await post(order('ORD-1', [{ sku: 'A-1', qty: 2, unit_price_sen: 15900 }]));
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.duplicate, false); assert.equal(j.oversold, false);
  assert.deepEqual(j.lines, [{ sku: 'A-1', qty: 2, deducted: 2, short: 0 }]);
  assert.match(j.receipt_no, /^KAFKT-\d{6}-\d{4}$/);
  assert.equal(await stockOf('A-1'), 1);
  const [[sale]] = await pool.query('SELECT channel, external_ref, total_amount, item_count, total_quantity, payment_method, cashier_id, oversold FROM sales WHERE id = ?', [j.sale_id]);
  assert.deepEqual(sale, { channel: 'online', external_ref: 'ORD-1', total_amount: 318, item_count: 1, total_quantity: 2, payment_method: 'fpx', cashier_id: null, oversold: 0 });
});

test('second call with the same external_ref returns duplicate:true and deducts nothing', async () => {
  await seedItem(pool, { sku: 'A-2', qty: 5 });
  const first = await (await post(order('ORD-2', [{ sku: 'A-2', qty: 1, unit_price_sen: 15900 }]))).json();
  const again = await (await post(order('ORD-2', [{ sku: 'A-2', qty: 1, unit_price_sen: 15900 }]))).json();
  assert.equal(again.duplicate, true);
  assert.equal(again.sale_id, first.sale_id);
  assert.equal(again.receipt_no, first.receipt_no);
  assert.equal(await stockOf('A-2'), 4);
});

test('ten concurrent calls with the same external_ref create one sale', async () => {
  await seedItem(pool, { sku: 'A-3', qty: 10 });
  const rs = await Promise.all(Array.from({ length: 10 }, () => post(order('ORD-3', [{ sku: 'A-3', qty: 1, unit_price_sen: 15900 }])).then(r => r.json())));
  assert.equal(new Set(rs.map(r => r.sale_id)).size, 1);
  assert.equal(rs.filter(r => !r.duplicate).length, 1);
  assert.equal(await stockOf('A-3'), 9);
  const [[{ n }]] = await pool.query("SELECT COUNT(*) n FROM sales WHERE external_ref = 'ORD-3'");
  assert.equal(n, 1);
});

test('two different orders for the last piece: one deducted, one oversold, stock 0 not -1', async () => {
  await seedItem(pool, { sku: 'A-4', qty: 1 });
  const [a, b] = await Promise.all([
    post(order('ORD-4A', [{ sku: 'A-4', qty: 1, unit_price_sen: 15900 }])).then(r => r.json()),
    post(order('ORD-4B', [{ sku: 'A-4', qty: 1, unit_price_sen: 15900 }])).then(r => r.json())]);
  assert.deepEqual([a.oversold, b.oversold].sort(), [false, true]);
  assert.equal(await stockOf('A-4'), 0);
  const over = a.oversold ? a : b;
  assert.deepEqual(over.lines, [{ sku: 'A-4', qty: 1, deducted: 0, short: 1 }]);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].external_ref, a.oversold ? 'ORD-4A' : 'ORD-4B');
  const [[s]] = await pool.query('SELECT oversold FROM sales WHERE id = ?', [over.sale_id]);
  assert.equal(s.oversold, 1);
});

test('unknown sku returns 422 and writes nothing', async () => {
  await seedItem(pool, { sku: 'A-5', qty: 2 });
  const r = await post(order('ORD-5', [{ sku: 'A-5', qty: 1, unit_price_sen: 15900 }, { sku: 'NOPE', qty: 1, unit_price_sen: 100 }]));
  assert.equal(r.status, 422);
  assert.equal((await r.json()).code, 'unknown_sku');
  assert.equal(await stockOf('A-5'), 2);
  const [[{ n }]] = await pool.query("SELECT COUNT(*) n FROM sales WHERE external_ref = 'ORD-5'");
  assert.equal(n, 0);
});

test('line price stored is the paid price, not price_customer; shipping is not in total', async () => {
  await seedItem(pool, { sku: 'A-6', qty: 2, price: 159 });
  const j = await (await post(order('ORD-6', [{ sku: 'A-6', qty: 1, unit_price_sen: 12900 }]))).json();
  const [[li]] = await pool.query('SELECT unit_price, line_total FROM sale_items WHERE sale_id = ?', [j.sale_id]);
  assert.deepEqual(li, { unit_price: 129, line_total: 129 });
  const [[s]] = await pool.query('SELECT total_amount FROM sales WHERE id = ?', [j.sale_id]);
  assert.equal(s.total_amount, 129);
});

test('sale_items quantity is what was ordered even when short; stock_movements records the actual', async () => {
  await seedItem(pool, { sku: 'A-7', qty: 1 });
  const j = await (await post(order('ORD-7', [{ sku: 'A-7', qty: 3, unit_price_sen: 15900 }]))).json();
  assert.deepEqual(j.lines, [{ sku: 'A-7', qty: 3, deducted: 1, short: 2 }]);
  const [[li]] = await pool.query('SELECT quantity FROM sale_items WHERE sale_id = ?', [j.sale_id]);
  assert.equal(li.quantity, 3);
  const [[mv]] = await pool.query("SELECT quantity, qty_before, qty_after, external_ref FROM stock_movements WHERE external_ref = 'ORD-7'");
  assert.deepEqual(mv, { quantity: 1, qty_before: 1, qty_after: 0, external_ref: 'ORD-7' });
});

test('invalid bodies are rejected with 400', async () => {
  for (const bad of [order('', [{ sku: 'A-1', qty: 1, unit_price_sen: 1 }]), order('X', []), order('X', [{ sku: 'A-1', qty: 0, unit_price_sen: 1 }]),
    order('X', [{ sku: 'A-1', qty: 1, unit_price_sen: -5 }]), order('X', [{ sku: 'A-1', qty: 1, unit_price_sen: 1 }], { payment_method: 'cash' })]) {
    assert.equal((await post(bad)).status, 400);
  }
});

test('the same sku on two lines is deducted once per line without going negative', async () => {
  await seedItem(pool, { sku: 'A-8', qty: 2 });
  const j = await (await post(order('ORD-8', [{ sku: 'A-8', qty: 1, unit_price_sen: 100 }, { sku: 'A-8', qty: 2, unit_price_sen: 100 }]))).json();
  assert.deepEqual(j.lines.map(l => l.deducted), [1, 1]);
  assert.equal(await stockOf('A-8'), 0);
});

test('an audit log entry names the API client', async () => {
  const [[a]] = await pool.query("SELECT action, user_id, new_values FROM audit_logs WHERE action = 'online_order_recorded' ORDER BY id DESC LIMIT 1");
  assert.equal(a.user_id, null);
  assert.equal(JSON.parse(JSON.stringify(a.new_values)).api_client, 'Kaftanasia website');
});

test('recordOnlineOrder is also callable directly', async () => {
  await seedItem(pool, { sku: 'A-9', qty: 1 });
  const r = await recordOnlineOrder(pool, { id: client, business_id: 1, branch_id: 1, name: 'Kaftanasia website' }, order('ORD-9', [{ sku: 'A-9', qty: 1, unit_price_sen: 100 }]));
  assert.equal(r.duplicate, false);
});

test('review: absurdly large quantity or price is a 400, not a 500', async () => {
  await seedItem(pool, { sku: 'R-1', qty: 1 });
  assert.equal((await post(order('R-ORD-1', [{ sku: 'R-1', qty: 1e12, unit_price_sen: 100 }]))).status, 400);
  assert.equal((await post(order('R-ORD-2', [{ sku: 'R-1', qty: 1, unit_price_sen: 1e15 }]))).status, 400);
});

test('review: null, empty or string price/qty is rejected (no free sale)', async () => {
  await seedItem(pool, { sku: 'R-2', qty: 5 });
  for (const line of [{ sku: 'R-2', qty: 1, unit_price_sen: null }, { sku: 'R-2', qty: 1, unit_price_sen: '' }, { sku: 'R-2', qty: '2', unit_price_sen: 100 }, { sku: 'R-2', qty: [2], unit_price_sen: 100 }, { sku: 'R-2', qty: 1, unit_price_sen: '100' }]) {
    assert.equal((await post(order('R-ORD-3', [line]))).status, 400, JSON.stringify(line));
  }
  assert.equal(await stockOf('R-2'), 5);
});

test('review: refs that differ only by case never give a 500', async () => {
  await seedItem(pool, { sku: 'R-3', qty: 5 });
  const rs = await Promise.all([post(order('Case-1', [{ sku: 'R-3', qty: 1, unit_price_sen: 100 }])), post(order('case-1', [{ sku: 'R-3', qty: 1, unit_price_sen: 100 }]))]);
  assert.deepEqual(rs.map(r => r.status), [200, 200]);
  assert.equal(await stockOf('R-3'), 4);
});
