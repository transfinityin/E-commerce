import { z } from 'zod';
import { ROLE_SETS, addDays, badRequest, conflict, formatMoney, notFound, round2, startOfMonth } from '@transfinity/shared';
import { requestAction } from '@transfinity/approval-engine';
import { idParams, type RouteKit } from '@transfinity/department-kit';
import { analyzeChange, dailyComparison, pipelineSummary, resolvePeriods, salesSummary, targetAttainment, topProducts } from './analysis';
import {
  DEAL_STAGES,
  addDealActivity,
  claimDeal,
  createDeal,
  createProduct,
  createQuotation,
  getDeal,
  getOrder,
  getProduct,
  getQuotation,
  getSettings,
  importProductsCsv,
  importSalesCsv,
  listDeals,
  listOrders,
  listProducts,
  listQuotations,
  listTargets,
  moveDealStage,
  parseItemsText,
  postSaleToFinance,
  quoteTotals,
  recordSale,
  setPaymentStatus,
  setQuotationOutcome,
  setTarget,
  updateDeal,
  updateProduct,
  updateQuotation,
  voidSale,
  type QuoteItem,
  type SaleItemInput,
} from './service';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const optText = (max: number) => z.string().max(max).optional();
const nullableText = (max: number) => z.string().max(max).nullable().optional();
const amount = z.coerce.number().nonnegative().max(1e11);
const bool = z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]);

const itemInput = z.object({ productId: z.uuid().optional(), name: optText(200), qty: z.coerce.number().positive().max(1e7), unitPrice: amount.optional() });
/** Forms cannot send nested rows, so a single line (product/name + qty + price) or an "items text" block is accepted too. */
const flatItemFields = { productId: z.uuid().optional(), itemName: optText(200), qty: z.coerce.number().positive().max(1e7).optional(), unitPrice: amount.optional(), itemsText: optText(8000) };

function collectItems(body: { items?: SaleItemInput[]; productId?: string; itemName?: string; qty?: number; unitPrice?: number; itemsText?: string }): SaleItemInput[] {
  const items: SaleItemInput[] = [...(body.items ?? [])];
  if (body.productId || body.itemName) items.push({ productId: body.productId, name: body.itemName, qty: body.qty ?? 1, unitPrice: body.unitPrice });
  items.push(...parseItemsText(body.itemsText));
  return items;
}

const saleBody = z.object({
  date: isoDate.optional(),
  channel: z.string().min(1).max(40).default('store'),
  customerName: optText(200),
  customerPhone: optText(40),
  customerEmail: z.union([z.email(), z.literal('')]).optional(),
  items: z.array(itemInput).max(200).optional(),
  ...flatItemFields,
  amount: amount.optional(),
  discountAmount: amount.optional(),
  taxAmount: amount.optional(),
  paymentStatus: z.enum(['paid', 'unpaid', 'partial']).optional(),
  paymentMethod: optText(40),
  notes: optText(1000),
});

function readCsv(file: { data: Buffer; filename: string } | undefined): string {
  if (!file || file.data.length === 0) throw badRequest('Attach a CSV file');
  if (file.data.length > 1024 * 1024) throw badRequest('The CSV is larger than 1 MB. Split it into smaller files.');
  return file.data.toString('utf8');
}

