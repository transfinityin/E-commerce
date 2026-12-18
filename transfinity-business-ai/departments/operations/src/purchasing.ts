import { z } from 'zod';
import { badRequest, conflict, formatMoney, notFound, round2, type Actor, type EvidenceRef } from '@transfinity/shared';
import { audit, type TenantDb } from '@transfinity/database';
import { queueOutboundMessage, verifyOutboundMessages, type ActionHandler, type ProposalInput } from '@transfinity/approval-engine';
import { requestDepartment, type CompanyContext } from '@transfinity/ai-core';
import { applyMovement } from './service';

/** Purchase requests → purchase orders (Founder approval) → goods receipts (stock in + expense hand-off to Finance). */

export const PLACE_PO = 'operations.place_purchase_order';
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date format YYYY-MM-DD');

export const poPayload = z
  .object({
    supplierId: z.uuid(),
    supplierName: z.string().min(1),
    supplierEmail: z.email().optional(),
    items: z.array(z.object({ sku: z.string().min(1), name: z.string().min(1), qty: z.number().positive(), unitCost: z.number().nonnegative() })).min(1).max(100),
    total: z.number().positive(),
    expectedDate: isoDate.optional(),
    notes: z.string().max(2000).optional(),
    purchaseRequestId: z.uuid().optional(),
  })
  .refine((p) => Math.abs(p.items.reduce((s, i) => s + i.qty * i.unitCost, 0) - p.total) < 0.01, { message: 'total must equal the sum of the line items' });
export type PoPayload = z.infer<typeof poPayload>;

export interface PurchaseInput {
  supplierId: string;
  items: { sku: string; qty: number; unitCost?: number }[];
  expectedDate?: string;
  notes?: string;
  /** Email the order to the supplier's recorded address once the Founder approves. */
  emailSupplier?: boolean;
  purchaseRequestId?: string;
  reason?: string;
}

export interface BudgetAnswer {
  known: boolean;
  affordable: boolean | null;
  text: string;
  evidence: EvidenceRef[];
}

/** Ask Finance (through the orchestration layer) whether the money is there. A missing answer is a data gap, never a guess. */
export async function budgetCheck(db: TenantDb, company: CompanyContext, amount: number, purpose: string): Promise<BudgetAnswer> {
  const res = await requestDepartment(db, { from: 'operations', to: 'finance', type: 'budget_check', subject: purpose, payload: { amount, purpose, category: 'Inventory purchases' } }, company);
  if (res.status !== 'completed' || !res.response) {
    return { known: false, affordable: null, evidence: [], text: `Budget check not available: Finance did not answer (${res.error ?? res.status}). Whether this purchase is affordable is unknown — check the cash position before approving.` };
  }
  const r = res.response;
  const basis = r.basis ? ` Basis: ${r.basis}` : '';
  if (!r.known || r.affordable === null || r.affordable === undefined) return { known: false, affordable: null, evidence: res.evidence, text: `Finance could not judge affordability.${basis}` };
  const cash = typeof r.cashBalance === 'number' ? ` Cash balance: ${formatMoney(r.cashBalance, company.currency)}.` : '';
  const budget = typeof r.budgetRemaining === 'number' ? ` Budget remaining: ${formatMoney(r.budgetRemaining, company.currency)}.` : '';
  return { known: true, affordable: Boolean(r.affordable), evidence: res.evidence, text: `Finance budget check: ${r.affordable ? 'affordable' : 'NOT affordable'}.${cash}${budget}${basis}` };
}

