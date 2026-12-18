import { actorId, badRequest, conflict, notFound, parseCsv, round2, type Actor } from '@transfinity/shared';
import { audit, type TenantDb } from '@transfinity/database';

/** Inventory items, suppliers and the stock ledger. `on_hand` is never written here: only ledger rows are inserted. */

export const LOW_STOCK_SQL = `i.status = 'active' AND ((i.reorder_level > 0 AND i.on_hand <= i.reorder_level) OR i.on_hand < 0)`;

const ITEM_COLUMNS = `i.id, i.sku, i.name, i.category, i.unit, i.on_hand, i.reorder_level, i.reorder_qty, i.unit_cost, i.location, i.status,
  i.preferred_supplier_id, s.name AS preferred_supplier, i.last_movement_at, i.created_at, i.updated_at,
  round(i.on_hand * i.unit_cost, 2) AS stock_value, (${LOW_STOCK_SQL}) AS is_low`;

export interface ItemInput {
  sku: string;
  name: string;
  category?: string;
  unit?: string;
  reorderLevel?: number;
  reorderQty?: number;
  unitCost?: number;
  location?: string | null;
  preferredSupplierId?: string | null;
  openingStock?: number;
}

export interface MovementInput {
  itemId?: string;
  sku?: string;
  direction: 'in' | 'out' | 'adjust';
  /** Signed change: positive adds stock, negative removes it. */
  qtyDelta: number;
  reason: string;
  sourceType?: string;
  sourceId?: string;
  unitCost?: number;
  /** ISO date or timestamp of when the movement really happened (not in the future). */
  occurredAt?: string;
  /** Allow the balance to go below zero (used when the sale already happened elsewhere). */
  allowNegative?: boolean;
}

export async function findItem(db: TenantDb, ref: { itemId?: string; sku?: string }): Promise<any | null> {
  if (ref.itemId) return db.maybeOne(`SELECT ${ITEM_COLUMNS} FROM ops_items i LEFT JOIN ops_suppliers s ON s.id = i.preferred_supplier_id WHERE i.id = $1`, [ref.itemId]);
  if (ref.sku) return db.maybeOne(`SELECT ${ITEM_COLUMNS} FROM ops_items i LEFT JOIN ops_suppliers s ON s.id = i.preferred_supplier_id WHERE lower(i.sku) = lower($1)`, [ref.sku.trim()]);
  return null;
}

/**
 * THE way stock changes: append one ledger row; database triggers stamp the resulting balance
 * and update the item. Idempotent per item on (sourceType, sourceId).
 */
