import { addDays, badRequest, conflict, notFound, parseCsv, round2, sha256Hex, type Actor } from '@transfinity/shared';
import { audit, type TenantDb } from '@transfinity/database';
import { requestDepartment, type CompanyContext } from '@transfinity/ai-core';

/**
 * SALES service layer: price list, recorded sales, deals, targets and quotations.
 * Everything here is internal bookkeeping. The consequential writes (price change, discount
 * above the threshold, sending a quotation, changing the discount policy, assigning a deal to
 * someone else) live in the action handlers in agent.ts and are additionally refused by
 * database triggers unless a Founder approval is executing.
 */

export const DEAL_STAGES = ['lead_in', 'qualified', 'proposal', 'negotiation', 'won', 'lost'] as const;
export type DealStage = (typeof DEAL_STAGES)[number];
export const OPEN_STAGES: DealStage[] = ['lead_in', 'qualified', 'proposal', 'negotiation'];
export const STAGE_LABEL: Record<DealStage, string> = { lead_in: 'Lead-in', qualified: 'Qualified', proposal: 'Proposal', negotiation: 'Negotiation', won: 'Won', lost: 'Lost' };
export const CHANNELS = ['store', 'online', 'phone', 'whatsapp', 'other'] as const;
export const DEFAULT_DISCOUNT_THRESHOLD = 10;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Accepts YYYY-MM-DD, DD/MM/YYYY and DD-MM-YYYY (the usual formats in exported sheets). */
export function parseDate(value: string): string | null {
  const v = value.trim();
  let iso: string | null = null;
  if (ISO_DATE.test(v)) iso = v;
  else {
    const m = v.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})$/);
    if (m) iso = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  if (!iso) return null;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso ? null : iso;
}

export function normaliseChannel(value: string | undefined): string {
  const c = (value ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30);
  return c || 'other';
}

async function nextNumber(db: TenantDb, kind: 'order' | 'quote', prefix: string): Promise<string> {
  const r = await db.one<{ value: number }>(
    `INSERT INTO sales_counters (company_id, kind, value) VALUES ($1, $2, 1)
     ON CONFLICT (company_id, kind) DO UPDATE SET value = sales_counters.value + 1 RETURNING value`,
    [db.companyId, kind],
  );
  return `${prefix}-${String(r.value).padStart(5, '0')}`;
}

// ------------------------------------------------------------ settings ------------------------------------------------------------

export async function getSettings(db: TenantDb): Promise<{ discountThresholdPct: number }> {
  const row = await db.maybeOne<{ discount_threshold_pct: number }>('SELECT discount_threshold_pct FROM sales_settings WHERE company_id = $1', [db.companyId]);
  return { discountThresholdPct: row?.discount_threshold_pct ?? DEFAULT_DISCOUNT_THRESHOLD };
}

// ------------------------------------------------------------ products ------------------------------------------------------------

export interface ProductInput {
  name: string;
  sku?: string | null;
  category?: string | null;
  unit?: string;
  unitPrice: number;
  taxRate?: number;
}

export function listProducts(db: TenantDb, filter: { q?: string; active?: boolean } = {}) {
  return db.query(
    `SELECT id, sku, name, category, unit, unit_price, tax_rate, active, created_at, updated_at
     FROM sales_products
     WHERE ($1::text IS NULL OR name ILIKE '%' || $1 || '%' OR sku ILIKE '%' || $1 || '%' OR category ILIKE '%' || $1 || '%')
       AND ($2::boolean IS NULL OR active = $2)
     ORDER BY active DESC, name LIMIT 1000`,
    [filter.q?.trim() || null, filter.active ?? null],
  );
}

export async function getProduct(db: TenantDb, id: string) {
  const row = await db.maybeOne<any>('SELECT * FROM sales_products WHERE id = $1', [id]);
  if (!row) throw notFound('Product');
  const history = await db.query('SELECT id, old_price, new_price, old_tax_rate, new_tax_rate, reason, approval_id, created_at FROM sales_price_changes WHERE product_id = $1 ORDER BY created_at DESC LIMIT 50', [id]);
  return { ...row, price_history: history };
}

/** Adds a product to the price list with its current price (data entry of the existing price list). */
export async function createProduct(db: TenantDb, actor: Actor, input: ProductInput) {
  const name = input.name.trim();
  const dup = await db.maybeOne('SELECT 1 FROM sales_products WHERE lower(name) = lower($1) OR ($2::text IS NOT NULL AND lower(sku) = lower($2))', [name, input.sku?.trim() || null]);
  if (dup) throw conflict(`A product named "${name}" (or with this SKU) already exists`);
  const row = await db.insert<any>('sales_products', {
    name,
    sku: input.sku?.trim() || null,
    category: input.category?.trim() || null,
    unit: input.unit?.trim() || 'unit',
    unit_price: round2(input.unitPrice),
    tax_rate: input.taxRate ?? 0,
    created_by: actor.kind === 'user' ? actor.userId : null,
  });
  await audit(db, actor, { action: 'sales.product.create', entityType: 'sales_product', entityId: row.id, summary: `Product added: ${row.name} at ${row.unit_price}` });
  return row;
}