/** Validate a purchase against the records and build the Founder proposal (nothing is ordered here). */
export async function buildPurchaseProposal(db: TenantDb, company: CompanyContext, input: PurchaseInput): Promise<{ proposal: ProposalInput; payload: PoPayload; budget: BudgetAnswer }> {
  const supplier = await db.maybeOne<any>('SELECT id, name, email, lead_time_days, status FROM ops_suppliers WHERE id = $1', [input.supplierId]);
  if (!supplier) throw notFound('Supplier');
  if (supplier.status !== 'active') throw badRequest(`Supplier ${supplier.name} is marked inactive`);
  if (input.items.length === 0) throw badRequest('Add at least one line item');
  const skus = input.items.map((i) => i.sku.trim().toLowerCase());
  if (new Set(skus).size !== skus.length) throw badRequest('Each SKU may appear only once in a purchase order');
  const known = await db.query<any>('SELECT id, sku, name, unit, on_hand, reorder_level, unit_cost FROM ops_items WHERE lower(sku) = ANY($1::text[])', [skus]);
  const bySku = new Map(known.map((k) => [k.sku.toLowerCase(), k]));
  const missing = input.items.filter((i) => !bySku.has(i.sku.trim().toLowerCase())).map((i) => i.sku);
  if (missing.length) throw badRequest(`Unknown SKU(s): ${missing.join(', ')}. Add them in Operations → Inventory first.`);
  if (input.emailSupplier && !supplier.email) throw badRequest(`Supplier ${supplier.name} has no email address on record`);

  const items = input.items.map((i) => {
    const item = bySku.get(i.sku.trim().toLowerCase());
    return { sku: item.sku as string, name: item.name as string, qty: i.qty, unitCost: round2(i.unitCost ?? item.unit_cost) };
  });
  const total = round2(items.reduce((s, i) => s + i.qty * i.unitCost, 0));
  if (total <= 0) throw badRequest('The order total is zero — enter a unit cost for the items');
  // Re-derive line costs so that the stored total always equals the sum of the lines to the paisa.
  const payload: PoPayload = {
    supplierId: supplier.id,
    supplierName: supplier.name,
    ...(input.emailSupplier ? { supplierEmail: supplier.email as string } : {}),
    items,
    total: round2(items.reduce((s, i) => s + i.qty * i.unitCost, 0)),
    ...(input.expectedDate ? { expectedDate: input.expectedDate } : {}),
    ...(input.notes ? { notes: input.notes } : {}),
    ...(input.purchaseRequestId ? { purchaseRequestId: input.purchaseRequestId } : {}),
  };
  const budget = await budgetCheck(db, company, total, `Purchase order to ${supplier.name}`);
  const money = (n: number) => formatMoney(n, company.currency);
  const lines = items.map((i) => {
    const it = bySku.get(i.sku.toLowerCase());
    return `• ${i.sku} — ${i.name}: ${i.qty} ${it.unit} × ${money(i.unitCost)} = ${money(round2(i.qty * i.unitCost))} (on hand ${it.on_hand}, reorder level ${it.reorder_level})`;
  });
  const low = known.filter((k) => k.reorder_level > 0 && k.on_hand <= k.reorder_level);
  const risks = [`Commits the company to pay ${money(total)} to ${supplier.name}.`];
  if (!budget.known) risks.push('Affordability could not be verified with Finance.');
  else if (budget.affordable === false) risks.push('Finance reports this purchase is NOT affordable right now.');
  const proposal: ProposalInput = {
    actionType: PLACE_PO,
    title: `Purchase order to ${supplier.name} — ${money(total)}`,
    summary: [
      input.reason ? `Why: ${input.reason}` : null,
      `Order from ${supplier.name}${supplier.lead_time_days !== null ? ` (usual lead time ${supplier.lead_time_days} day(s))` : ''}:`,
      ...lines,
      `Total: ${money(total)}${input.expectedDate ? ` · expected by ${input.expectedDate}` : ''}`,
      budget.text,
      payload.supplierEmail ? `On approval the order is emailed to ${payload.supplierEmail}.` : 'No message is sent to the supplier; the order is only recorded — place it with the supplier yourself.',
    ]
      .filter(Boolean)
      .join('\n'),
    payload,
    evidence: [
      { kind: 'record', label: `Inventory records for ${items.map((i) => i.sku).join(', ')}`, ref: `ops_items:${known.map((k) => k.id).join(',')}`, verified: true },
      { kind: 'record', label: `Supplier ${supplier.name}`, ref: `ops_suppliers:${supplier.id}`, verified: true },
      ...budget.evidence,
    ],
    costEstimate: total,
    currency: company.currency,
    benefits: low.length ? [`Restocks ${low.length} item(s) at or below their reorder level: ${low.map((k) => `${k.sku} (${k.on_hand} on hand)`).join(', ')}.`] : [],
    risks,
    ...(input.purchaseRequestId ? { relatedType: 'ops_purchase_request', relatedId: input.purchaseRequestId } : {}),
  };
  return { proposal, payload, budget };
}