export function routes(kit: RouteKit): void {
  // ---------------- price list ----------------
  kit.route({
    method: 'GET',
    path: '/products',
    roles: ROLE_SETS.staff,
    query: z.object({ q: z.string().optional(), active: bool.optional() }),
    handler: ({ db, query }) => listProducts(db, query),
  });
  kit.route({
    method: 'POST',
    path: '/products',
    body: z.object({ name: z.string().min(1).max(200), sku: nullableText(60), category: nullableText(80), unit: optText(30), unitPrice: amount, taxRate: z.coerce.number().min(0).max(100).optional() }),
    handler: ({ db, actor, body }) => createProduct(db, actor, body),
  });
  kit.route({ method: 'POST', path: '/products/import', upload: true, handler: ({ db, actor, file }) => importProductsCsv(db, actor, readCsv(file)) });
  kit.route({ method: 'GET', path: '/products/:id', roles: ROLE_SETS.staff, params: idParams, handler: ({ db, params }) => getProduct(db, params.id) });
  kit.route({
    method: 'PATCH',
    path: '/products/:id',
    params: idParams,
    body: z.strictObject({ name: z.string().min(1).max(200).optional(), sku: nullableText(60), category: nullableText(80), unit: optText(30), active: bool.optional() }),
    handler: ({ db, actor, params, body }) => updateProduct(db, actor, params.id, body),
  });
  // Changing a price is consequential → approval engine.
  kit.route({
    method: 'POST',
    path: '/products/:id/price',
    params: idParams,
    body: z.object({ newPrice: amount, newTaxRate: z.coerce.number().min(0).max(100).optional(), reason: z.string().min(3).max(1000) }),
    async handler({ db, actor, params, body, company }) {
      const p = await getProduct(db, params.id);
      if (p.unit_price === round2(body.newPrice) && (body.newTaxRate === undefined || body.newTaxRate === p.tax_rate)) throw conflict('That is already the current price');
      const pct = p.unit_price ? round2(((body.newPrice - p.unit_price) / p.unit_price) * 100) : null;
      return requestAction(db, actor, {
        actionType: 'sales.change_price',
        title: `Change price of ${p.name}: ${formatMoney(p.unit_price, company.currency)} → ${formatMoney(body.newPrice, company.currency)}`,
        summary: `${body.reason}${pct !== null ? `\nChange: ${pct > 0 ? '+' : ''}${pct}%.` : ''}${body.newTaxRate !== undefined && body.newTaxRate !== p.tax_rate ? `\nTax rate: ${p.tax_rate}% → ${body.newTaxRate}%.` : ''}`,
        payload: { productId: p.id, newPrice: round2(body.newPrice), newTaxRate: body.newTaxRate, reason: body.reason },
        evidence: [{ kind: 'record', label: `Price list: ${p.name}`, ref: `sales_products:${p.id}`, verified: true }],
        risks: ['The new price applies to every future sale and quotation of this product.'],
        relatedType: 'sales_product',
        relatedId: p.id,
      });
    },
  });

  // ---------------- recorded sales (bookkeeping of sales that already happened) ----------------
  kit.route({
    method: 'GET',
    path: '/orders',
    roles: ROLE_SETS.staff,
    query: z.object({ from: isoDate.optional(), to: isoDate.optional(), channel: z.string().optional(), q: z.string().optional(), status: z.enum(['recorded', 'void']).optional() }),
    handler: ({ db, query }) => listOrders(db, query),
  });
  kit.route({
    method: 'POST',
    path: '/orders',
    roles: ROLE_SETS.staff,
    body: saleBody,
    async handler({ db, actor, company, body }) {
      const { order } = await recordSale(db, company, actor, { ...body, items: collectItems(body) });
      return order;
    },
  });
  kit.route({
    method: 'POST',
    path: '/daily-entry',
    roles: ROLE_SETS.staff,
    body: z.object({ date: isoDate.optional(), channel: z.string().min(1).max(40).default('store'), amount: amount.refine((n) => n > 0, 'Enter the total sold'), billCount: z.coerce.number().int().min(1).max(100000).optional(), taxAmount: amount.optional(), paymentMethod: optText(40), notes: optText(1000) }),
    async handler({ db, actor, company, body }) {
      const { order } = await recordSale(db, company, actor, { ...body, entryType: 'daily_total' });
      return order;
    },
  });
  kit.route({ method: 'POST', path: '/orders/import', upload: true, handler: ({ db, actor, company, file }) => importSalesCsv(db, company, actor, readCsv(file)) });
  kit.route({ method: 'GET', path: '/orders/:id', roles: ROLE_SETS.staff, params: idParams, handler: ({ db, params }) => getOrder(db, params.id) });
  kit.route({
    method: 'POST',
    path: '/orders/:id/payment',
    params: idParams,
    body: z.object({ paymentStatus: z.enum(['paid', 'unpaid', 'partial']), paymentMethod: optText(40) }),
    handler: ({ db, actor, params, body }) => setPaymentStatus(db, actor, params.id, body),
  });
  kit.route({ method: 'POST', path: '/orders/:id/void', params: idParams, body: z.object({ reason: z.string().min(3).max(500) }), handler: ({ db, actor, params, body }) => voidSale(db, actor, params.id, body.reason) });
  kit.route({
    method: 'POST',
    path: '/orders/:id/post-to-finance',
    params: idParams,
    async handler({ db, company, params }) {
      const order = await getOrder(db, params.id);
      if (order.status === 'void') throw conflict('A void sale is not posted to Finance');
      return { id: order.id, order_no: order.order_no, ...(await postSaleToFinance(db, company, order)) };
    },
  });
  kit.route({
    method: 'GET',
    path: '/summary',
    roles: ROLE_SETS.staff,
    query: z.object({ from: isoDate.optional(), to: isoDate.optional() }),
    handler: ({ db, company, query }) => {
      const to = query.to ?? company.today;
      return salesSummary(db, query.from ?? startOfMonth(to), to);
    },
  });

  // ---------------- deals pipeline ----------------
  kit.route({
    method: 'GET',
    path: '/deals',
    roles: ROLE_SETS.staff,
    query: z.object({ stage: z.enum(DEAL_STAGES).optional(), open: bool.optional(), q: z.string().optional(), mine: bool.optional() }),
    handler: ({ db, query, user }) => listDeals(db, { ...query, ownerId: query.mine ? user.id : undefined }),
  });
  kit.route({
    method: 'POST',
    path: '/deals',
    roles: ROLE_SETS.staff,
    body: z.object({
      title: z.string().min(1).max(200),
      customerName: z.string().min(1).max(200),
      customerEmail: z.union([z.email(), z.literal('')]).nullable().optional(),
      customerPhone: nullableText(40),
      value: amount.optional(),
      stage: z.enum(['lead_in', 'qualified', 'proposal', 'negotiation']).optional(),
      expectedClose: z.union([isoDate, z.literal('')]).nullable().optional(),
      nextStep: nullableText(500),
    }),
    handler: async ({ db, actor, body }) => (await createDeal(db, actor, body)).deal,
  });
  kit.route({ method: 'GET', path: '/deals/:id', roles: ROLE_SETS.staff, params: idParams, handler: ({ db, params }) => getDeal(db, params.id) });
  kit.route({
    method: 'PATCH',
    path: '/deals/:id',
    roles: ROLE_SETS.staff,
    params: idParams,
    body: z.strictObject({
      title: z.string().min(1).max(200).optional(),
      customerName: z.string().min(1).max(200).optional(),
      customerEmail: z.union([z.email(), z.literal('')]).nullable().optional(),
      customerPhone: nullableText(40),
      value: amount.optional(),
      expectedClose: z.union([isoDate, z.literal('')]).nullable().optional(),
      nextStep: nullableText(500),
    }),
    handler: ({ db, actor, params, body }) => updateDeal(db, actor, params.id, body),
  });
  kit.route({
    method: 'POST',
    path: '/deals/:id/stage',
    roles: ROLE_SETS.staff,
    params: idParams,
    body: z.object({ stage: z.enum(DEAL_STAGES), lossReason: optText(500), note: optText(1000) }),
    handler: ({ db, actor, params, body }) => moveDealStage(db, actor, params.id, body),
  });
  kit.route({
    method: 'POST',
    path: '/deals/:id/activities',
    roles: ROLE_SETS.staff,
    params: idParams,
    body: z.object({ kind: z.enum(['note', 'call', 'meeting']).default('note'), note: z.string().min(1).max(2000), nextStep: optText(500) }),
    handler: ({ db, actor, params, body }) => addDealActivity(db, actor, params.id, body),
  });
  kit.route({ method: 'POST', path: '/deals/:id/claim', roles: ROLE_SETS.staff, params: idParams, handler: ({ db, actor, params }) => claimDeal(db, actor, params.id) });
  // Assigning work to another person is consequential → approval engine.
  kit.route({
    method: 'POST',
    path: '/deals/:id/assign',
    params: idParams,
    body: z.object({ ownerId: z.uuid() }),
    async handler({ db, actor, params, body }) {
      const deal = await getDeal(db, params.id);
      const user = await db.maybeOne<any>("SELECT id, name FROM users WHERE id = $1 AND status = 'active'", [body.ownerId]);
      if (!user) throw notFound('Team member');
      return requestAction(db, actor, {
        actionType: 'sales.assign_deal',
        title: `Assign deal "${deal.title}" to ${user.name}`,
        summary: `Make ${user.name} responsible for the deal with ${deal.customer_name} (value ${deal.value}, stage ${deal.stage}).`,
        payload: { dealId: deal.id, ownerId: user.id },
        evidence: [{ kind: 'record', label: `Deal: ${deal.title}`, ref: `sales_deals:${deal.id}`, verified: true }],
        relatedType: 'sales_deal',
        relatedId: deal.id,
      });
    },
  });

  /** Active team members for the "assign to" pickers (the core user list is admin-only). */
  kit.route({ method: 'GET', path: '/team', handler: ({ db }) => db.query("SELECT id, name, role FROM users WHERE status = 'active' ORDER BY name") });

  // ---------------- targets ----------------
  kit.route({ method: 'GET', path: '/targets', roles: ROLE_SETS.staff, handler: ({ db }) => listTargets(db) });
  kit.route({
    method: 'POST',
    path: '/targets',
    body: z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])/, 'Use YYYY-MM').transform((m) => m.slice(0, 7)), amount: amount.refine((n) => n > 0, 'The target must be greater than zero'), notes: optText(500) }),
    handler: ({ db, actor, body }) => setTarget(db, actor, body),
  });

  // ---------------- quotations ----------------
  kit.route({ method: 'GET', path: '/quotations', query: z.object({ status: z.enum(['draft', 'sent', 'accepted', 'declined']).optional() }), handler: ({ db, query }) => listQuotations(db, query) });
  kit.route({
    method: 'POST',
    path: '/quotations',
    body: z.object({
      customerName: z.string().min(1).max(200),
      customerEmail: z.union([z.email(), z.literal('')]).nullable().optional(),
      customerPhone: nullableText(40),
      dealId: z.union([z.uuid(), z.literal('')]).nullable().optional(),
      items: z.array(itemInput).max(100).optional(),
      ...flatItemFields,
      discountPct: z.coerce.number().min(0).max(100).optional(),
      discountReason: optText(1000),
      validUntil: z.union([isoDate, z.literal('')]).nullable().optional(),
      validDays: z.coerce.number().int().min(1).max(365).optional(),
      notes: nullableText(2000),
    }),
    async handler({ db, actor, company, body }) {
      const created = await createQuotation(db, company, actor, { ...body, items: collectItems(body) });
      if (created.discountNeedingApproval === null) return { quotation: created.quotation, discountApproval: null };
      // The discount is above the threshold: the draft is saved without it and the discount goes to the Founder.
      const discountApproval = await requestDiscount(db, actor, company.currency, created.quotation, created.discountNeedingApproval, body.discountReason ?? 'Discount requested when the quotation was drafted', created.discountThresholdPct);
      return { quotation: await getQuotation(db, created.quotation.id), discountApproval };
    },
  });
  kit.route({ method: 'GET', path: '/quotations/:id', params: idParams, handler: ({ db, params }) => getQuotation(db, params.id) });
  kit.route({
    method: 'PATCH',
    path: '/quotations/:id',
    params: idParams,
    body: z.strictObject({
      customerName: z.string().min(1).max(200).optional(),
      customerEmail: z.union([z.email(), z.literal('')]).nullable().optional(),
      customerPhone: nullableText(40),
      items: z.array(itemInput).max(100).optional(),
      itemsText: optText(8000),
      validUntil: isoDate.optional(),
      notes: nullableText(2000),
    }),
    handler: ({ db, actor, company, params, body }) => updateQuotation(db, company, actor, params.id, { ...body, items: body.items || body.itemsText ? collectItems(body) : undefined }),
  });
  kit.route({
    method: 'POST',
    path: '/quotations/:id/discount',
    params: idParams,
    body: z.object({ discountPct: z.coerce.number().min(0).max(100), reason: z.string().min(3).max(1000) }),
    async handler({ db, actor, company, params, body }) {
      const q = await db.maybeOne<any>('SELECT * FROM sales_quotations WHERE id = $1', [params.id]);
      if (!q) throw notFound('Quotation');
      if (q.status !== 'draft') throw conflict('A discount can only be changed on a draft quotation');
      const { discountThresholdPct } = await getSettings(db);
      if (body.discountPct <= discountThresholdPct) {
        // Within the limit the Founder set: a normal edit of the draft.
        const totals = quoteTotals(q.items as QuoteItem[], body.discountPct);
        await db.update('sales_quotations', q.id, { discount_pct: body.discountPct, ...totals });
        return { applied: true, approval: null, executed: true, quotation: await getQuotation(db, q.id) };
      }
      const res = await requestDiscount(db, actor, company.currency, q, body.discountPct, body.reason, discountThresholdPct);
      return { applied: res.executed, ...res, quotation: await getQuotation(db, q.id) };
    },
  });
  // Sending a quotation to a customer is an external message → approval engine.
  kit.route({
    method: 'POST',
    path: '/quotations/:id/send',
    params: idParams,
    body: z.object({ channel: z.enum(['email', 'whatsapp']).default('email'), to: optText(200), coverNote: optText(2000) }),
    async handler({ db, actor, company, params, body }) {
      const q = await getQuotation(db, params.id);
      if (q.status === 'accepted' || q.status === 'declined') throw conflict(`This quotation was already ${q.status}`);
      if (q.expired) throw conflict(`This quotation expired on ${q.valid_until}. Create a new one.`);
      if (q.pending_approval) throw conflict('A request for this quotation is already waiting for the Founder');
      const to = body.to?.trim() || (body.channel === 'email' ? q.customer_email : q.customer_phone);
      if (!to) throw badRequest(`The quotation has no customer ${body.channel === 'email' ? 'email address' : 'phone number'}. Add it or enter one.`);
      if (body.channel === 'email' && !z.email().safeParse(to).success) throw badRequest('That is not a valid email address');
      return requestAction(db, actor, {
        actionType: 'sales.send_quotation',
        title: `Send quotation ${q.quote_no} to ${q.customer_name} by ${body.channel}`,
        summary: `Quotation ${q.quote_no} for ${q.customer_name}: total ${formatMoney(q.total, company.currency)}${q.discount_pct > 0 ? ` including a ${q.discount_pct}% discount` : ''}, valid until ${q.valid_until}. It will be sent to ${to}.`,
        payload: { quotationId: q.id, channel: body.channel, to, coverNote: body.coverNote },
        evidence: [{ kind: 'record', label: `Quotation ${q.quote_no}`, ref: `sales_quotations:${q.id}`, verified: true }],
        benefits: ['The customer receives a written price offer.'],
        risks: ['The quotation is a price commitment to the customer until its validity date.'],
        relatedType: 'sales_quotation',
        relatedId: q.id,
      });
    },
  });
  kit.route({
    method: 'POST',
    path: '/quotations/:id/outcome',
    params: idParams,
    body: z.object({ status: z.enum(['accepted', 'declined']) }),
    handler: ({ db, actor, params, body }) => setQuotationOutcome(db, actor, params.id, body.status),
  });

  // ---------------- discount policy ----------------
  kit.route({ method: 'GET', path: '/settings', roles: ROLE_SETS.staff, handler: async ({ db }) => [{ key: 'discount_threshold_pct', setting: 'Discounts above this % need Founder approval', value: (await getSettings(db)).discountThresholdPct }] });
  kit.route({
    method: 'POST',
    path: '/settings/discount-threshold',
    body: z.object({ thresholdPct: z.coerce.number().min(0).max(100), reason: z.string().min(3).max(1000) }),
    async handler({ db, actor, body }) {
      const current = await getSettings(db);
      if (current.discountThresholdPct === body.thresholdPct) throw conflict('That is already the threshold');
      return requestAction(db, actor, {
        actionType: 'sales.change_discount_policy',
        title: `Change the discount approval threshold: ${current.discountThresholdPct}% → ${body.thresholdPct}%`,
        summary: `${body.reason}\nAfter this change, discounts up to ${body.thresholdPct}% can be given on quotations without asking the Founder.`,
        payload: body,
        risks: body.thresholdPct > current.discountThresholdPct ? ['Larger discounts will be possible without a Founder decision.'] : [],
      });
    },
  });

  // ---------------- analysis (records only) ----------------
  kit.route({ method: 'GET', path: '/analysis/daily', roles: ROLE_SETS.staff, query: z.object({ date: isoDate.optional() }), handler: ({ db, company, query }) => dailyComparison(db, query.date ?? company.today) });
  kit.route({
    method: 'GET',
    path: '/analysis/change',
    query: z.object({ period: z.enum(['day', 'week', 'month']).default('week') }),
    async handler({ db, company, query }) {
      const p = resolvePeriods(query.period, company.today);
      return { label: p.label, previousLabel: p.previousLabel, ...(await analyzeChange(db, p.current, p.previous)) };
    },
  });
  kit.route({
    method: 'GET',
    path: '/analysis/top-products',
    roles: ROLE_SETS.staff,
    query: z.object({ days: z.coerce.number().int().min(1).max(366).default(30), limit: z.coerce.number().int().min(1).max(50).default(10) }),
    handler: async ({ db, company, query }) => (await topProducts(db, addDays(company.today, -(query.days - 1)), company.today, query.limit)).products,
  });
  kit.route({ method: 'GET', path: '/analysis/target', handler: ({ db, company }) => targetAttainment(db, company.today) });
  kit.route({ method: 'GET', path: '/analysis/pipeline', roles: ROLE_SETS.staff, handler: ({ db }) => pipelineSummary(db) });
}

async function requestDiscount(db: Parameters<typeof getSettings>[0], actor: Parameters<typeof requestAction>[1], currency: string, q: any, discountPct: number, reason: string, thresholdPct: number) {
  const totals = quoteTotals(q.items as QuoteItem[], discountPct);
  return requestAction(db, actor, {
    actionType: 'sales.approve_discount',
    title: `Give ${discountPct}% discount on quotation ${q.quote_no} (${q.customer_name})`,
    summary: `${reason}\nDiscount ${discountPct}% = ${formatMoney(totals.discount_amount, currency)} off a subtotal of ${formatMoney(totals.subtotal, currency)}; new total ${formatMoney(totals.total, currency)}. The company threshold is ${thresholdPct}%.`,
    payload: { quotationId: q.id, discountPct, discountAmount: totals.discount_amount, reason },
    evidence: [{ kind: 'record', label: `Quotation ${q.quote_no}`, ref: `sales_quotations:${q.id}`, verified: true }],
    costEstimate: totals.discount_amount,
    currency,
    benefits: ['May help close the sale.'],
    risks: [`Revenue on this quotation is reduced by ${formatMoney(totals.discount_amount, currency)}.`],
    relatedType: 'sales_quotation',
    relatedId: q.id,
  });
}
