import { z } from 'zod';
import { ROLE_SETS, badRequest, notFound } from '@transfinity/shared';
import { requestAction } from '@transfinity/approval-engine';
import { idParams, type RouteKit } from '@transfinity/department-kit';
import { applyMovement, createItem, createSupplier, getItemDetail, getSupplierDetail, importItemsCsv, listItems, listMovements, listSuppliers, lowStock, stockValuation, updateItem, updateSupplier } from './service';
import {
  buildPurchaseProposal,
  cancelPurchaseOrder,
  cancelPurchaseRequest,
  createPurchaseRequest,
  getPurchaseOrder,
  listGoodsReceipts,
  listOpenLines,
  listPurchaseOrders,
  listPurchaseRequests,
  markRequestSubmitted,
  receiveGoods,
  retryReceiptExpense,
} from './purchasing';
import { completeStep, createChecklist, createIssue, createShipment, getRun, listChecklists, listIssues, listRuns, listShipments, listSteps, startRun, updateChecklist, updateIssue, updateShipment } from './processes';

// Forms send empty strings for untouched optional fields; treat them as "not given".
const blank = (v: unknown) => (v === '' || v === null ? undefined : v);
const optText = (max: number) => z.preprocess(blank, z.string().trim().max(max).optional());
const optNum = (min = 0) => z.preprocess(blank, z.coerce.number().min(min).optional());
const optDate = z.preprocess(blank, z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date format YYYY-MM-DD').optional());
const optUuid = z.preprocess(blank, z.uuid().optional());
const optBool = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : blank(v)), z.boolean().optional());
const flag = z.enum(['true', 'false']).optional();

const itemBody = z.object({
  sku: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(200),
  category: optText(80),
  unit: optText(20),
  reorderLevel: optNum(),
  reorderQty: optNum(),
  unitCost: optNum(),
  location: optText(120),
  preferredSupplierId: optUuid,
  openingStock: optNum(),
});
const itemPatch = itemBody.omit({ sku: true, openingStock: true }).partial().extend({ status: z.enum(['active', 'archived']).optional() });

const supplierBody = z.object({
  name: z.string().trim().min(1).max(200),
  contactName: optText(120),
  email: z.preprocess(blank, z.email().optional()),
  phone: optText(40),
  address: optText(500),
  leadTimeDays: z.preprocess(blank, z.coerce.number().int().min(0).max(365).optional()),
  rating: z.preprocess(blank, z.coerce.number().int().min(1).max(5).optional()),
  ratingNotes: optText(1000),
});

const lineSchema = z.object({ sku: z.string().trim().min(1), qty: z.coerce.number().positive(), unitCost: optNum() });
/** Order lines either as JSON `items`, as one flat line (`sku` + `qty`), or as text: one "SKU, quantity, unit cost" per line. */
const linesInput = {
  items: z.array(lineSchema).min(1).max(100).optional(),
  linesText: optText(8000),
  sku: optText(80),
  qty: z.preprocess(blank, z.coerce.number().positive().optional()),
  unitCost: optNum(),
};
function resolveLines(body: { items?: z.infer<typeof lineSchema>[]; linesText?: string; sku?: string; qty?: number; unitCost?: number }): { sku: string; qty: number; unitCost?: number }[] {
  if (body.items?.length) return body.items;
  if (body.linesText) {
    return body.linesText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
      const [sku, qty, cost] = l.split(/[,;\t]/).map((p) => p.trim());
      const parsed = lineSchema.safeParse({ sku, qty, unitCost: cost });
      if (!parsed.success) throw badRequest(`Cannot read the order line "${l}". Use: SKU, quantity, unit cost`);
      return parsed.data;
    });
  }
  if (body.sku && body.qty) return [{ sku: body.sku, qty: body.qty, unitCost: body.unitCost }];
  throw badRequest('Give at least one order line (SKU and quantity)');
}