function orderEmail(company: string, poNumber: string, p: PoPayload, currency: string): string {
  return [
    `Dear ${p.supplierName},`,
    '',
    `Please supply the following items against our purchase order ${poNumber}:`,
    ...p.items.map((i) => `- ${i.sku} ${i.name}: ${i.qty} × ${formatMoney(i.unitCost, currency)}`),
    '',
    `Order total: ${formatMoney(p.total, currency)}`,
    p.expectedDate ? `Requested delivery date: ${p.expectedDate}` : null,
    p.notes ? `Notes: ${p.notes}` : null,
    '',
    'Please confirm the order and the delivery date.',
    '',
    company,
  ]
    .filter((l) => l !== null)
    .join('\n');
}

export const placePurchaseOrder: ActionHandler<PoPayload> = {
  type: PLACE_PO,
  department: 'operations',
  title: 'Place a purchase order',
  description: 'Order stock from a supplier (records the purchase order; emails the supplier when an address is included).',
  riskLevel: 'medium',
  payload: poPayload,
  amountOf: (p) => p.total,
  async execute({ db, approval, payload }) {
    const supplier = await db.maybeOne<any>('SELECT id, name, status FROM ops_suppliers WHERE id = $1', [payload.supplierId]);
    if (!supplier) throw new Error('The supplier no longer exists');
    if (supplier.status !== 'active') throw new Error(`Supplier ${supplier.name} is inactive`);
    const items = await db.query<any>('SELECT id, sku FROM ops_items WHERE lower(sku) = ANY($1::text[])', [payload.items.map((i) => i.sku.toLowerCase())]);
    const idBySku = new Map(items.map((i) => [i.sku.toLowerCase(), i.id]));
    const gone = payload.items.filter((i) => !idBySku.has(i.sku.toLowerCase()));
    if (gone.length) throw new Error(`Inventory item(s) no longer exist: ${gone.map((g) => g.sku).join(', ')}`);

    const seq = await db.one<{ n: number }>('SELECT count(*)::int + 1 AS n FROM ops_purchase_orders');
    const company = await db.one<any>('SELECT name, currency FROM companies WHERE id = $1', [db.companyId]);
    const poNumber = `PO-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${String(seq.n).padStart(4, '0')}`;
    const po = await db.insert('ops_purchase_orders', {
      approval_id: approval.id,
      po_number: poNumber,
      supplier_id: supplier.id,
      supplier_name: supplier.name,
      purchase_request_id: payload.purchaseRequestId ?? null,
      total: payload.total,
      status: 'ordered',
      expected_date: payload.expectedDate ?? null,
      notes: payload.notes ?? '',
    });
    for (const line of payload.items) {
      await db.insert('ops_purchase_order_lines', { approval_id: approval.id, purchase_order_id: po.id, item_id: idBySku.get(line.sku.toLowerCase()), sku: line.sku, name: line.name, qty_ordered: line.qty, unit_cost: line.unitCost });
    }
    if (payload.purchaseRequestId) {
      await db.exec("UPDATE ops_purchase_requests SET status = 'ordered', purchase_order_id = $2, approval_id = $3 WHERE id = $1", [payload.purchaseRequestId, po.id, approval.id]);
    }
    let messageId: string | null = null;
    if (payload.supplierEmail) {
      ({ messageId } = await queueOutboundMessage(db, approval, {
        channel: 'email',
        to: payload.supplierEmail,
        toName: supplier.name,
        subject: `Purchase order ${poNumber} from ${company.name}`,
        body: orderEmail(company.name, poNumber, payload, company.currency),
        relatedType: 'ops_purchase_order',
        relatedId: po.id,
      }));
      await db.exec('UPDATE ops_purchase_orders SET supplier_message_id = $2 WHERE id = $1', [po.id, messageId]);
    }
    return { purchaseOrderId: po.id, poNumber, lines: payload.items.length, messageId };
  },
  async verify({ db, approval, payload, result }) {
    const row = await db.maybeOne<any>(
      'SELECT p.total, p.status, (SELECT count(*)::int FROM ops_purchase_order_lines l WHERE l.purchase_order_id = p.id) AS lines FROM ops_purchase_orders p WHERE p.id = $1 AND p.approval_id = $2',
      [result.purchaseOrderId, approval.id],
    );
    if (!row) return { verified: false, details: 'The purchase order record was not found.' };
    if (row.lines !== payload.items.length || Math.abs(row.total - payload.total) > 0.005) return { verified: false, details: 'The recorded purchase order does not match the approved scope.' };
    if (payload.supplierEmail) {
      const msg = await verifyOutboundMessages(db, approval.id, 1);
      return { verified: msg.verified, details: `Purchase order ${result.poNumber} recorded with ${row.lines} line(s). ${msg.details}` };
    }
    return { verified: true, details: `Purchase order ${result.poNumber} recorded with ${row.lines} line(s). No message was sent to the supplier.` };
  },
  async onRejected({ db, payload, note }) {
    if (payload.purchaseRequestId) {
      await db.exec("UPDATE ops_purchase_requests SET status = 'rejected', decision_note = $2 WHERE id = $1 AND status IN ('requested', 'pending_approval')", [payload.purchaseRequestId, note ?? 'Rejected by the Founder']);
    }
  },
};