/** Non-price fields only. Price and tax rate go through the `sales.change_price` action. */
export async function updateProduct(db: TenantDb, actor: Actor, id: string, patch: { name?: string; sku?: string | null; category?: string | null; unit?: string; active?: boolean }) {
  const row = await db.update<any>('sales_products', id, {
    name: patch.name?.trim(),
    sku: patch.sku === undefined ? undefined : patch.sku?.trim() || null,
    category: patch.category === undefined ? undefined : patch.category?.trim() || null,
    unit: patch.unit?.trim(),
    active: patch.active,
  });
  if (!row) throw notFound('Product');
  await audit(db, actor, { action: 'sales.product.update', entityType: 'sales_product', entityId: id, summary: `Product updated: ${row.name}` });
  return row;
}

export async function importProductsCsv(db: TenantDb, actor: Actor, text: string) {
  const rows = parseCsv(text);
  if (rows.length === 0) throw badRequest('The CSV has no data rows. Expected columns: name, price, sku, category, unit, tax_rate');
  if (rows.length > 2000) throw badRequest('Import at most 2000 products per file');
  let imported = 0;
  let skipped = 0;
  const errors: { row: number; message: string }[] = [];
  for (const [i, r] of rows.entries()) {
    const name = (r.name ?? r.product ?? r.item ?? '').trim();
    const price = Number((r.price ?? r.unit_price ?? '').replace(/[,₹\s]/g, ''));
    if (!name || !Number.isFinite(price) || price < 0 || (r.price ?? r.unit_price ?? '') === '') {
      errors.push({ row: i + 2, message: 'name and a non-negative price are required' });
      continue;
    }
    const taxRate = Number(r.tax_rate ?? r.tax ?? 0) || 0;
    const sku = (r.sku ?? '').trim() || null;
    const done = await db.maybeOne(
      `INSERT INTO sales_products (company_id, name, sku, category, unit, unit_price, tax_rate, created_by)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8
       WHERE NOT EXISTS (SELECT 1 FROM sales_products WHERE lower(name) = lower($2) OR ($3::text IS NOT NULL AND lower(sku) = lower($3)))
       RETURNING id`,
      [db.companyId, name, sku, (r.category ?? '').trim() || null, (r.unit ?? '').trim() || 'unit', round2(price), Math.min(Math.max(taxRate, 0), 100), actor.kind === 'user' ? actor.userId : null],
    );
    if (done) imported++;
    else skipped++;
  }
  await audit(db, actor, { action: 'sales.product.import', entityType: 'sales_product', summary: `Price list import: ${imported} added, ${skipped} already existed, ${errors.length} invalid` });
  return { imported, skippedExisting: skipped, errors, note: 'Existing products were left unchanged: changing a price needs Founder approval.' };
}

// ------------------------------------------------------------ recorded sales ------------------------------------------------------------

export interface SaleItemInput {
  productId?: string;
  name?: string;
  qty: number;
  unitPrice?: number;
}

export interface SaleInput {
  date?: string;
  channel?: string;
  customerName?: string | null;
  customerPhone?: string | null;
  customerEmail?: string | null;
  items?: SaleItemInput[];
  /** Total collected including tax. Required when there are no items. */
  amount?: number;
  discountAmount?: number;
  taxAmount?: number;
  paymentStatus?: 'paid' | 'unpaid' | 'partial';
  paymentMethod?: string | null;
  notes?: string | null;
  billCount?: number;
  entryType?: 'order' | 'daily_total';
  sourceType?: string;
  sourceId?: string | null;
}

/** "Shirt, 2, 499" per line → items. A name matching the price list picks up the product (and its price when omitted). */
export function parseItemsText(text: string | undefined | null): SaleItemInput[] {
  if (!text?.trim()) return [];
  const out: SaleItemInput[] = [];
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const parts = line.split(/[,|\t]/).map((p) => p.trim());
    const qty = parts[1] === undefined || parts[1] === '' ? 1 : Number(parts[1]);
    const price = parts[2] === undefined || parts[2] === '' ? undefined : Number(parts[2].replace(/[₹\s]/g, ''));
    if (!parts[0] || !Number.isFinite(qty) || qty <= 0 || (price !== undefined && (!Number.isFinite(price) || price < 0))) {
      throw badRequest(`Line ${i + 1} of the items is not valid. Write each line as: name, quantity, unit price`);
    }
    out.push({ name: parts[0], qty, unitPrice: price });
  }
  return out;
}

interface ResolvedItem {
  productId: string | null;
  name: string;
  qty: number;
  unitPrice: number;
  taxRate: number;
  lineTotal: number;
}

