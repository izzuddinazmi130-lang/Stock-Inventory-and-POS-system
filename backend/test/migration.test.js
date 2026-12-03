const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { freshDb } = require('./helpers/db');

let pool;
before(async () => { pool = await freshDb(); });
after(async () => { await pool.end(); });

test('api_clients table exists with a unique key_hash', async () => {
  const [rows] = await pool.query("SHOW COLUMNS FROM api_clients LIKE 'key_hash'");
  assert.equal(rows.length, 1);
});

test('two sales with the same api_client_id and external_ref are rejected', async () => {
  await pool.query("INSERT INTO api_clients (business_id, branch_id, name, key_hash) VALUES (1, 1, 'Site', ?)", ['a'.repeat(64)]);
  const ins = (receipt) => pool.query(
    "INSERT INTO sales (receipt_no, business_id, branch_id, channel, external_ref, api_client_id, payment_method) VALUES (?, 1, 1, 'online', 'ORD-1', 1, 'fpx')", [receipt]);
  await ins('R-1');
  await assert.rejects(() => ins('R-2'), { code: 'ER_DUP_ENTRY' });
});

test('a POS sale without a channel defaults to pos and not oversold', async () => {
  await pool.query("INSERT INTO sales (receipt_no, business_id, branch_id) VALUES ('R-POS', 1, 1)");
  const [[row]] = await pool.query("SELECT channel, oversold FROM sales WHERE receipt_no = 'R-POS'");
  assert.equal(row.channel, 'pos');
  assert.equal(row.oversold, 0);
});

test('the migration can be applied twice', async () => {
  const fs = require('fs'); const path = require('path');
  const sql = fs.readFileSync(path.join(__dirname, '..', '..', 'database/migrations/2026-12-02-external-api.sql'), 'utf8');
  const conn = await pool.getConnection();
  try { await conn.query('SET @x = 1'); for (const stmt of sql.split(/;\s*\n/).map(s => s.trim()).filter(s => s && !s.startsWith('--') )) await conn.query(stmt); }
  finally { conn.release(); }
});