// ------------------------------------------------------------------ purchase requests

export async function createPurchaseRequest(db: TenantDb, actor: Extract<Actor, { kind: 'user' }>, input: { supplierId?: string | null; items: { sku: string; qty: number; unitCost?: number }[]; reason?: string; neededBy?: string }): Promise<any> {
  const skus = input.items.map((i) => i.sku.trim().toLowerCase());
  if (new Set(skus).size !== skus.length) throw badRequest('Each SKU may appear only once');
  const known = await db.query<any>('SELECT sku, name, unit_cost FROM ops_items WHERE lower(sku) = ANY($1::text[])', [skus]);
  const bySku = new Map(known.map((k) => [k.sku.toLowerCase(), k]));
  const missing = input.items.filter((i) => !bySku.has(i.sku.trim().toLowerCase())).map((i) => i.sku);
  if (missing.length) throw badRequest(`Unknown SKU(s): ${missing.join(', ')}. Add them in Operations → Inventory first.`);
  if (input.supplierId && !(await db.maybeOne('SELECT 1 FROM ops_suppliers WHERE id = $1', [input.supplierId]))) throw notFound('Supplier');
  const items = input.items.map((i) => {
    const it = bySku.get(i.sku.trim().toLowerCase());
    return { sku: it.sku, name: it.name, qty: i.qty, unitCost: round2(i.unitCost ?? it.unit_cost) };
  });
  const row = await db.insert('ops_purchase_requests', {
    supplier_id: input.supplierId ?? null,
    reason: input.reason ?? '',
    needed_by: input.neededBy ?? null,
    items,
    total: round2(items.reduce((s, i) => s + i.qty * i.unitCost, 0)),
    requested_by: actor.userId,
    requested_by_name: actor.name ?? null,
  });
  await audit(db, actor, { action: 'operations.purchase_request.created', entityType: 'ops_purchase_request', entityId: row.id, summary: `Purchase request for ${items.map((i) => `${i.qty} × ${i.sku}`).join(', ')}` });
  return row;
}

/** Requests whose approval was rejected, expired or withdrawn are closed the next time anyone looks. */
async function reconcileRequests(db: TenantDb): Promise<void> {
  await db.exec(
    `UPDATE ops_purchase_requests r
        SET status = CASE WHEN a.status = 'rejected' THEN 'rejected' ELSE 'cancelled' END,
            decision_note = COALESCE(a.decision_note, 'Approval request ' || a.status)
       FROM approvals a
      WHERE a.id = r.approval_id AND r.status = 'pending_approval' AND a.status IN ('rejected', 'expired', 'cancelled')`,
  );
}

export async function listPurchaseRequests(db: TenantDb, filter: { status?: string } = {}): Promise<any[]> {
  await reconcileRequests(db);
  return db.query(
    `SELECT r.id, r.status, r.reason, r.needed_by, r.items, r.total, jsonb_array_length(r.items) AS line_count, r.supplier_id, s.name AS supplier_name,
            r.requested_by_name, r.approval_id, r.purchase_order_id, p.po_number, r.decision_note, r.created_at
     FROM ops_purchase_requests r LEFT JOIN ops_suppliers s ON s.id = r.supplier_id LEFT JOIN ops_purchase_orders p ON p.id = r.purchase_order_id
     WHERE ($1::text IS NULL OR r.status = $1) ORDER BY r.created_at DESC LIMIT 300`,
    [filter.status ?? null],
  );
}