export async function applyMovement(db: TenantDb, actor: Actor, input: MovementInput): Promise<{ movement: any; item: any; duplicate: boolean }> {
  const item = await findItem(db, input);
  if (!item) throw notFound('Inventory item');
  if (!Number.isFinite(input.qtyDelta) || input.qtyDelta === 0) throw badRequest('The quantity must not be zero');
  if (input.direction === 'in' && input.qtyDelta < 0) throw badRequest('Stock in needs a positive quantity');
  if (input.direction === 'out' && input.qtyDelta > 0) throw badRequest('Stock out needs a negative change');
  if (Boolean(input.sourceType) !== Boolean(input.sourceId)) throw badRequest('sourceType and sourceId must be given together');

  if (input.sourceType) {
    const existing = await db.maybeOne('SELECT * FROM ops_stock_movements WHERE item_id = $1 AND source_type = $2 AND source_id = $3', [item.id, input.sourceType, input.sourceId]);
    if (existing) return { movement: existing, item, duplicate: true };
  }
  if (!input.allowNegative && item.on_hand + input.qtyDelta < 0) {
    throw badRequest(`Only ${item.on_hand} ${item.unit} of ${item.sku} on hand — cannot remove ${Math.abs(input.qtyDelta)}`);
  }
  let occurredAt: Date | null = null;
  if (input.occurredAt) {
    occurredAt = new Date(input.occurredAt.length === 10 ? `${input.occurredAt}T12:00:00Z` : input.occurredAt);
    if (Number.isNaN(occurredAt.getTime())) throw badRequest('The movement date is not valid');
    if (occurredAt.getTime() > Date.now() + 86_400_000) throw badRequest('A stock movement cannot be dated in the future');
    if (occurredAt.getTime() > Date.now()) occurredAt = new Date();
  }
  const movement = await db.maybeOne(
    `INSERT INTO ops_stock_movements (company_id, item_id, direction, qty_delta, reason, source_type, source_id, unit_cost, occurred_at, actor_type, actor_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::timestamptz, now()), $10, $11)
     ON CONFLICT (company_id, item_id, source_type, source_id) WHERE source_type IS NOT NULL DO NOTHING
     RETURNING *`,
    [db.companyId, item.id, input.direction, input.qtyDelta, input.reason.slice(0, 500), input.sourceType ?? null, input.sourceId ?? null, input.unitCost ?? null, occurredAt, actor.kind, actorId(actor)],
  );
  if (!movement) {
    const existing = await db.one('SELECT * FROM ops_stock_movements WHERE item_id = $1 AND source_type = $2 AND source_id = $3', [item.id, input.sourceType, input.sourceId]);
    return { movement: existing, item: await findItem(db, { itemId: item.id }), duplicate: true };
  }
  await audit(db, actor, {
    action: `operations.stock.${input.direction}`,
    entityType: 'ops_item',
    entityId: item.id,
    summary: `${item.sku}: ${input.qtyDelta > 0 ? '+' : ''}${input.qtyDelta} ${item.unit} (${input.reason.slice(0, 120)}) → balance ${movement.balance_after}`,
    data: { movementId: movement.id, sourceType: input.sourceType ?? null, sourceId: input.sourceId ?? null },
  });
  return { movement, item: await findItem(db, { itemId: item.id }), duplicate: false };
}

async function assertSupplier(db: TenantDb, id: string | null | undefined): Promise<void> {
  if (!id) return;
  if (!(await db.maybeOne('SELECT 1 FROM ops_suppliers WHERE id = $1', [id]))) throw badRequest('The preferred supplier does not exist');
}

export async function createItem(db: TenantDb, actor: Actor, input: ItemInput): Promise<any> {
  const sku = input.sku.trim();
  if (await db.maybeOne('SELECT 1 FROM ops_items WHERE lower(sku) = lower($1)', [sku])) throw conflict(`An item with SKU ${sku} already exists`);
  await assertSupplier(db, input.preferredSupplierId);
  const row = await db.insert('ops_items', {
    sku,
    name: input.name.trim(),
    category: input.category?.trim() || 'General',
    unit: input.unit?.trim() || 'pcs',
    reorder_level: input.reorderLevel ?? 0,
    reorder_qty: input.reorderQty ?? 0,
    unit_cost: input.unitCost ?? 0,
    location: input.location ?? null,
    preferred_supplier_id: input.preferredSupplierId ?? null,
    created_by: actor.kind === 'user' ? actor.userId : null,
  });
  await audit(db, actor, { action: 'operations.item.created', entityType: 'ops_item', entityId: row.id, summary: `Inventory item ${sku} — ${row.name} created` });
  if (input.openingStock && input.openingStock > 0) {
    await applyMovement(db, actor, { itemId: row.id, direction: 'in', qtyDelta: input.openingStock, reason: 'Opening stock', sourceType: 'opening_stock', sourceId: row.id, unitCost: input.unitCost });
  }
  return findItem(db, { itemId: row.id });
}

export async function updateItem(db: TenantDb, actor: Actor, id: string, patch: Partial<ItemInput> & { status?: 'active' | 'archived' }): Promise<any> {
  await assertSupplier(db, patch.preferredSupplierId);
  const row = await db.update('ops_items', id, {
    name: patch.name?.trim(),
    category: patch.category?.trim(),
    unit: patch.unit?.trim(),
    reorder_level: patch.reorderLevel,
    reorder_qty: patch.reorderQty,
    unit_cost: patch.unitCost,
    location: patch.location,
    preferred_supplier_id: patch.preferredSupplierId,
    status: patch.status,
  });
  if (!row) throw notFound('Inventory item');
  await audit(db, actor, { action: 'operations.item.updated', entityType: 'ops_item', entityId: id, summary: `Inventory item ${row.sku} updated`, data: { fields: Object.keys(patch) } });
  return findItem(db, { itemId: id });
}