export async function resolveItems(db: TenantDb, items: SaleItemInput[]): Promise<ResolvedItem[]> {
  const out: ResolvedItem[] = [];
  for (const it of items) {
    let product: any = null;
    if (it.productId) {
      product = await db.maybeOne('SELECT id, name, unit_price, tax_rate FROM sales_products WHERE id = $1', [it.productId]);
      if (!product) throw notFound('Product');
    } else if (it.name) {
      product = await db.maybeOne('SELECT id, name, unit_price, tax_rate FROM sales_products WHERE lower(name) = lower($1)', [it.name.trim()]);
    }
    const name = (it.name?.trim() || product?.name || '').slice(0, 200);
    if (!name) throw badRequest('Each item needs a product or a name');
    const unitPrice = it.unitPrice ?? product?.unit_price;
    if (unitPrice === undefined || unitPrice === null) throw badRequest(`"${name}" is not in the price list, so its unit price is required`);
    if (!(it.qty > 0)) throw badRequest(`The quantity of "${name}" must be greater than zero`);
    out.push({ productId: product?.id ?? null, name, qty: it.qty, unitPrice: round2(unitPrice), taxRate: product?.tax_rate ?? 0, lineTotal: round2(it.qty * unitPrice) });
  }
  return out;
}

/**
 * Record a sale that already happened and post the income to Finance through the
 * orchestration layer. Idempotent on (sourceType, sourceId).
 */
export async function recordSale(db: TenantDb, company: CompanyContext, actor: Actor, input: SaleInput): Promise<{ order: any; duplicate: boolean }> {
  const sourceType = (input.sourceType ?? 'manual').slice(0, 60);
  const sourceId = input.sourceId ? String(input.sourceId).slice(0, 200) : null;
  if (sourceId) {
    const existing = await db.maybeOne<any>('SELECT * FROM sales_orders WHERE source_type = $1 AND source_id = $2', [sourceType, sourceId]);
    if (existing) return { order: existing, duplicate: true };
  }
  const date = input.date ? parseDate(input.date) : company.today;
  if (!date) throw badRequest('The sale date is not a valid date (use YYYY-MM-DD)');
  if (date > addDays(company.today, 1)) throw badRequest('A sale can only be recorded after it happened: the date is in the future');

  const items = await resolveItems(db, input.items ?? []);
  const discount = round2(input.discountAmount ?? 0);
  const itemsSubtotal = round2(items.reduce((s, i) => s + i.lineTotal, 0));
  const computedTax = round2(items.reduce((s, i) => s + (i.lineTotal * i.taxRate) / 100, 0));
  const tax = round2(input.taxAmount ?? (items.length ? computedTax : 0));
  let total: number;
  let subtotal: number;
  if (input.amount !== undefined && input.amount !== null) {
    total = round2(input.amount);
    subtotal = items.length ? itemsSubtotal : round2(total - tax + discount);
  } else if (items.length) {
    subtotal = itemsSubtotal;
    total = round2(subtotal - discount + tax);
  } else throw badRequest('Enter the sale amount or at least one item');
  if (!(total >= 0) || tax < 0 || discount < 0) throw badRequest('Amounts cannot be negative');
  if (tax > total && total > 0) throw badRequest('The tax amount cannot be larger than the sale total');

  const order = await db.insert<any>('sales_orders', {
    order_no: await nextNumber(db, 'order', 'SO'),
    entry_type: input.entryType ?? 'order',
    sale_date: date,
    channel: normaliseChannel(input.channel),
    customer_name: input.customerName?.trim() || null,
    customer_phone: input.customerPhone?.trim() || null,
    customer_email: input.customerEmail?.trim().toLowerCase() || null,
    bill_count: Math.max(1, Math.round(input.billCount ?? 1)),
    subtotal,
    discount_amount: discount,
    tax_amount: tax,
    total,
    payment_status: input.paymentStatus ?? 'paid',
    payment_method: input.paymentMethod?.trim() || null,
    notes: input.notes?.trim() || null,
    source_type: sourceType,
    source_id: sourceId,
    created_by: actor.kind === 'user' ? actor.userId : null,
  });
  for (const it of items) {
    await db.insert('sales_order_items', { order_id: order.id, product_id: it.productId, name: it.name, qty: it.qty, unit_price: it.unitPrice, line_total: it.lineTotal });
  }
  await audit(db, actor, { action: 'sales.order.record', entityType: 'sales_order', entityId: order.id, summary: `Sale ${order.order_no} recorded: ${total} on ${date} via ${order.channel}`, data: { sourceType, sourceId } });
  const posted = await postSaleToFinance(db, company, order);
  return { order: { ...order, ...posted }, duplicate: false };
}