export function routes(kit: RouteKit): void {
  // ---------------- inventory ----------------
  kit.route({
    method: 'GET',
    path: '/items',
    roles: ROLE_SETS.staff,
    query: z.object({ q: z.string().optional(), low: flag, category: z.string().optional(), status: z.enum(['active', 'archived']).optional() }),
    handler: ({ db, query }) => listItems(db, { q: query.q, low: query.low === 'true', category: query.category, status: query.status }),
  });
  kit.route({ method: 'POST', path: '/items', body: itemBody, handler: ({ db, actor, body }) => createItem(db, actor, body) });
  kit.route({
    method: 'POST',
    path: '/items/import',
    upload: true,
    body: z.object({ stockMode: z.enum(['opening', 'count']).optional() }),
    async handler({ db, actor, body, file }) {
      if (!file?.data.length) throw badRequest('Attach a CSV file');
      return importItemsCsv(db, actor, file.data.toString('utf8'), body.stockMode ?? 'opening');
    },
  });
  kit.route({ method: 'GET', path: '/items/:id', roles: ROLE_SETS.staff, params: idParams, handler: ({ db, params }) => getItemDetail(db, params.id) });
  kit.route({ method: 'PATCH', path: '/items/:id', params: idParams, body: itemPatch, handler: ({ db, actor, params, body }) => updateItem(db, actor, params.id, body) });
  kit.route({
    method: 'POST',
    path: '/items/:id/movements',
    roles: ROLE_SETS.staff,
    params: idParams,
    body: z.object({ direction: z.enum(['in', 'out', 'adjust']), qty: z.coerce.number(), reason: z.string().trim().min(2).max(500), unitCost: optNum(), date: optDate }),
    async handler({ db, actor, params, body, user }) {
      if (body.direction === 'adjust' && !ROLE_SETS.managers.includes(user.role)) throw badRequest('Stock count corrections are entered by a manager; record stock in or stock out instead');
      if (body.direction !== 'adjust' && body.qty <= 0) throw badRequest('Enter a quantity greater than zero');
      const qtyDelta = body.direction === 'out' ? -body.qty : body.qty;
      const out = await applyMovement(db, actor, { itemId: params.id, direction: body.direction, qtyDelta, reason: body.reason, unitCost: body.unitCost, occurredAt: body.date });
      return { movement: out.movement, item: out.item };
    },
  });
  kit.route({ method: 'GET', path: '/movements', roles: ROLE_SETS.staff, query: z.object({ itemId: optUuid, limit: z.coerce.number().int().min(1).max(1000).optional() }), handler: ({ db, query }) => listMovements(db, query) });
  kit.route({ method: 'GET', path: '/valuation', handler: ({ db }) => stockValuation(db) });
  kit.route({ method: 'GET', path: '/low-stock', roles: ROLE_SETS.staff, handler: async ({ db }) => (await lowStock(db, 200)).items });

  // ---------------- suppliers ----------------
  kit.route({ method: 'GET', path: '/suppliers', roles: ROLE_SETS.staff, query: z.object({ status: z.enum(['active', 'inactive']).optional() }), handler: ({ db, query }) => listSuppliers(db, query) });
  kit.route({ method: 'POST', path: '/suppliers', body: supplierBody, handler: ({ db, actor, body }) => createSupplier(db, actor, body) });
  kit.route({ method: 'GET', path: '/suppliers/:id', roles: ROLE_SETS.staff, params: idParams, handler: ({ db, params }) => getSupplierDetail(db, params.id) });
  kit.route({
    method: 'PATCH',
    path: '/suppliers/:id',
    params: idParams,
    body: supplierBody.partial().extend({ status: z.enum(['active', 'inactive']).optional() }),
    handler: ({ db, actor, params, body }) => updateSupplier(db, actor, params.id, body),
  });

  // ---------------- purchase requests (internal requisitions) ----------------
  kit.route({ method: 'GET', path: '/purchase-requests', roles: ROLE_SETS.staff, query: z.object({ status: z.string().optional() }), handler: ({ db, query }) => listPurchaseRequests(db, query) });
  kit.route({
    method: 'POST',
    path: '/purchase-requests',
    roles: ROLE_SETS.staff,
    body: z.object({ supplierId: optUuid, reason: optText(500), neededBy: optDate, ...linesInput }),
    handler: ({ db, actor, body }) => createPurchaseRequest(db, actor, { supplierId: body.supplierId, reason: body.reason, neededBy: body.neededBy, items: resolveLines(body) }),
  });
  // Turning a requisition into an order is consequential → approval engine.
  kit.route({
    method: 'POST',
    path: '/purchase-requests/:id/order',
    params: idParams,
    body: z.object({ supplierId: optUuid, expectedDate: optDate, emailSupplier: optBool, notes: optText(2000) }),
    async handler({ db, actor, company, params, body }) {
      const req = (await listPurchaseRequests(db)).find((r) => r.id === params.id);
      if (!req) throw notFound('Purchase request');
      if (req.status !== 'requested') throw badRequest(`This request is already ${req.status}`);
      const supplierId = body.supplierId ?? req.supplier_id;
      if (!supplierId) throw badRequest('Choose the supplier to order from');
      const { proposal, budget } = await buildPurchaseProposal(db, company, { supplierId, items: req.items, expectedDate: body.expectedDate ?? req.needed_by ?? undefined, notes: body.notes, emailSupplier: body.emailSupplier, purchaseRequestId: req.id, reason: req.reason || undefined });
      const out = await requestAction(db, actor, proposal);
      await markRequestSubmitted(db, req.id, out.approval.id);
      return { ...out, budgetCheck: budget.text };
    },
  });
  kit.route({ method: 'POST', path: '/purchase-requests/:id/cancel', roles: ROLE_SETS.staff, params: idParams, handler: ({ db, actor, params }) => cancelPurchaseRequest(db, actor, params.id) });

  // ---------------- purchase orders ----------------
  kit.route({ method: 'GET', path: '/purchase-orders', roles: ROLE_SETS.staff, query: z.object({ status: z.string().optional() }), handler: ({ db, company, query }) => listPurchaseOrders(db, company.today, query) });
  // Placing an order is consequential → approval engine (Founder: recorded and executed; anyone else: pending).
  kit.route({
    method: 'POST',
    path: '/purchase-orders',
    body: z.object({ supplierId: z.uuid(), expectedDate: optDate, emailSupplier: optBool, notes: optText(2000), reason: optText(500), ...linesInput }),
    async handler({ db, actor, company, body }) {
      const { proposal, budget } = await buildPurchaseProposal(db, company, { supplierId: body.supplierId, items: resolveLines(body), expectedDate: body.expectedDate, notes: body.notes, emailSupplier: body.emailSupplier, reason: body.reason });
      const out = await requestAction(db, actor, proposal);
      return { ...out, budgetCheck: budget.text };
    },
  });
  kit.route({ method: 'GET', path: '/purchase-orders/:id', roles: ROLE_SETS.staff, params: idParams, handler: ({ db, params }) => getPurchaseOrder(db, params.id) });
  kit.route({
    method: 'POST',
    path: '/purchase-orders/:id/receive',
    roles: ROLE_SETS.staff,
    params: idParams,
    body: z.object({
      lines: z.array(z.object({ lineId: optUuid, sku: optText(80), qty: z.coerce.number().positive() })).max(100).optional(),
      receiveAll: optBool,
      receivedDate: optDate,
      note: optText(500),
    }),
    handler: ({ db, actor, company, params, body }) => receiveGoods(db, actor, company, params.id, body),
  });
  kit.route({
    method: 'POST',
    path: '/purchase-orders/:id/cancel',
    params: idParams,
    body: z.object({ reason: z.string().trim().min(3).max(500) }),
    handler: ({ db, actor, params, body }) => cancelPurchaseOrder(db, actor, params.id, body.reason),
  });
  kit.route({ method: 'GET', path: '/purchase-order-lines', roles: ROLE_SETS.staff, handler: ({ db }) => listOpenLines(db) });
  kit.route({
    method: 'POST',
    path: '/purchase-order-lines/:id/receive',
    roles: ROLE_SETS.staff,
    params: idParams,
    body: z.object({ qty: z.coerce.number().positive(), receivedDate: optDate, note: optText(500) }),
    async handler({ db, actor, company, params, body }) {
      const line = await db.maybeOne<{ purchase_order_id: string }>('SELECT purchase_order_id FROM ops_purchase_order_lines WHERE id = $1', [params.id]);
      if (!line) throw notFound('Order line');
      return receiveGoods(db, actor, company, line.purchase_order_id, { lines: [{ lineId: params.id, qty: body.qty }], receivedDate: body.receivedDate, note: body.note });
    },
  });
  kit.route({ method: 'GET', path: '/goods-receipts', roles: ROLE_SETS.staff, handler: ({ db }) => listGoodsReceipts(db) });
  kit.route({ method: 'POST', path: '/goods-receipts/:id/post-expense', params: idParams, handler: ({ db, actor, company, params }) => retryReceiptExpense(db, actor, company, params.id) });

  // ---------------- checklists ----------------
  const checklistBody = z.object({
    name: z.string().trim().min(2).max(160),
    description: optText(1000),
    frequency: z.enum(['daily', 'weekly', 'adhoc']).optional(),
    steps: z.union([z.array(z.string()).min(1), z.string().min(1)]),
  });
  kit.route({ method: 'GET', path: '/checklists', roles: ROLE_SETS.staff, handler: ({ db, company }) => listChecklists(db, company.today) });
  kit.route({ method: 'POST', path: '/checklists', body: checklistBody, handler: ({ db, actor, body }) => createChecklist(db, actor, body) });
  kit.route({
    method: 'PATCH',
    path: '/checklists/:id',
    params: idParams,
    body: checklistBody.partial().extend({ isActive: optBool }),
    handler: ({ db, actor, params, body }) => updateChecklist(db, actor, params.id, body),
  });
  kit.route({
    method: 'POST',
    path: '/checklists/:id/runs',
    roles: ROLE_SETS.staff,
    params: idParams,
    body: z.object({ date: optDate }),
    async handler({ db, actor, company, params, body }) {
      if (body.date && body.date > company.today) throw badRequest('A checklist cannot be started for a future date');
      return startRun(db, actor, params.id, body.date ?? company.today);
    },
  });
  kit.route({ method: 'GET', path: '/checklist-runs', roles: ROLE_SETS.staff, query: z.object({ date: optDate }), handler: ({ db, query }) => listRuns(db, query) });
  kit.route({ method: 'GET', path: '/checklist-runs/:id', roles: ROLE_SETS.staff, params: idParams, handler: ({ db, params }) => getRun(db, params.id) });
  kit.route({
    method: 'GET',
    path: '/checklist-steps',
    roles: ROLE_SETS.staff,
    query: z.object({ date: optDate }),
    handler: ({ db, company, query }) => listSteps(db, query.date ?? company.today, !query.date || query.date === company.today),
  });
  kit.route({
    method: 'POST',
    path: '/checklist-steps/:id/complete',
    roles: ROLE_SETS.staff,
    params: idParams,
    body: z.object({ note: optText(500) }),
    handler: ({ db, actor, params, body }) => completeStep(db, actor, params.id, body.note),
  });

  // ---------------- issues ----------------
  const issueBody = z.object({
    title: z.string().trim().min(3).max(200),
    description: optText(4000),
    category: optText(60),
    severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
    relatedSku: optText(80),
  });
  kit.route({ method: 'GET', path: '/issues', roles: ROLE_SETS.staff, query: z.object({ status: z.enum(['open', 'in_progress', 'resolved', 'unresolved']).optional() }), handler: ({ db, query }) => listIssues(db, query) });
  kit.route({ method: 'POST', path: '/issues', roles: ROLE_SETS.staff, body: issueBody, handler: ({ db, actor, body }) => createIssue(db, actor, body) });
  kit.route({
    method: 'PATCH',
    path: '/issues/:id',
    roles: ROLE_SETS.staff,
    params: idParams,
    body: issueBody.partial().extend({ status: z.enum(['open', 'in_progress']).optional() }),
    handler: ({ db, actor, params, body }) => updateIssue(db, actor, params.id, body),
  });
  kit.route({
    method: 'POST',
    path: '/issues/:id/resolve',
    roles: ROLE_SETS.staff,
    params: idParams,
    body: z.object({ resolution: z.string().trim().min(3).max(2000) }),
    handler: ({ db, actor, params, body }) => updateIssue(db, actor, params.id, { status: 'resolved', resolution: body.resolution }),
  });

  // ---------------- shipments ----------------
  const shipmentBody = z.object({
    direction: z.enum(['inbound', 'outbound']).optional(),
    reference: z.string().trim().min(1).max(120),
    partyName: optText(200),
    carrier: optText(120),
    trackingRef: optText(120),
    status: z.enum(['pending', 'in_transit', 'delivered', 'delayed', 'returned', 'cancelled']).optional(),
    expectedDate: optDate,
    shippedDate: optDate,
    deliveredDate: optDate,
    purchaseOrderId: optUuid,
    notes: optText(1000),
  });
  kit.route({ method: 'GET', path: '/shipments', roles: ROLE_SETS.staff, query: z.object({ status: z.string().optional() }), handler: ({ db, company, query }) => listShipments(db, company.today, query) });
  kit.route({ method: 'POST', path: '/shipments', roles: ROLE_SETS.staff, body: shipmentBody, handler: ({ db, actor, body }) => createShipment(db, actor, body) });
  kit.route({
    method: 'PATCH',
    path: '/shipments/:id',
    roles: ROLE_SETS.staff,
    params: idParams,
    body: shipmentBody.partial(),
    handler: ({ db, actor, company, params, body }) => updateShipment(db, actor, company.today, params.id, body),
  });
}