export async function listItems(db: TenantDb, filter: { q?: string; low?: boolean; category?: string; status?: string } = {}): Promise<any[]> {
  return db.query(
    `SELECT ${ITEM_COLUMNS} FROM ops_items i LEFT JOIN ops_suppliers s ON s.id = i.preferred_supplier_id
     WHERE ($1::text IS NULL OR i.sku ILIKE '%' || $1 || '%' OR i.name ILIKE '%' || $1 || '%')
       AND ($2::text IS NULL OR lower(i.category) = lower($2))
       AND i.status = COALESCE($3::text, 'active')
       AND ($4::boolean IS NOT TRUE OR (${LOW_STOCK_SQL}))
     ORDER BY i.name LIMIT 1000`,
    [filter.q?.trim() || null, filter.category?.trim() || null, filter.status ?? null, filter.low ?? false],
  );
}

export async function getItemDetail(db: TenantDb, id: string): Promise<any> {
  const item = await findItem(db, { itemId: id });
  if (!item) throw notFound('Inventory item');
  const movements = await listMovements(db, { itemId: id, limit: 50 });
  return { ...item, movements };
}

export async function listMovements(db: TenantDb, filter: { itemId?: string; limit?: number } = {}): Promise<any[]> {
  return db.query(
    `SELECT m.id, i.sku, i.name AS item_name, m.direction, m.qty, m.qty_delta, m.balance_after, m.reason, m.source_type, m.source_id, m.unit_cost,
            m.occurred_at, m.actor_type, COALESCE(u.name, m.actor_id) AS actor_name, m.created_at
     FROM ops_stock_movements m JOIN ops_items i ON i.id = m.item_id
     LEFT JOIN users u ON m.actor_type = 'user' AND u.id::text = m.actor_id
     WHERE ($1::uuid IS NULL OR m.item_id = $1)
     ORDER BY m.created_at DESC, m.id LIMIT $2`,
    [filter.itemId ?? null, Math.min(filter.limit ?? 200, 1000)],
  );
}

export async function lowStock(db: TenantDb, limit = 50): Promise<{ items: any[]; totalItems: number; withoutReorderLevel: number }> {
  const items = await db.query(
    `SELECT i.id, i.sku, i.name, i.unit, i.on_hand, i.reorder_level, i.reorder_qty, i.unit_cost, i.preferred_supplier_id, s.name AS preferred_supplier,
            COALESCE((SELECT sum(l.qty_ordered - l.qty_received) FROM ops_purchase_order_lines l JOIN ops_purchase_orders p ON p.id = l.purchase_order_id
                      WHERE l.item_id = i.id AND p.status IN ('ordered', 'partially_received')), 0) AS on_order
     FROM ops_items i LEFT JOIN ops_suppliers s ON s.id = i.preferred_supplier_id
     WHERE ${LOW_STOCK_SQL} ORDER BY (i.on_hand - i.reorder_level), i.name LIMIT $1`,
    [limit],
  );
  const c = await db.one<any>("SELECT count(*)::int AS total, count(*) FILTER (WHERE reorder_level = 0)::int AS no_level FROM ops_items WHERE status = 'active'");
  return { items, totalItems: c.total, withoutReorderLevel: c.no_level };
}