/** Ask Finance (through the orchestration layer) to book the income. Safe to repeat: Finance de-duplicates on sourceType+sourceId. */
export async function postSaleToFinance(db: TenantDb, company: CompanyContext, order: any): Promise<{ finance_status: string; finance_ref: string | null; finance_note: string | null }> {
  if (order.total <= 0) return { finance_status: order.finance_status ?? 'not_posted', finance_ref: null, finance_note: 'Nothing to post for a zero-value sale.' };
  const res = await requestDepartment(
    db,
    {
      from: 'sales',
      to: 'finance',
      type: 'record_income',
      subject: `Sale ${order.order_no}`,
      payload: {
        amount: order.total,
        date: order.sale_date,
        category: 'Sales',
        description: `Sale ${order.order_no} (${order.channel}${order.entry_type === 'daily_total' ? `, daily total of ${order.bill_count} bill(s)` : ''})${order.payment_status === 'paid' ? '' : ` — payment ${order.payment_status}`}`,
        sourceType: 'sales_order',
        sourceId: order.id,
        taxAmount: order.tax_amount,
        counterparty: order.customer_name ?? undefined,
        paymentMethod: order.payment_method ?? undefined,
      },
    },
    company,
  );
  const state =
    res.status === 'completed'
      ? { finance_status: 'posted', finance_ref: res.response?.transactionId ? String(res.response.transactionId) : null, finance_note: null }
      : { finance_status: res.status === 'unsupported' ? 'unavailable' : 'failed', finance_ref: null, finance_note: (res.error ?? 'Finance did not answer').slice(0, 500) };
  await db.exec('UPDATE sales_orders SET finance_status = $2, finance_ref = $3, finance_note = $4 WHERE id = $1', [order.id, state.finance_status, state.finance_ref, state.finance_note]);
  return state;
}

export function listOrders(db: TenantDb, filter: { from?: string; to?: string; channel?: string; q?: string; status?: string } = {}) {
  return db.query(
    `SELECT o.id, o.order_no, o.entry_type, o.sale_date, o.channel, o.customer_name, o.bill_count, o.subtotal, o.discount_amount, o.tax_amount, o.total,
            o.payment_status, o.payment_method, o.status, o.source_type, o.finance_status, o.created_at,
            (SELECT count(*)::int FROM sales_order_items i WHERE i.order_id = o.id) AS item_count
     FROM sales_orders o
     WHERE ($1::date IS NULL OR o.sale_date >= $1) AND ($2::date IS NULL OR o.sale_date <= $2)
       AND ($3::text IS NULL OR o.channel = $3)
       AND ($4::text IS NULL OR o.customer_name ILIKE '%' || $4 || '%' OR o.order_no ILIKE '%' || $4 || '%')
       AND ($5::text IS NULL OR o.status = $5)
     ORDER BY o.sale_date DESC, o.created_at DESC LIMIT 500`,
    [filter.from ?? null, filter.to ?? null, filter.channel ? normaliseChannel(filter.channel) : null, filter.q?.trim() || null, filter.status ?? null],
  );
}

export async function getOrder(db: TenantDb, id: string) {
  const order = await db.maybeOne<any>('SELECT * FROM sales_orders WHERE id = $1', [id]);
  if (!order) throw notFound('Sale');
  const items = await db.query('SELECT id, product_id, name, qty, unit_price, line_total FROM sales_order_items WHERE order_id = $1 ORDER BY name', [id]);
  return { ...order, items };
}

export async function setPaymentStatus(db: TenantDb, actor: Actor, id: string, input: { paymentStatus: 'paid' | 'unpaid' | 'partial'; paymentMethod?: string }) {
  const row = await db.update<any>('sales_orders', id, { payment_status: input.paymentStatus, payment_method: input.paymentMethod?.trim() });
  if (!row) throw notFound('Sale');
  await audit(db, actor, { action: 'sales.order.payment_status', entityType: 'sales_order', entityId: id, summary: `Sale ${row.order_no} marked ${input.paymentStatus}` });
  return row;
}

/** Correct a wrongly recorded sale: it is excluded from every report. Finance keeps its own entry. */
export async function voidSale(db: TenantDb, actor: Actor, id: string, reason: string) {
  const current = await db.maybeOne<any>('SELECT * FROM sales_orders WHERE id = $1', [id]);
  if (!current) throw notFound('Sale');
  if (current.status === 'void') throw conflict('This sale is already void');
  const note = current.finance_status === 'posted' ? 'This sale was posted to Finance before it was voided: correct or reverse the income entry in Finance.' : current.finance_note;
  const row = await db.update<any>('sales_orders', id, { status: 'void', void_reason: reason.trim(), finance_note: note });
  await audit(db, actor, { action: 'sales.order.void', entityType: 'sales_order', entityId: id, summary: `Sale ${current.order_no} voided: ${reason}` });
  return { ...row, warning: current.finance_status === 'posted' ? note : null };
}