export async function cancelPurchaseRequest(db: TenantDb, actor: Actor, id: string): Promise<any> {
  const row = await db.maybeOne<any>("UPDATE ops_purchase_requests SET status = 'cancelled' WHERE id = $1 AND status = 'requested' RETURNING *", [id]);
  if (!row) {
    if (!(await db.maybeOne('SELECT 1 FROM ops_purchase_requests WHERE id = $1', [id]))) throw notFound('Purchase request');
    throw conflict('Only a request that has not been sent for approval can be cancelled here (withdraw a pending one in the Approval Center)');
  }
  await audit(db, actor, { action: 'operations.purchase_request.cancelled', entityType: 'ops_purchase_request', entityId: id, summary: 'Purchase request cancelled' });
  return row;
}

/** Link a requisition to the approval that was just created for it. */
export async function markRequestSubmitted(db: TenantDb, requestId: string, approvalId: string): Promise<void> {
  await db.exec("UPDATE ops_purchase_requests SET approval_id = $2, status = CASE WHEN status = 'requested' THEN 'pending_approval' ELSE status END WHERE id = $1", [requestId, approvalId]);
}

// ------------------------------------------------------------------ purchase orders

/** Real purchase orders plus orders still waiting for the Founder (read from the approval queue, shown as pending_approval). */
export async function listPurchaseOrders(db: TenantDb, today: string, filter: { status?: string } = {}): Promise<any[]> {
  return db.query(
    `SELECT * FROM (
       SELECT p.id, p.po_number, p.supplier_name, p.total, p.status, p.expected_date, p.ordered_at, p.approval_id,
              (SELECT count(*)::int FROM ops_purchase_order_lines l WHERE l.purchase_order_id = p.id) AS line_count,
              (SELECT COALESCE(sum(l.qty_ordered - l.qty_received), 0) FROM ops_purchase_order_lines l WHERE l.purchase_order_id = p.id) AS qty_outstanding,
              (p.status IN ('ordered', 'partially_received') AND p.expected_date < $2::date) AS overdue
       FROM ops_purchase_orders p
       UNION ALL
       SELECT a.id, '(awaiting approval)', a.payload->>'supplierName', (a.payload->>'total')::numeric, 'pending_approval', (a.payload->>'expectedDate')::date, a.created_at, a.id,
              jsonb_array_length(a.payload->'items'), (SELECT COALESCE(sum((it->>'qty')::numeric), 0) FROM jsonb_array_elements(a.payload->'items') it), false
       FROM approvals a WHERE a.action_type = '${PLACE_PO}' AND a.status = 'pending'
     ) x
     WHERE ($1::text IS NULL OR x.status = $1 OR ($1 = 'open' AND x.status IN ('pending_approval', 'ordered', 'partially_received')) OR ($1 = 'overdue' AND x.overdue))
     ORDER BY x.ordered_at DESC LIMIT 300`,
    [filter.status ?? null, today],
  );
}

export async function getPurchaseOrder(db: TenantDb, id: string): Promise<any> {
  const po = await db.maybeOne<any>('SELECT * FROM ops_purchase_orders WHERE id = $1', [id]);
  if (po) {
    const lines = await db.query('SELECT id, sku, name, qty_ordered, qty_received, (qty_ordered - qty_received) AS outstanding, unit_cost FROM ops_purchase_order_lines WHERE purchase_order_id = $1 ORDER BY sku', [id]);
    const receipts = await db.query('SELECT id, received_date, total_value, note, finance_status, finance_note, received_by_name, created_at FROM ops_goods_receipts WHERE purchase_order_id = $1 ORDER BY created_at', [id]);
    return { ...po, lines, receipts };
  }
  const pending = await db.maybeOne<any>(`SELECT id, payload, status, created_at FROM approvals WHERE id = $1 AND action_type = '${PLACE_PO}'`, [id]);
  if (!pending) throw notFound('Purchase order');
  const p = pending.payload as PoPayload;
  return {
    id: pending.id,
    po_number: '(awaiting approval)',
    approval_id: pending.id,
    supplier_name: p.supplierName,
    total: p.total,
    status: pending.status === 'pending' ? 'pending_approval' : `approval_${pending.status}`,
    expected_date: p.expectedDate ?? null,
    notes: p.notes ?? '',
    lines: p.items.map((i) => ({ sku: i.sku, name: i.name, qty_ordered: i.qty, qty_received: 0, outstanding: i.qty, unit_cost: i.unitCost })),
    receipts: [],
  };
}

