const { toSen, fromSen, nextReceiptNo, variantTextFor } = require('./sales');

class OnlineOrderError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const PAYMENT_METHODS = ['fpx', 'card'];
const MAX_QTY = 1000;
const MAX_PRICE_SEN = 100000000; // RM1,000,000 per unit
const MAX_LINES = 100;

function validate(order) {
  const bad = (m) => new OnlineOrderError(400, 'bad_request', m);
  if (!order || typeof order !== 'object') throw bad('Body required');
  const ref = typeof order.external_ref === 'string' ? order.external_ref.trim() : '';
  if (!ref || ref.length > 100) throw bad('external_ref required (max 100 chars)');
  if (!PAYMENT_METHODS.includes(order.payment_method)) throw bad('payment_method must be fpx or card');
  if (!Array.isArray(order.lines) || order.lines.length === 0 || order.lines.length > MAX_LINES) throw bad(`lines required (1 to ${MAX_LINES})`);
  const lines = order.lines.map((l) => {
    const sku = typeof l?.sku === 'string' ? l.sku.trim() : '';
    const qty = l?.qty; const price = l?.unit_price_sen;
    if (!sku) throw bad('line sku required');
    if (typeof qty !== 'number' || !Number.isSafeInteger(qty) || qty < 1 || qty > MAX_QTY) throw bad(`line qty must be a whole number from 1 to ${MAX_QTY}`);
    if (typeof price !== 'number' || !Number.isSafeInteger(price) || price < 0 || price > MAX_PRICE_SEN) throw bad('line unit_price_sen must be a whole number of sen from 0 to 100000000');
    return { sku, qty, price_sen: price };
  });
  return { ref, lines, payment_method: order.payment_method, customer: order.customer || {}, shipping_sen: Number(order.shipping_sen) || 0 };
}

async function loadExisting(conn, apiClientId, ref) {
  const [[sale]] = await conn.query('SELECT id, receipt_no, oversold FROM sales WHERE api_client_id = ? AND external_ref = ?', [apiClientId, ref]);
  if (!sale) return null;
  const [items] = await conn.query(
    `SELECT si.sku, si.quantity, COALESCE(sm.quantity, 0) AS deducted
     FROM sale_items si LEFT JOIN stock_movements sm ON sm.id = si.movement_id WHERE si.sale_id = ? ORDER BY si.id`, [sale.id]);
  return {
    sale_id: sale.id, receipt_no: sale.receipt_no, duplicate: true, oversold: !!sale.oversold,
    lines: items.map(i => ({ sku: i.sku, qty: i.quantity, deducted: i.deducted, short: i.quantity - i.deducted })),
  };
}

/**
 * Records one PAID website order as a sale and deducts branch stock. Idempotent on (api client, external_ref):
 * repeats return the original result and change nothing. A line the stock can't cover is recorded anyway
 * (the customer has paid), stock stops at 0, and the sale is flagged oversold.
 */