export async function importSalesCsv(db: TenantDb, company: CompanyContext, actor: Actor, text: string) {
  const rows = parseCsv(text);
  if (rows.length === 0) throw badRequest('The CSV has no data rows. Expected columns: date, channel, amount, customer, tax, payment_status, product, qty, unit_price');
  if (rows.length > 1000) throw badRequest('Import at most 1000 sales per file');
  let imported = 0;
  let duplicates = 0;
  let total = 0;
  const errors: { row: number; message: string }[] = [];
  const num = (v: string | undefined) => (v === undefined || v.trim() === '' ? undefined : Number(v.replace(/[,₹\s]/g, '')));
  for (const [i, r] of rows.entries()) {
    try {
      const date = parseDate(r.date ?? r.sale_date ?? '');
      if (!date) throw badRequest('date is missing or not valid (YYYY-MM-DD or DD/MM/YYYY)');
      const amount = num(r.amount ?? r.total);
      const qty = num(r.qty ?? r.quantity);
      const unitPrice = num(r.unit_price ?? r.price);
      const product = (r.product ?? r.item ?? '').trim();
      if ([amount, qty, unitPrice].some((n) => n !== undefined && !Number.isFinite(n))) throw badRequest('amount, qty and unit_price must be numbers');
      if (amount === undefined && !(product && qty && unitPrice !== undefined)) throw badRequest('amount is required (or product + qty + unit_price)');
      const pay = (r.payment_status ?? '').trim().toLowerCase();
      const bills = num(r.bills ?? r.bill_count);
      const res = await db.savepoint(() =>
        recordSale(db, company, actor, {
          date,
          channel: r.channel,
          customerName: r.customer ?? r.customer_name,
          customerPhone: r.phone ?? r.customer_phone,
          amount,
          taxAmount: num(r.tax ?? r.tax_amount),
          paymentStatus: pay === 'unpaid' || pay === 'partial' ? pay : 'paid',
          paymentMethod: r.payment_method,
          notes: r.notes,
          items: product ? [{ name: product, qty: qty ?? 1, unitPrice: unitPrice ?? (amount !== undefined ? round2(amount / (qty ?? 1)) : undefined) }] : [],
          billCount: bills && bills > 1 ? bills : 1,
          entryType: bills && bills > 1 ? 'daily_total' : 'order',
          sourceType: 'csv_import',
          // The same file imported twice is recognised row by row.
          sourceId: sha256Hex(JSON.stringify([i, Object.entries(r).sort(([a], [b]) => a.localeCompare(b))])).slice(0, 40),
        }),
      );
      if (res.duplicate) duplicates++;
      else {
        imported++;
        total = round2(total + res.order.total);
      }
    } catch (err) {
      errors.push({ row: i + 2, message: (err as Error).message });
    }
  }
  await audit(db, actor, { action: 'sales.order.import', entityType: 'sales_order', summary: `Sales CSV import: ${imported} recorded, ${duplicates} duplicates skipped, ${errors.length} rows rejected` });
  return { imported, duplicates, errors, totalImported: total };
}

// ------------------------------------------------------------ deals ------------------------------------------------------------

export interface DealInput {
  title: string;
  customerName: string;
  customerEmail?: string | null;
  customerPhone?: string | null;
  value?: number;
  stage?: DealStage;
  expectedClose?: string | null;
  nextStep?: string | null;
  sourceType?: string;
  sourceId?: string | null;
}

export async function createDeal(db: TenantDb, actor: Actor, input: DealInput): Promise<{ deal: any; duplicate: boolean }> {
  const sourceType = (input.sourceType ?? 'manual').slice(0, 60);
  const sourceId = input.sourceId ? String(input.sourceId).slice(0, 200) : null;
  if (sourceId) {
    const existing = await db.maybeOne<any>('SELECT * FROM sales_deals WHERE source_type = $1 AND source_id = $2', [sourceType, sourceId]);
    if (existing) return { deal: existing, duplicate: true };
  }
  const stage = input.stage && OPEN_STAGES.includes(input.stage) ? input.stage : 'lead_in';
  const deal = await db.insert<any>('sales_deals', {
    title: input.title.trim(),
    customer_name: input.customerName.trim(),
    customer_email: input.customerEmail?.trim().toLowerCase() || null,
    customer_phone: input.customerPhone?.trim() || null,
    value: round2(input.value ?? 0),
    stage,
    expected_close: input.expectedClose || null,
    next_step: input.nextStep?.trim() || null,
    // The person who records a deal owns it; handing it to someone else needs approval.
    owner_id: actor.kind === 'user' ? actor.userId : null,
    source_type: sourceType,
    source_id: sourceId,
    created_by: actor.kind === 'user' ? actor.userId : null,
  });
  await db.insert('sales_deal_activities', { deal_id: deal.id, kind: 'system', note: `Deal created in ${STAGE_LABEL[stage as DealStage]}${sourceType !== 'manual' ? ` (from ${sourceType})` : ''}`, created_by: deal.created_by });
  await audit(db, actor, { action: 'sales.deal.create', entityType: 'sales_deal', entityId: deal.id, summary: `Deal created: ${deal.title} (${deal.customer_name}, ${deal.value})` });
  return { deal, duplicate: false };
}

const DEAL_SELECT = `SELECT d.id, d.title, d.customer_name, d.customer_email, d.customer_phone, d.stage, d.value, d.expected_close, d.owner_id, u.name AS owner_name,
    d.next_step, d.loss_reason, d.source_type, d.last_activity_at, d.closed_at, d.created_at,
    floor(extract(epoch FROM now() - d.last_activity_at) / 86400)::int AS days_inactive
  FROM sales_deals d LEFT JOIN users u ON u.id = d.owner_id`;