export async function listOpenLines(db: TenantDb): Promise<any[]> {
  return db.query(
    `SELECT l.id, p.id AS purchase_order_id, p.po_number, p.supplier_name, p.expected_date, l.sku, l.name, l.qty_ordered, l.qty_received, (l.qty_ordered - l.qty_received) AS outstanding, l.unit_cost
     FROM ops_purchase_order_lines l JOIN ops_purchase_orders p ON p.id = l.purchase_order_id
     WHERE p.status IN ('ordered', 'partially_received') AND l.qty_received < l.qty_ordered ORDER BY p.ordered_at, l.sku`,
  );
}

async function postReceiptExpense(db: TenantDb, company: CompanyContext, receipt: any, po: any): Promise<{ status: string; note: string | null }> {
  if (receipt.total_value <= 0) return { status: receipt.finance_status, note: 'Nothing to post: the received lines have no unit cost.' };
  const res = await requestDepartment(
    db,
    {
      from: 'operations',
      to: 'finance',
      type: 'record_expense',
      subject: `Goods received against ${po.po_number}`,
      payload: { amount: receipt.total_value, date: receipt.received_date, category: 'Inventory purchases', description: `Goods received against ${po.po_number} from ${po.supplier_name}`, sourceType: 'ops_goods_receipt', sourceId: receipt.id, counterparty: po.supplier_name },
    },
    company,
  );
  const status = res.status === 'completed' ? 'recorded' : res.status === 'unsupported' ? 'unavailable' : 'failed';
  const note = res.status === 'completed' ? (res.response?.duplicate ? 'Already recorded in Finance.' : null) : `Finance did not record this expense: ${res.error ?? res.status}. Record it in Finance, or retry from the receipt.`;
  await db.exec('UPDATE ops_goods_receipts SET finance_status = $2, finance_transaction_id = $3, finance_note = $4 WHERE id = $1', [receipt.id, status, res.response?.transactionId ? String(res.response.transactionId) : null, note]);
  return { status, note };
}

/** Receive goods against a purchase order (partial receipts allowed). Stock goes in through the ledger. */
export async function receiveGoods(
  db: TenantDb,
  actor: Extract<Actor, { kind: 'user' }>,
  company: CompanyContext,
  poId: string,
  input: { lines?: { lineId?: string; sku?: string; qty: number }[]; receiveAll?: boolean; receivedDate?: string; note?: string },
): Promise<any> {
  const po = await db.maybeOne<any>('SELECT * FROM ops_purchase_orders WHERE id = $1 FOR UPDATE', [poId]);
  if (!po) throw notFound('Purchase order');
  if (!['ordered', 'partially_received'].includes(po.status)) throw conflict(`This purchase order is ${po.status}; nothing can be received against it`);
  const poLines = await db.query<any>('SELECT * FROM ops_purchase_order_lines WHERE purchase_order_id = $1 ORDER BY sku', [poId]);
  const wanted = input.receiveAll
    ? poLines.filter((l) => l.qty_received < l.qty_ordered).map((l) => ({ line: l, qty: l.qty_ordered - l.qty_received }))
    : (input.lines ?? []).map((w) => {
        const line = poLines.find((l) => (w.lineId ? l.id === w.lineId : l.sku.toLowerCase() === (w.sku ?? '').trim().toLowerCase()));
        if (!line) throw badRequest(`${w.sku ?? w.lineId} is not on purchase order ${po.po_number}`);
        return { line, qty: w.qty };
      });
  if (wanted.length === 0) throw badRequest('Nothing to receive: give at least one line with a quantity');
  if (new Set(wanted.map((w) => w.line.id)).size !== wanted.length) throw badRequest('Each order line may appear only once in a receipt');
  for (const w of wanted) {
    const outstanding = w.line.qty_ordered - w.line.qty_received;
    if (!(w.qty > 0)) throw badRequest('Received quantities must be greater than zero');
    if (w.qty > outstanding + 1e-9) throw badRequest(`${w.line.sku}: only ${outstanding} still outstanding on ${po.po_number}`);
  }
  const receivedDate = input.receivedDate ?? company.today;
  if (receivedDate > company.today) throw badRequest('The receipt date cannot be in the future');
  const receipt = await db.insert('ops_goods_receipts', {
    purchase_order_id: poId,
    received_date: receivedDate,
    lines: wanted.map((w) => ({ lineId: w.line.id, sku: w.line.sku, name: w.line.name, qty: w.qty, unitCost: w.line.unit_cost, value: round2(w.qty * w.line.unit_cost) })),
    total_value: round2(wanted.reduce((s, w) => s + w.qty * w.line.unit_cost, 0)),
    note: input.note ?? '',
    received_by: actor.userId,
    received_by_name: actor.name ?? null,
  });
  for (const w of wanted) {
    await applyMovement(db, actor, { itemId: w.line.item_id, direction: 'in', qtyDelta: w.qty, reason: `Goods received against ${po.po_number}`, sourceType: 'ops_goods_receipt', sourceId: `${receipt.id}:${w.line.id}`, unitCost: w.line.unit_cost, occurredAt: receivedDate === company.today ? undefined : receivedDate });
    await db.exec('UPDATE ops_purchase_order_lines SET qty_received = qty_received + $2 WHERE id = $1', [w.line.id, w.qty]);
    if (w.line.unit_cost > 0) await db.exec('UPDATE ops_items SET unit_cost = $2 WHERE id = $1', [w.line.item_id, w.line.unit_cost]);
  }
  const left = await db.one<{ n: number }>('SELECT count(*)::int AS n FROM ops_purchase_order_lines WHERE purchase_order_id = $1 AND qty_received < qty_ordered', [poId]);
  const status = left.n === 0 ? 'received' : 'partially_received';
  await db.exec('UPDATE ops_purchase_orders SET status = $2, received_at = CASE WHEN $2 = \'received\' THEN now() ELSE received_at END WHERE id = $1', [poId, status]);
  await audit(db, actor, { action: 'operations.goods.received', entityType: 'ops_purchase_order', entityId: poId, summary: `Goods received against ${po.po_number}: ${wanted.map((w) => `${w.qty} × ${w.line.sku}`).join(', ')} → ${status}`, data: { receiptId: receipt.id } });
  const finance = await postReceiptExpense(db, company, receipt, po);
  return { receiptId: receipt.id, purchaseOrderId: poId, poNumber: po.po_number, status, totalValue: receipt.total_value, lines: receipt.lines, finance };
}

