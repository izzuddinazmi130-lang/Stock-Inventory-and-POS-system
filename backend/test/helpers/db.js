// Throwaway MariaDB schema per test file. Needs TEST_DB_HOST / TEST_DB_USER / TEST_DB_PASSWORD.
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const ROOT = path.join(__dirname, '..', '..', '..');
const cfg = () => ({
  host: process.env.TEST_DB_HOST || '127.0.0.1',
  user: process.env.TEST_DB_USER || 'test',
  password: process.env.TEST_DB_PASSWORD || 'test',
});

async function freshDb() {
  const name = `kf_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = await mysql.createConnection({ ...cfg(), multipleStatements: true });
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
  await admin.query(`USE \`${name}\`; ${fs.readFileSync(path.join(ROOT, 'database/hq_inventory_system.sql'), 'utf8')}`);
  await admin.query(`USE \`${name}\`; ${fs.readFileSync(path.join(ROOT, 'database/migrations/2026-12-02-external-api.sql'), 'utf8')}`);
  await admin.end();
  const pool = mysql.createPool({ ...cfg(), database: name, connectionLimit: 20, decimalNumbers: true });
  await pool.query("INSERT INTO businesses (id, name) VALUES (1, 'Kaftanasia')");
  await pool.query("INSERT INTO branches (id, business_id, name, branch_code) VALUES (1, 1, 'Kaftanasia KT', 'KAF-KT')");
  const origEnd = pool.end.bind(pool);
  pool.end = async () => {
    await origEnd();
    const a = await mysql.createConnection(cfg());
    await a.query(`DROP DATABASE IF EXISTS \`${name}\``);
    await a.end();
  };
  return pool;
}

// One product (design/colour/size attributes) with stock in branch 1. Returns the product id.
async function seedItem(pool, { sku, design = 'Dhia', colour = 'Black', size = 'XL', qty = 1, price = 159, status = 'available', businessId = 1, branchId = 1 }) {
  const [r] = await pool.query(
    "INSERT INTO products (business_id, sku, name, category, price_customer, price_dealer, price_staff, cost_price, status) VALUES (?, ?, ?, 'Kaftan', ?, ?, ?, ?, ?)",
    [businessId, sku, `Kaftan ${design} ${colour}`, price, price, price, price, status]
  );
  await pool.query('INSERT INTO product_variant_values (product_id, attribute_key, value) VALUES (?, "design", ?), (?, "color", ?), (?, "size", ?)',
    [r.insertId, design, r.insertId, colour, r.insertId, size]);
  await pool.query('INSERT INTO product_branch_stock (product_id, branch_id, quantity) VALUES (?, ?, ?)', [r.insertId, branchId, qty]);
  return r.insertId;
}

module.exports = { freshDb, seedItem };