export function listDeals(db: TenantDb, filter: { stage?: string; open?: boolean; q?: string; ownerId?: string } = {}) {
  return db.query(
    `${DEAL_SELECT}
     WHERE ($1::text IS NULL OR d.stage = $1)
       AND ($2::boolean IS NULL OR (d.stage NOT IN ('won', 'lost')) = $2)
       AND ($3::text IS NULL OR d.title ILIKE '%' || $3 || '%' OR d.customer_name ILIKE '%' || $3 || '%')
       AND ($4::uuid IS NULL OR d.owner_id = $4)
     ORDER BY (d.stage IN ('won', 'lost')), d.expected_close NULLS LAST, d.created_at DESC LIMIT 500`,
    [filter.stage ?? null, filter.open ?? null, filter.q?.trim() || null, filter.ownerId ?? null],
  );
}

export async function getDeal(db: TenantDb, id: string) {
  const deal = await db.maybeOne<any>(`${DEAL_SELECT} WHERE d.id = $1`, [id]);
  if (!deal) throw notFound('Deal');
  const activities = await db.query(
    'SELECT a.id, a.kind, a.note, a.created_at, u.name AS by_name FROM sales_deal_activities a LEFT JOIN users u ON u.id = a.created_by WHERE a.deal_id = $1 ORDER BY a.created_at DESC LIMIT 200',
    [id],
  );
  const quotations = await db.query('SELECT id, quote_no, total, status, valid_until FROM sales_quotations WHERE deal_id = $1 ORDER BY created_at DESC', [id]);
  return { ...deal, activities, quotations };
}

export async function updateDeal(db: TenantDb, actor: Actor, id: string, patch: Partial<Pick<DealInput, 'title' | 'customerName' | 'customerEmail' | 'customerPhone' | 'value' | 'expectedClose' | 'nextStep'>>) {
  const row = await db.update<any>('sales_deals', id, {
    title: patch.title?.trim(),
    customer_name: patch.customerName?.trim(),
    customer_email: patch.customerEmail === undefined ? undefined : patch.customerEmail?.trim().toLowerCase() || null,
    customer_phone: patch.customerPhone === undefined ? undefined : patch.customerPhone?.trim() || null,
    value: patch.value === undefined ? undefined : round2(patch.value),
    expected_close: patch.expectedClose === undefined ? undefined : patch.expectedClose || null,
    next_step: patch.nextStep === undefined ? undefined : patch.nextStep?.trim() || null,
    last_activity_at: new Date(),
  });
  if (!row) throw notFound('Deal');
  await audit(db, actor, { action: 'sales.deal.update', entityType: 'sales_deal', entityId: id, summary: `Deal updated: ${row.title}` });
  return row;
}

export async function moveDealStage(db: TenantDb, actor: Actor, id: string, input: { stage: DealStage; lossReason?: string; note?: string }) {
  const current = await db.maybeOne<any>('SELECT * FROM sales_deals WHERE id = $1', [id]);
  if (!current) throw notFound('Deal');
  if (input.stage === 'lost' && !input.lossReason?.trim()) throw badRequest('Record the reason the deal was lost');
  if (current.stage === input.stage) throw conflict(`The deal is already in ${STAGE_LABEL[input.stage]}`);
  const closed = input.stage === 'won' || input.stage === 'lost';
  const row = await db.update<any>('sales_deals', id, {
    stage: input.stage,
    loss_reason: input.stage === 'lost' ? input.lossReason!.trim() : null,
    closed_at: closed ? new Date() : null,
    last_activity_at: new Date(),
  });
  const note = `${STAGE_LABEL[current.stage as DealStage]} → ${STAGE_LABEL[input.stage]}${input.stage === 'lost' ? ` (reason: ${input.lossReason!.trim()})` : ''}${input.note ? ` — ${input.note.trim()}` : ''}`;
  await db.insert('sales_deal_activities', { deal_id: id, kind: 'stage_change', note, created_by: actor.kind === 'user' ? actor.userId : null });
  await audit(db, actor, { action: 'sales.deal.stage', entityType: 'sales_deal', entityId: id, summary: `Deal "${current.title}": ${note}` });
  return row;
}

export async function addDealActivity(db: TenantDb, actor: Actor, id: string, input: { kind: 'note' | 'call' | 'meeting'; note: string; nextStep?: string }) {
  const deal = await db.maybeOne<any>('SELECT id, title FROM sales_deals WHERE id = $1', [id]);
  if (!deal) throw notFound('Deal');
  const row = await db.insert<any>('sales_deal_activities', { deal_id: id, kind: input.kind, note: input.note.trim(), created_by: actor.kind === 'user' ? actor.userId : null });
  await db.update('sales_deals', id, { last_activity_at: new Date(), next_step: input.nextStep?.trim() });
  await audit(db, actor, { action: 'sales.deal.activity', entityType: 'sales_deal', entityId: id, summary: `${input.kind} logged on deal "${deal.title}"` });
  return row;
}