export async function stockValuation(db: TenantDb): Promise<{ total: number; items: number; units: number; uncosted: number; byCategory: { category: string; value: number; items: number }[]; top: any[] }> {
  const t = await db.one<any>(
    `SELECT COALESCE(sum(on_hand * unit_cost) FILTER (WHERE on_hand > 0), 0) AS total, count(*)::int AS items,
            COALESCE(sum(on_hand) FILTER (WHERE on_hand > 0), 0) AS units,
            count(*) FILTER (WHERE on_hand > 0 AND unit_cost = 0)::int AS uncosted
     FROM ops_items WHERE status = 'active'`,
  );
  const byCategory = await db.query<any>(
    `SELECT category, round(COALESCE(sum(on_hand * unit_cost) FILTER (WHERE on_hand > 0), 0), 2) AS value, count(*)::int AS items
     FROM ops_items WHERE status = 'active' GROUP BY category ORDER BY value DESC, category`,
  );
  const top = await db.query(
    `SELECT sku, name, on_hand, unit, unit_cost, round(on_hand * unit_cost, 2) AS stock_value FROM ops_items
     WHERE status = 'active' AND on_hand > 0 ORDER BY on_hand * unit_cost DESC LIMIT 10`,
  );
  return { total: round2(t.total), items: t.items, units: t.units, uncosted: t.uncosted, byCategory, top };
}

const num = (v: string | undefined): number | undefined => {
  if (v === undefined || v.trim() === '') return undefined;
  const n = Number(v.replace(/[,₹\s]/g, ''));
  return Number.isFinite(n) ? n : NaN;
};

/**
 * CSV import. Columns: sku, name, category, unit, reorder_level, reorder_qty, unit_cost, location, supplier, opening_stock
 * (also accepted: quantity / on_hand). `stockMode`:
 *   opening – quantity becomes opening stock for NEW items only (existing items keep their balance);
 *   count   – quantity is a stock count: every listed item is adjusted to exactly that number.
 */
export async function importItemsCsv(db: TenantDb, actor: Actor, text: string, stockMode: 'opening' | 'count' = 'opening') {
  const rows = parseCsv(text);
  if (rows.length === 0) throw badRequest('The CSV file has no data rows. Expected a header row with at least: sku, name');
  if (rows.length > 5000) throw badRequest('At most 5000 rows per import');
  if (!('sku' in rows[0])) throw badRequest('The CSV needs a "sku" column');
  const suppliers = new Map((await db.query<any>('SELECT id, lower(name) AS name FROM ops_suppliers')).map((s) => [s.name, s.id]));
  const result = { rows: rows.length, created: 0, updated: 0, stockMovements: 0, errors: [] as { row: number; message: string }[] };
  const batch = `${Date.now()}`;
  for (let idx = 0; idx < rows.length; idx++) {
    const r = rows[idx];
    const line = idx + 2;
    const sku = r.sku?.trim();
    if (!sku) {
      result.errors.push({ row: line, message: 'Missing sku' });
      continue;
    }
    const numbers = { reorderLevel: num(r.reorder_level), reorderQty: num(r.reorder_qty), unitCost: num(r.unit_cost ?? r.cost), qty: num(r.opening_stock ?? r.quantity ?? r.on_hand) };
    const bad = Object.entries(numbers).find(([, v]) => v !== undefined && (Number.isNaN(v) || v < 0));
    if (bad) {
      result.errors.push({ row: line, message: `${sku}: "${bad[0]}" is not a valid non-negative number` });
      continue;
    }
    const supplierId = r.supplier ? suppliers.get(r.supplier.trim().toLowerCase()) : undefined;
    if (r.supplier && !supplierId) result.errors.push({ row: line, message: `${sku}: supplier "${r.supplier}" is not in Suppliers — imported without a preferred supplier` });
    const existing = await findItem(db, { sku });
    if (!existing) {
      if (!r.name?.trim()) {
        result.errors.push({ row: line, message: `${sku}: a new item needs a name` });
        continue;
      }
      const item = await createItem(db, actor, { sku, name: r.name, category: r.category, unit: r.unit, reorderLevel: numbers.reorderLevel, reorderQty: numbers.reorderQty, unitCost: numbers.unitCost, location: r.location || null, preferredSupplierId: supplierId ?? null });
      result.created++;
      if (numbers.qty && numbers.qty > 0) {
        await applyMovement(db, actor, { itemId: item.id, direction: 'in', qtyDelta: numbers.qty, reason: stockMode === 'count' ? 'Stock count (CSV import)' : 'Opening stock (CSV import)', sourceType: 'opening_stock', sourceId: item.id, unitCost: numbers.unitCost });
        result.stockMovements++;
      }
      continue;
    }
    await updateItem(db, actor, existing.id, {
      name: r.name?.trim() || undefined,
      category: r.category?.trim() || undefined,
      unit: r.unit?.trim() || undefined,
      reorderLevel: numbers.reorderLevel,
      reorderQty: numbers.reorderQty,
      unitCost: numbers.unitCost,
      location: r.location?.trim() || undefined,
      preferredSupplierId: supplierId,
    });
    result.updated++;
    if (stockMode === 'count' && numbers.qty !== undefined && numbers.qty !== existing.on_hand) {
      await applyMovement(db, actor, { itemId: existing.id, direction: 'adjust', qtyDelta: numbers.qty - existing.on_hand, reason: 'Stock count (CSV import)', sourceType: 'csv_stock_count', sourceId: `${batch}:${line}`, allowNegative: true });
      result.stockMovements++;
    }
  }
  await audit(db, actor, { action: 'operations.items.imported', entityType: 'ops_item', summary: `CSV import: ${result.created} created, ${result.updated} updated, ${result.stockMovements} stock movement(s), ${result.errors.length} problem row(s)` });
  return result;
}

