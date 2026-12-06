#!/usr/bin/env node
// Usage: node src/scripts/create-api-client.js --business 1 --branch 1 --name "Kaftanasia website" --webhook-url https://kaftanasia.com/stock_webhook.php
// Prints the API key and webhook secret ONCE. Only the key's hash is stored.
const crypto = require('crypto');
const { generateApiKey } = require('../utils/apiKeys');

async function createApiClient(pool, { businessId, branchId, name, webhookUrl = null }) {
  const [[branch]] = await pool.query('SELECT id FROM branches WHERE id = ? AND business_id = ?', [branchId, businessId]);
  if (!branch) throw new Error('Branch does not belong to that business');
  const { key, hash } = generateApiKey();
  const webhookSecret = crypto.randomBytes(24).toString('hex');
  const [r] = await pool.query(
    'INSERT INTO api_clients (business_id, branch_id, name, key_hash, webhook_url, webhook_secret) VALUES (?, ?, ?, ?, ?, ?)',
    [businessId, branchId, name, hash, webhookUrl, webhookSecret]
  );
  return { id: r.insertId, key, webhookSecret };
}

module.exports = { createApiClient };

if (require.main === module) {
  require('dotenv').config();
  const args = {};
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i += 2) args[a[i].replace(/^--/, '')] = a[i + 1];
  const pool = require('../config/db');
  createApiClient(pool, { businessId: Number(args.business), branchId: Number(args.branch), name: args.name, webhookUrl: args['webhook-url'] || null })
    .then(r => {
      console.log(`API client #${r.id} created.\nAPI key (shown once):        ${r.key}\nWebhook secret (shown once): ${r.webhookSecret}`);
      return pool.end();
    })
    .catch(e => { console.error('Failed:', e.message); process.exit(1); });
}