/** Taking a deal yourself is not an assignment to someone else, so it needs no approval. */
export async function claimDeal(db: TenantDb, actor: Extract<Actor, { kind: 'user' }>, id: string) {
  const row = await db.update<any>('sales_deals', id, { owner_id: actor.userId });
  if (!row) throw notFound('Deal');
  await db.insert('sales_deal_activities', { deal_id: id, kind: 'system', note: `${actor.name ?? 'A user'} took ownership of the deal`, created_by: actor.userId });
  await audit(db, actor, { action: 'sales.deal.claim', entityType: 'sales_deal', entityId: id, summary: `Deal "${row.title}" claimed by its new owner` });
  return row;
}

// ------------------------------------------------------------ targets ------------------------------------------------------------

export async function setTarget(db: TenantDb, actor: Actor, input: { month: string; amount: number; notes?: string }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.month)) throw badRequest('Month must look like 2026-12');
  const row = await db.one<any>(
    `INSERT INTO sales_targets (company_id, month, target_amount, notes, created_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (company_id, month) DO UPDATE SET target_amount = EXCLUDED.target_amount, notes = EXCLUDED.notes
     RETURNING *`,
    [db.companyId, `${input.month}-01`, round2(input.amount), input.notes?.trim() || null, actor.kind === 'user' ? actor.userId : null],
  );
  await audit(db, actor, { action: 'sales.target.set', entityType: 'sales_target', entityId: row.id, summary: `Sales target for ${input.month} set to ${row.target_amount}` });
  return row;
}

export function listTargets(db: TenantDb) {
  return db.query(
    `SELECT t.id, to_char(t.month, 'YYYY-MM') AS month, t.target_amount, t.notes,
            coalesce(s.achieved, 0) AS achieved,
            round(coalesce(s.achieved, 0) / t.target_amount * 100, 1) AS attainment_pct
     FROM sales_targets t
     LEFT JOIN LATERAL (
       SELECT sum(o.total) AS achieved FROM sales_orders o
       WHERE o.status = 'recorded' AND o.sale_date >= t.month AND o.sale_date < t.month + interval '1 month'
     ) s ON true
     ORDER BY t.month DESC LIMIT 36`,
  );
}

// ------------------------------------------------------------ quotations ------------------------------------------------------------

export interface QuoteItem {
  productId: string | null;
  name: string;
  qty: number;
  unitPrice: number;
  taxRate: number;
  lineTotal: number;
}

export function quoteTotals(items: QuoteItem[], discountPct: number) {
  const subtotal = round2(items.reduce((s, i) => s + i.lineTotal, 0));
  const discountAmount = round2((subtotal * discountPct) / 100);
  const taxAmount = round2(items.reduce((s, i) => s + (i.lineTotal * (1 - discountPct / 100) * i.taxRate) / 100, 0));
  return { subtotal, discount_amount: discountAmount, tax_amount: taxAmount, total: round2(subtotal - discountAmount + taxAmount) };
}

export interface QuotationInput {
  customerName: string;
  customerEmail?: string | null;
  customerPhone?: string | null;
  dealId?: string | null;
  items: SaleItemInput[];
  discountPct?: number;
  validUntil?: string | null;
  validDays?: number;
  notes?: string | null;
}

/**
 * Save a quotation draft. A discount above the company threshold is NOT applied here: the
 * caller gets `discountNeedingApproval` back and must route it through `sales.approve_discount`.
 */
export async function createQuotation(db: TenantDb, company: CompanyContext, actor: Actor, input: QuotationInput) {
  const items = await resolveItems(db, input.items);
  if (items.length === 0) throw badRequest('A quotation needs at least one item');
  if (input.dealId && !(await db.maybeOne('SELECT 1 FROM sales_deals WHERE id = $1', [input.dealId]))) throw notFound('Deal');
  const { discountThresholdPct } = await getSettings(db);
  const requested = input.discountPct ?? 0;
  const applied = requested > discountThresholdPct ? 0 : requested;
  const validUntil = input.validUntil || addDays(company.today, input.validDays ?? 15);
  if (validUntil < company.today) throw badRequest('The validity date is already in the past');
  const row = await db.insert<any>('sales_quotations', {
    quote_no: await nextNumber(db, 'quote', 'QT'),
    deal_id: input.dealId || null,
    customer_name: input.customerName.trim(),
    customer_email: input.customerEmail?.trim().toLowerCase() || null,
    customer_phone: input.customerPhone?.trim() || null,
    items,
    discount_pct: applied,
    ...quoteTotals(items, applied),
    valid_until: validUntil,
    notes: input.notes?.trim() || null,
    created_by: actor.kind === 'user' ? actor.userId : null,
  });
  await audit(db, actor, { action: 'sales.quotation.create', entityType: 'sales_quotation', entityId: row.id, summary: `Quotation ${row.quote_no} drafted for ${row.customer_name}: ${row.total}` });
  return { quotation: row, discountNeedingApproval: requested > discountThresholdPct ? requested : null, discountThresholdPct };
}

