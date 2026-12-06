const clean = (v) => (v == null ? null : String(v).trim());
const FMT = "DATE_FORMAT(GREATEST(p.updated_at, COALESCE(pbs.updated_at, p.updated_at)), '%Y-%m-%dT%H:%i:%s')";

// One row per item for the client's business + branch. Values are trimmed (the real data has 'Navy ', 'Teal Green ').
async function loadCatalog(pool, apiClient, { since = null, skus = null } = {}) {
  const params = [apiClient.branch_id, apiClient.business_id];
  let where = 'p.business_id = ?';
  if (since) { where += ` AND ${FMT} > ?`; params.push(since); }
  if (skus && skus.length) { where += ` AND p.sku IN (${skus.map(() => '?').join(',')})`; params.push(...skus); }
  const [rows] = await pool.query(
    `SELECT p.sku, p.price_customer, p.status, COALESCE(pbs.quantity, 0) AS quantity, ${FMT} AS updated_at,
            vd.value AS design, vc.value AS colour, vs.value AS size
     FROM products p
     LEFT JOIN product_branch_stock pbs ON pbs.product_id = p.id AND pbs.branch_id = ?
     LEFT JOIN product_variant_values vd ON vd.product_id = p.id AND vd.attribute_key = 'design'
     LEFT JOIN product_variant_values vc ON vc.product_id = p.id AND vc.attribute_key = 'color'
     LEFT JOIN product_variant_values vs ON vs.product_id = p.id AND vs.attribute_key = 'size'
     WHERE ${where}
     ORDER BY p.sku`,
    // branch id placeholder comes first in the SQL text
    params
  );
  return rows.map(r => ({
    sku: clean(r.sku), design: clean(r.design), colour: clean(r.colour), size: clean(r.size),
    price_sen: Math.round(Number(r.price_customer) * 100), quantity: Math.max(0, Number(r.quantity) || 0),
    status: r.status, updated_at: r.updated_at,
  }));
}

module.exports = { loadCatalog, clean };