// ------------------------------------------------------------------ suppliers

export interface SupplierInput {
  name: string;
  contactName?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  leadTimeDays?: number | null;
  rating?: number | null;
  ratingNotes?: string;
  status?: 'active' | 'inactive';
}

const supplierValues = (i: Partial<SupplierInput>) => ({
  name: i.name?.trim(),
  contact_name: i.contactName,
  email: i.email === '' ? null : i.email,
  phone: i.phone,
  address: i.address,
  lead_time_days: i.leadTimeDays,
  rating: i.rating,
  rating_notes: i.ratingNotes,
  status: i.status,
});

export async function listSuppliers(db: TenantDb, filter: { status?: string } = {}): Promise<any[]> {
  return db.query(
    `SELECT s.*, (SELECT count(*)::int FROM ops_purchase_orders p WHERE p.supplier_id = s.id AND p.status IN ('ordered', 'partially_received')) AS open_orders,
            (SELECT count(*)::int FROM ops_items i WHERE i.preferred_supplier_id = s.id AND i.status = 'active') AS preferred_for
     FROM ops_suppliers s WHERE ($1::text IS NULL OR s.status = $1) ORDER BY s.name`,
    [filter.status ?? null],
  );
}

export async function createSupplier(db: TenantDb, actor: Actor, input: SupplierInput): Promise<any> {
  if (await db.maybeOne('SELECT 1 FROM ops_suppliers WHERE lower(name) = lower($1)', [input.name.trim()])) throw conflict(`A supplier named ${input.name.trim()} already exists`);
  const row = await db.insert('ops_suppliers', { ...supplierValues(input), created_by: actor.kind === 'user' ? actor.userId : null });
  await audit(db, actor, { action: 'operations.supplier.created', entityType: 'ops_supplier', entityId: row.id, summary: `Supplier ${row.name} added` });
  return row;
}

export async function updateSupplier(db: TenantDb, actor: Actor, id: string, patch: Partial<SupplierInput>): Promise<any> {
  const row = await db.update('ops_suppliers', id, supplierValues(patch));
  if (!row) throw notFound('Supplier');
  await audit(db, actor, { action: 'operations.supplier.updated', entityType: 'ops_supplier', entityId: id, summary: `Supplier ${row.name} updated`, data: { fields: Object.keys(patch) } });
  return row;
}

export async function getSupplierDetail(db: TenantDb, id: string): Promise<any> {
  const row = await db.maybeOne('SELECT * FROM ops_suppliers WHERE id = $1', [id]);
  if (!row) throw notFound('Supplier');
  const items = await db.query("SELECT sku, name, on_hand, reorder_level, unit_cost FROM ops_items WHERE preferred_supplier_id = $1 AND status = 'active' ORDER BY name", [id]);
  const orders = await db.query('SELECT po_number, status, total, expected_date, ordered_at FROM ops_purchase_orders WHERE supplier_id = $1 ORDER BY ordered_at DESC LIMIT 25', [id]);
  return { ...row, preferred_items: items, purchase_orders: orders };
}
