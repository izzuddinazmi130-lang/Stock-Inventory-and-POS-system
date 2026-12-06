const express = require('express');
const { recordOnlineOrder, OnlineOrderError } = require('../utils/onlineOrder');
const { emitToBusiness } = require('../utils/realtime');
const { loadCatalog, clean } = require('../utils/catalog');
const { queueStockChange } = require('../utils/webhookPush');
const { isMailConfigured, sendMail } = require('../utils/mailer');

// Default reactions to an order: tell open screens, and email the owner when a paid order could not be fully covered.
const defaultHooks = {
  onSale(data, req) { emitToBusiness(req, req.apiClient.business_id, 'inventory_updated', { branch_id: req.apiClient.branch_id, source: 'online', receipt_no: data.receipt_no }); },
  async onOversold(data) {
    const to = process.env.OVERSOLD_ALERT_EMAIL;
    const text = `Online order ${data.external_ref} (receipt ${data.receipt_no}) was paid but stock could not cover: ${data.lines.filter(l => l.short > 0).map(l => `${l.sku} short by ${l.short}`).join(', ')}. Please refund the customer or source the item.`;
    console.error('OVERSOLD ONLINE ORDER:', text);
    if (to && isMailConfigured()) await sendMail({ to, subject: `Oversold online order ${data.external_ref}`, text });
  },
};

function createExternalRouter(pool, authenticate, hooks = {}) {
  const h = { ...defaultHooks, ...hooks };
  const router = express.Router();
  router.use(authenticate);

  router.get('/catalog', async (req, res) => {
    try {
      const since = req.query.since ? String(req.query.since) : null;
      const items = await loadCatalog(pool, req.apiClient, { since });
      res.json({ items, generated_at: new Date().toISOString() });
    } catch (err) {
      console.error('external catalog error:', err.message);
      res.status(500).json({ success: false, message: 'Server error' });
    }
  });

  router.post('/availability', async (req, res) => {
    try {
      const wanted = Array.isArray(req.body?.lines) ? req.body.lines : null;
      if (!wanted) return res.status(400).json({ success: false, code: 'BAD_REQUEST', message: 'lines required' });
      const skus = wanted.map(l => clean(l.sku)).filter(Boolean);
      const items = skus.length ? await loadCatalog(pool, req.apiClient, { skus }) : [];
      const bySku = new Map(items.map(i => [i.sku.toLowerCase(), i]));
      const lines = wanted.map(l => {
        const sku = clean(l.sku); const requested = Math.max(0, parseInt(l.qty, 10) || 0);
        const item = sku ? bySku.get(sku.toLowerCase()) : null;
        if (!item) return { sku, requested, available: 0, ok: false, reason: 'unknown_sku' };
        const sellable = item.status === 'available';
        return { sku: item.sku, requested, available: sellable ? item.quantity : 0, ok: sellable && requested > 0 && item.quantity >= requested };
      });
      res.json({ lines, all_ok: lines.length > 0 && lines.every(l => l.ok) });
    } catch (err) {
      console.error('external availability error:', err.message);
      res.status(500).json({ success: false, message: 'Server error' });
    }
  });

  router.post('/orders', async (req, res) => {
    try {
      const result = await recordOnlineOrder(pool, req.apiClient, req.body);
      if (!result.duplicate) {
        const external_ref = String(req.body.external_ref).trim();
        Promise.resolve().then(() => h.onSale?.({ ...result, external_ref }, req)).catch(e => console.error('onSale hook:', e.message));
        if (result.oversold) Promise.resolve().then(() => h.onOversold?.({ ...result, external_ref }, req)).catch(e => console.error('onOversold hook:', e.message));
      }
      if (!result.duplicate) queueStockChange(pool, { businessId: req.apiClient.business_id, branchId: req.apiClient.branch_id, productIds: result.changed_product_ids });
      const { changed_product_ids, ...out } = result;
      res.json(out);
    } catch (err) {
      if (err instanceof OnlineOrderError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
      console.error('external order error:', err);
      res.status(500).json({ success: false, message: 'Server error' });
    }
  });

  return router;
}

module.exports = { createExternalRouter, loadCatalog };