export async function retryReceiptExpense(db: TenantDb, actor: Actor, company: CompanyContext, receiptId: string): Promise<any> {
  const receipt = await db.maybeOne<any>('SELECT * FROM ops_goods_receipts WHERE id = $1', [receiptId]);
  if (!receipt) throw notFound('Goods receipt');
  if (receipt.finance_status === 'recorded') return { status: 'recorded', note: 'Already recorded in Finance.' };
  const po = await db.one<any>('SELECT po_number, supplier_name FROM ops_purchase_orders WHERE id = $1', [receipt.purchase_order_id]);
  const out = await postReceiptExpense(db, company, receipt, po);
  await audit(db, actor, { action: 'operations.goods_receipt.expense_retry', entityType: 'ops_goods_receipt', entityId: receiptId, summary: `Expense hand-off to Finance retried: ${out.status}` });
  return out;
}

export async function listGoodsReceipts(db: TenantDb): Promise<any[]> {
  return db.query(
    `SELECT g.id, p.po_number, p.supplier_name, g.received_date, g.total_value, jsonb_array_length(g.lines) AS line_count, g.note, g.finance_status, g.finance_note, g.received_by_name, g.created_at
     FROM ops_goods_receipts g JOIN ops_purchase_orders p ON p.id = g.purchase_order_id ORDER BY g.created_at DESC LIMIT 300`,
  );
}

/** Mark an order nobody has delivered against as cancelled. This is a record change only: nobody is contacted. */
export async function cancelPurchaseOrder(db: TenantDb, actor: Actor, id: string, reason: string): Promise<any> {
  const row = await db.maybeOne<any>("UPDATE ops_purchase_orders SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2 WHERE id = $1 AND status = 'ordered' RETURNING id, po_number, status", [id, reason]);
  if (!row) {
    if (!(await db.maybeOne('SELECT 1 FROM ops_purchase_orders WHERE id = $1', [id]))) throw notFound('Purchase order');
    throw conflict('Only an order with nothing received yet can be cancelled');
  }
  await audit(db, actor, { action: 'operations.purchase_order.cancelled', entityType: 'ops_purchase_order', entityId: id, summary: `Purchase order ${row.po_number} marked cancelled — ${reason}` });
  return row;
}