const QUOTE_LIST = `SELECT q.id, q.quote_no, q.customer_name, q.customer_email, q.customer_phone, q.deal_id, q.subtotal, q.discount_pct, q.discount_amount, q.tax_amount, q.total,
    q.valid_until, q.status, q.sent_channel, q.sent_to, q.sent_at, q.created_at,
    (q.status IN ('draft', 'sent') AND q.valid_until < (now() AT TIME ZONE c.timezone)::date) AS expired,
    (SELECT a.action_type FROM approvals a WHERE a.related_type = 'sales_quotation' AND a.related_id = q.id::text AND a.status = 'pending' ORDER BY a.created_at DESC LIMIT 1) AS pending_approval
  FROM sales_quotations q JOIN companies c ON c.id = q.company_id`;

export function listQuotations(db: TenantDb, filter: { status?: string } = {}) {
  return db.query(`${QUOTE_LIST} WHERE ($1::text IS NULL OR q.status = $1) ORDER BY q.created_at DESC LIMIT 300`, [filter.status ?? null]);
}

export async function getQuotation(db: TenantDb, id: string) {
  const row = await db.maybeOne<any>(`${QUOTE_LIST.replace('q.created_at,', 'q.created_at, q.items, q.notes, q.discount_approval_id, q.sent_approval_id,')} WHERE q.id = $1`, [id]);
  if (!row) throw notFound('Quotation');
  return row;
}

export async function updateQuotation(db: TenantDb, company: CompanyContext, actor: Actor, id: string, patch: { customerName?: string; customerEmail?: string | null; customerPhone?: string | null; items?: SaleItemInput[]; validUntil?: string; notes?: string | null }) {
  const current = await db.maybeOne<any>('SELECT * FROM sales_quotations WHERE id = $1', [id]);
  if (!current) throw notFound('Quotation');
  if (current.status !== 'draft') throw conflict('Only a draft quotation can be edited. Create a new quotation for changes after sending.');
  if (patch.validUntil && patch.validUntil < company.today) throw badRequest('The validity date is already in the past');
  const items = patch.items ? await resolveItems(db, patch.items) : undefined;
  if (items && items.length === 0) throw badRequest('A quotation needs at least one item');
  const row = await db.update<any>('sales_quotations', id, {
    customer_name: patch.customerName?.trim(),
    customer_email: patch.customerEmail === undefined ? undefined : patch.customerEmail?.trim().toLowerCase() || null,
    customer_phone: patch.customerPhone === undefined ? undefined : patch.customerPhone?.trim() || null,
    valid_until: patch.validUntil,
    notes: patch.notes === undefined ? undefined : patch.notes?.trim() || null,
    ...(items ? { items, ...quoteTotals(items, current.discount_pct) } : {}),
  });
  await audit(db, actor, { action: 'sales.quotation.update', entityType: 'sales_quotation', entityId: id, summary: `Quotation ${current.quote_no} edited` });
  return row;
}

/** Record the customer's answer to a quotation that was sent (bookkeeping of something that happened). */
export async function setQuotationOutcome(db: TenantDb, actor: Actor, id: string, status: 'accepted' | 'declined') {
  const current = await db.maybeOne<any>('SELECT * FROM sales_quotations WHERE id = $1', [id]);
  if (!current) throw notFound('Quotation');
  if (current.status !== 'sent') throw conflict('Only a quotation that was sent can be marked accepted or declined');
  const row = await db.update<any>('sales_quotations', id, { status });
  if (current.deal_id) {
    await db.insert('sales_deal_activities', { deal_id: current.deal_id, kind: 'system', note: `Quotation ${current.quote_no} ${status} by the customer`, created_by: actor.kind === 'user' ? actor.userId : null });
    await db.update('sales_deals', current.deal_id, { last_activity_at: new Date() });
  }
  await audit(db, actor, { action: `sales.quotation.${status}`, entityType: 'sales_quotation', entityId: id, summary: `Quotation ${current.quote_no} ${status}` });
  return row;
}

/** Plain-text quotation sent to the customer. Built only from the stored quotation. */
export function renderQuotation(q: any, company: { name: string; currency: string }, coverNote?: string): string {
  const money = (n: number) => `${company.currency} ${Number(n).toFixed(2)}`;
  const lines = (q.items as QuoteItem[]).map((it, i) => `${i + 1}. ${it.name} — ${it.qty} x ${money(it.unitPrice)} = ${money(it.lineTotal)}`);
  return [
    coverNote?.trim() || `Dear ${q.customer_name},\n\nPlease find our quotation below.`,
    '',
    `Quotation ${q.quote_no} from ${company.name}`,
    ...lines,
    `Subtotal: ${money(q.subtotal)}`,
    q.discount_amount > 0 ? `Discount (${q.discount_pct}%): -${money(q.discount_amount)}` : null,
    q.tax_amount > 0 ? `Tax: ${money(q.tax_amount)}` : null,
    `Total: ${money(q.total)}`,
    q.valid_until ? `Valid until: ${q.valid_until}` : null,
    q.notes ? `\n${q.notes}` : null,
    '',
    company.name,
  ]
    .filter((l) => l !== null)
    .join('\n');
}