async function recordOnlineOrder(pool, apiClient, rawOrder) {
  const order = validate(rawOrder);
  const conn = await pool.getConnection();
  const lockName = `onlineorder:${apiClient.id}:${order.ref.toLowerCase()}`.slice(0, 64);
  let locked = false;
  try {
    const [[lk]] = await conn.query('SELECT GET_LOCK(?, 5) AS ok', [lockName]);
    if (lk.ok !== 1) throw new OnlineOrderError(503, 'busy', 'Order is being processed, retry shortly');
    locked = true;

    const existing = await loadExisting(conn, apiClient.id, order.ref);
    if (existing) return existing;

    await conn.beginTransaction();
    try {
      const [products] = await conn.query(
        `SELECT id, sku, name, cost_price FROM products WHERE business_id = ? AND sku IN (${order.lines.map(() => '?').join(',')})`,
        [apiClient.business_id, ...order.lines.map(l => l.sku)]);
      const bySku = new Map(products.map(p => [p.sku.trim().toLowerCase(), p]));
      for (const l of order.lines) {
        if (!bySku.has(l.sku.toLowerCase())) throw new OnlineOrderError(422, 'unknown_sku', `Unknown SKU: ${l.sku}`);
      }

      // Lock stock rows in product-id order so concurrent orders can't deadlock.
      const ids = [...new Set(order.lines.map(l => bySku.get(l.sku.toLowerCase()).id))].sort((a, b) => a - b);
      const stock = new Map();
      for (const id of ids) {
        const [[row]] = await conn.query('SELECT quantity FROM product_branch_stock WHERE product_id = ? AND branch_id = ? FOR UPDATE', [id, apiClient.branch_id]);
        stock.set(id, row ? Math.max(0, Number(row.quantity) || 0) : 0);
      }

      const [[branch]] = await conn.query('SELECT branch_code FROM branches WHERE id = ?', [apiClient.branch_id]);
      const receiptNo = await nextReceiptNo(conn, apiClient.branch_id, branch.branch_code);

      let totalSen = 0; let totalQty = 0; let oversold = false;
      const plan = order.lines.map((l) => {
        const p = bySku.get(l.sku.toLowerCase());
        const have = stock.get(p.id);
        const deducted = Math.min(l.qty, have);
        stock.set(p.id, have - deducted);
        if (deducted < l.qty) oversold = true;
        totalSen += l.price_sen * l.qty; totalQty += l.qty;
        return { l, p, before: have, deducted };
      });

      const note = `Online ${order.ref} · ${String(order.customer.name || '').trim()} ${String(order.customer.phone || '').trim()} · shipping RM${fromSen(order.shipping_sen).toFixed(2)}`.slice(0, 255);
      const [sale] = await conn.query(
        `INSERT INTO sales (receipt_no, business_id, branch_id, price_tier, payment_method, total_amount, item_count, total_quantity,
                            note, cashier_id, channel, external_ref, api_client_id, oversold, created_at)
         VALUES (?, ?, ?, 'customer', ?, ?, ?, ?, ?, NULL, 'online', ?, ?, ?, NOW())`,
        [receiptNo, apiClient.business_id, apiClient.branch_id, order.payment_method, fromSen(totalSen), plan.length, totalQty, note, order.ref, apiClient.id, oversold ? 1 : 0]);

      const lines = [];
      for (const { l, p, before, deducted } of plan) {
        let movementId = null;
        if (deducted > 0) {
          const after = before - deducted;
          const [mv] = await conn.query(
            `INSERT INTO stock_movements (branch_id, item_id, movement_type, quantity, qty_before, qty_after, unit_price, selling_price,
                                          payment_method, note, performed_by, external_ref, created_at)
             VALUES (?, ?, 'out', ?, ?, ?, ?, ?, ?, ?, NULL, ?, NOW())`,
            [apiClient.branch_id, p.id, deducted, before, after, p.cost_price || 0, fromSen(l.price_sen), order.payment_method, `[Online] ${order.ref}`, order.ref]);
          movementId = mv.insertId;
          await conn.query('UPDATE product_branch_stock SET quantity = ? WHERE product_id = ? AND branch_id = ?', [after, p.id, apiClient.branch_id]);
        }
        await conn.query(
          `INSERT INTO sale_items (sale_id, product_id, movement_id, sku, name, variant_text, quantity, unit_price, line_total, cost_price)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [sale.insertId, p.id, movementId, p.sku.trim(), p.name, await variantTextFor(conn, p.id), l.qty, fromSen(l.price_sen), fromSen(l.price_sen * l.qty), p.cost_price]);
        lines.push({ sku: p.sku.trim(), qty: l.qty, deducted, short: l.qty - deducted });
      }

      await conn.query(
        `INSERT INTO audit_logs (user_id, user_role, action, entity_type, entity_id, new_values, created_at)
         VALUES (NULL, NULL, 'online_order_recorded', 'sale', ?, ?, NOW())`,
        [sale.insertId, JSON.stringify({ external_ref: order.ref, api_client: apiClient.name, receipt_no: receiptNo, oversold, total: fromSen(totalSen) })]);

      await conn.commit();
      return { sale_id: sale.insertId, receipt_no: receiptNo, duplicate: false, oversold, lines, changed_product_ids: ids };
    } catch (err) {
      await conn.rollback();
      // Another request recorded the same ref first (e.g. refs differing only by case): return its result.
      if (err.code === 'ER_DUP_ENTRY' && /uq_sales_external/.test(err.message)) {
        const dup = await loadExisting(conn, apiClient.id, order.ref);
        if (dup) return dup;
      }
      throw err;
    }
  } finally {
    if (locked) await conn.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
    conn.release();
  }
}

module.exports = { recordOnlineOrder, OnlineOrderError };
