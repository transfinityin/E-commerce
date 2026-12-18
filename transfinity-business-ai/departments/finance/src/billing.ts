import { badRequest, conflict, notFound, round2 } from '@transfinity/shared';
import type { TenantDb } from '@transfinity/database';
import { assertAccount, cleanCategory, postTransaction, type PnlClass } from './ledger';

/**
 * INVOICES (money owed to us), BILLS (money we owe) and the PAYMENT / REFUND QUEUES.
 * Nothing in this file moves money: there is no bank or payment-gateway integration. An approved
 * payment or refund is an authorisation for a person to pay from the bank and then confirm it here.
 */

// ------------------------------------------------------------ invoices ------------------------------------------------------------

export interface InvoiceItemInput {
  description: string;
  qty: number;
  unitPrice: number;
  taxRate?: number;
}
export interface InvoiceInput {
  customerName: string;
  customerEmail?: string | null;
  customerPhone?: string | null;
  customerTaxId?: string | null;
  issueDate: string;
  dueDate: string;
  category?: string;
  notes?: string | null;
  items: InvoiceItemInput[];
}

/** Stored status plus the derived `overdue` (sent, unpaid and past its due date). */
const INVOICE_STATUS = `CASE WHEN i.status = 'sent' AND i.due_date < $1::date THEN 'overdue' ELSE i.status END`;

function computeItems(items: InvoiceItemInput[]) {
  const lines = items.map((it, position) => {
    const amount = round2(it.qty * it.unitPrice);
    const taxRate = it.taxRate ?? 0;
    return { position, description: it.description.slice(0, 300), qty: it.qty, unit_price: round2(it.unitPrice), tax_rate: taxRate, amount, tax_amount: round2((amount * taxRate) / 100) };
  });
  const subtotal = round2(lines.reduce((s, l) => s + l.amount, 0));
  const taxTotal = round2(lines.reduce((s, l) => s + l.tax_amount, 0));
  return { lines, subtotal, taxTotal, total: round2(subtotal + taxTotal) };
}

async function nextInvoiceNumber(db: TenantDb, issueDate: string): Promise<string> {
  const year = issueDate.slice(0, 4);
  const row = await db.one<{ n: number }>(`SELECT COALESCE(max((regexp_match(number, '^INV-' || $1 || '-(\\d+)$'))[1]::int), 0) + 1 AS n FROM fin_invoices`, [year]);
  return `INV-${year}-${String(row.n).padStart(4, '0')}`;
}

async function writeItems(db: TenantDb, invoiceId: string, lines: ReturnType<typeof computeItems>['lines']): Promise<void> {
  await db.exec('DELETE FROM fin_invoice_items WHERE invoice_id = $1', [invoiceId]);
  for (const l of lines) await db.insert('fin_invoice_items', { invoice_id: invoiceId, ...l });
}

export async function createInvoice(db: TenantDb, input: InvoiceInput, userId: string | null): Promise<any> {
  if (input.dueDate < input.issueDate) throw badRequest('The due date cannot be before the issue date');
  const calc = computeItems(input.items);
  if (calc.total <= 0) throw badRequest('The invoice total must be greater than zero');
  const inv = await db.insert('fin_invoices', {
    number: await nextInvoiceNumber(db, input.issueDate),
    customer_name: input.customerName.trim(),
    customer_email: input.customerEmail?.trim() || null,
    customer_phone: input.customerPhone?.trim() || null,
    customer_tax_id: input.customerTaxId?.trim() || null,
    issue_date: input.issueDate,
    due_date: input.dueDate,
    category: cleanCategory(input.category ?? 'Sales'),
    subtotal: calc.subtotal,
    tax_total: calc.taxTotal,
    total: calc.total,
    notes: input.notes ?? null,
    created_by: userId,
  });
  await writeItems(db, inv.id, calc.lines);
  return inv;
}

export async function updateInvoice(db: TenantDb, id: string, patch: Partial<InvoiceInput>): Promise<any> {
  const inv = await db.maybeOne<any>('SELECT * FROM fin_invoices WHERE id = $1', [id]);
  if (!inv) throw notFound('Invoice');
  if (inv.status !== 'draft') throw conflict('Only draft invoices can be edited. Void this invoice and create a new one instead.');
  const issue = patch.issueDate ?? inv.issue_date;
  const due = patch.dueDate ?? inv.due_date;
  if (due < issue) throw badRequest('The due date cannot be before the issue date');
  const calc = patch.items ? computeItems(patch.items) : null;
  if (calc && calc.total <= 0) throw badRequest('The invoice total must be greater than zero');
  const row = await db.update('fin_invoices', id, {
    customer_name: patch.customerName?.trim(),
    customer_email: patch.customerEmail === undefined ? undefined : patch.customerEmail?.trim() || null,
    customer_phone: patch.customerPhone === undefined ? undefined : patch.customerPhone?.trim() || null,
    customer_tax_id: patch.customerTaxId === undefined ? undefined : patch.customerTaxId?.trim() || null,
    issue_date: patch.issueDate,
    due_date: patch.dueDate,
    category: patch.category !== undefined ? cleanCategory(patch.category) : undefined,
    notes: patch.notes,
    subtotal: calc?.subtotal,
    tax_total: calc?.taxTotal,
    total: calc?.total,
  });
  if (calc) await writeItems(db, id, calc.lines);
  return row;
}

export async function listInvoices(db: TenantDb, today: string, filter: { status?: string; q?: string } = {}): Promise<any[]> {
  return db.query(
    `SELECT * FROM (
       SELECT i.id, i.number, i.customer_name, i.customer_email, i.customer_phone, i.issue_date, i.due_date, ${INVOICE_STATUS} AS status,
              i.subtotal, i.tax_total, i.total, i.category, i.sent_at, i.sent_via, i.paid_date,
              CASE WHEN i.status = 'sent' AND i.due_date < $1::date THEN $1::date - i.due_date ELSE 0 END AS days_overdue, i.created_at
       FROM fin_invoices i
     ) x
     WHERE ($2::text IS NULL OR x.status = $2) AND ($3::text IS NULL OR x.customer_name ILIKE '%' || $3 || '%' OR x.number ILIKE '%' || $3 || '%')
     ORDER BY x.issue_date DESC, x.number DESC LIMIT 500`,
    [today, filter.status ?? null, filter.q?.trim() || null],
  );
}

export async function getInvoice(db: TenantDb, id: string, today: string): Promise<any> {
  const inv = await db.maybeOne<any>(`SELECT i.*, ${INVOICE_STATUS} AS status FROM fin_invoices i WHERE i.id = $2`, [today, id]);
  if (!inv) throw notFound('Invoice');
  const items = await db.query('SELECT description, qty, unit_price, tax_rate, amount, tax_amount FROM fin_invoice_items WHERE invoice_id = $1 ORDER BY position', [id]);
  return { ...inv, items };
}

/** Internal bookkeeping: the invoice was handed over in person / outside this system. */
export async function markInvoiceSent(db: TenantDb, id: string): Promise<any> {
  const row = await db.maybeOne("UPDATE fin_invoices SET status = 'sent', sent_at = now(), sent_via = 'manual' WHERE id = $1 AND status = 'draft' RETURNING *", [id]);
  if (row) return row;
  if (!(await db.maybeOne('SELECT 1 FROM fin_invoices WHERE id = $1', [id]))) throw notFound('Invoice');
  throw conflict('Only a draft invoice can be marked as sent');
}

/** Record that the customer paid: posts the income once (idempotent on the invoice id). */
export async function markInvoicePaid(
  db: TenantDb,
  id: string,
  input: { paidDate: string; method?: string | null; accountId?: string | null },
  userId: string | null,
): Promise<{ invoice: any; transactionId: string; duplicate: boolean }> {
  const inv = await db.maybeOne<any>('SELECT * FROM fin_invoices WHERE id = $1 FOR UPDATE', [id]);
  if (!inv) throw notFound('Invoice');
  if (inv.status === 'void') throw conflict('A void invoice cannot be marked as paid');
  if (input.accountId) await assertAccount(db, input.accountId);
  const posted = await postTransaction(db, {
    type: 'income',
    date: inv.status === 'paid' ? inv.paid_date : input.paidDate,
    amount: inv.total,
    taxAmount: inv.tax_total,
    category: inv.category,
    description: `Invoice ${inv.number} paid`,
    counterparty: inv.customer_name,
    paymentMethod: input.method ?? null,
    accountId: input.accountId ?? null,
    sourceType: 'invoice',
    sourceId: inv.id,
    createdBy: userId,
  });
  if (inv.status === 'paid') return { invoice: inv, transactionId: posted.transaction.id, duplicate: true };
  const row = await db.one("UPDATE fin_invoices SET status = 'paid', paid_date = $2, payment_method = $3, transaction_id = $4 WHERE id = $1 RETURNING *", [
    id,
    input.paidDate,
    input.method ?? null,
    posted.transaction.id,
  ]);
  return { invoice: row, transactionId: posted.transaction.id, duplicate: posted.duplicate };
}

export async function voidInvoice(db: TenantDb, id: string): Promise<any> {
  const inv = await db.maybeOne<any>('SELECT status FROM fin_invoices WHERE id = $1', [id]);
  if (!inv) throw notFound('Invoice');
  if (inv.status === 'paid') throw conflict('A paid invoice cannot be voided. Request a refund instead.');
  if (inv.status === 'void') throw conflict('This invoice is already void');
  return db.one("UPDATE fin_invoices SET status = 'void' WHERE id = $1 RETURNING *", [id]);
}

/** Plain-text invoice used as the body of the message sent to the customer. */
export function invoiceText(inv: any, companyName: string, currency: string, message?: string): string {
  const money = (n: number) => `${currency} ${Number(n).toFixed(2)}`;
  const lines = (inv.items as any[]).map((it) => `- ${it.description}: ${it.qty} x ${money(it.unit_price)} = ${money(it.amount)}${it.tax_rate ? ` + tax ${it.tax_rate}% (${money(it.tax_amount)})` : ''}`);
  return [
    message?.trim() || `Dear ${inv.customer_name},\n\nPlease find your invoice from ${companyName} below.`,
    '',
    `Invoice ${inv.number}`,
    `Date: ${inv.issue_date}    Due: ${inv.due_date}`,
    ...lines,
    `Subtotal: ${money(inv.subtotal)}`,
    `Tax: ${money(inv.tax_total)}`,
    `Total due: ${money(inv.total)}`,
    inv.notes ? `\n${inv.notes}` : '',
    `\n${companyName}`,
  ]
    .filter((l) => l !== null)
    .join('\n');
}

// ------------------------------------------------------------ bills ------------------------------------------------------------

export interface BillInput {
  vendorName: string;
  billNumber?: string | null;
  billDate: string;
  dueDate: string;
  amount: number;
  taxAmount?: number;
  category?: string;
  pnlClass?: PnlClass;
  description?: string;
}

/** Bills whose payment request was rejected, expired or cancelled go back to "unpaid". */
export async function reconcileBills(db: TenantDb): Promise<void> {
  await db.exec(
    `UPDATE fin_bills b SET status = 'unpaid', payment_approval_id = NULL
     FROM approvals a WHERE a.id = b.payment_approval_id AND b.status = 'pending_approval' AND a.status IN ('rejected', 'expired', 'cancelled')`,
  );
}

export async function createBill(db: TenantDb, input: BillInput, userId: string | null): Promise<any> {
  if (input.dueDate < input.billDate) throw badRequest('The due date cannot be before the bill date');
  const tax = round2(input.taxAmount ?? 0);
  if (tax > input.amount) throw badRequest('Tax amount cannot exceed the bill amount');
  return db.insert('fin_bills', {
    vendor_name: input.vendorName.trim(),
    bill_number: input.billNumber?.trim() || null,
    bill_date: input.billDate,
    due_date: input.dueDate,
    amount: round2(input.amount),
    tax_amount: tax,
    category: cleanCategory(input.category),
    pnl_class: input.pnlClass ?? 'operating',
    description: (input.description ?? '').slice(0, 500),
    created_by: userId,
  });
}

export async function listBills(db: TenantDb, today: string, filter: { status?: string } = {}): Promise<any[]> {
  await reconcileBills(db);
  return db.query(
    `SELECT b.id, b.vendor_name, b.bill_number, b.bill_date, b.due_date, b.amount, b.tax_amount, b.category, b.pnl_class, b.description, b.status,
            b.status IN ('unpaid', 'pending_approval', 'payment_approved') AND b.due_date < $1::date AS overdue,
            b.payment_approval_id, p.id AS payment_id, p.reference AS payment_reference, p.paid_date, b.created_at
     FROM fin_bills b LEFT JOIN fin_payments p ON p.bill_id = b.id AND p.status <> 'cancelled'
     WHERE ($2::text IS NULL OR b.status = $2)
     ORDER BY (b.status IN ('paid', 'void')), b.due_date LIMIT 500`,
    [today, filter.status ?? null],
  );
}

export async function getBill(db: TenantDb, id: string): Promise<any> {
  await reconcileBills(db);
  const bill = await db.maybeOne('SELECT * FROM fin_bills WHERE id = $1', [id]);
  if (!bill) throw notFound('Bill');
  return bill;
}

export async function voidBill(db: TenantDb, id: string): Promise<any> {
  const bill = await getBill(db, id);
  if (bill.status !== 'unpaid') throw conflict(`Only an unpaid bill can be voided (this one is ${bill.status.replace('_', ' ')})`);
  return db.one("UPDATE fin_bills SET status = 'void' WHERE id = $1 RETURNING *", [id]);
}

// ------------------------------------------------------------ payment queue ------------------------------------------------------------

/** Every payment request with where it stands: waiting for the Founder, rejected, awaiting bank payment, paid. */
export async function listPaymentQueue(db: TenantDb, stage?: string): Promise<any[]> {
  return db.query(
    `SELECT * FROM (
       SELECT COALESCE(p.id, a.id) AS id, a.id AS approval_id, p.id AS payment_id, a.title,
              COALESCE(p.payee, a.payload->>'payee') AS payee,
              COALESCE(p.amount, (a.payload->>'amount')::numeric) AS amount,
              COALESCE(p.category, a.payload->>'category', 'Uncategorised') AS category,
              COALESCE(p.description, a.payload->>'description', '') AS description,
              COALESCE(p.bill_id::text, a.payload->>'billId') AS bill_id,
              CASE WHEN p.id IS NOT NULL THEN CASE p.status WHEN 'approved' THEN 'awaiting_bank_payment' WHEN 'confirmed' THEN 'paid' ELSE 'cancelled' END
                   WHEN a.status = 'pending' THEN 'pending_approval' ELSE a.status END AS stage,
              a.status AS approval_status, a.requested_by_type, a.department AS requested_for, a.decision_note,
              p.reference, p.paid_date, p.method, a.created_at AS requested_at, a.decided_at
       FROM approvals a LEFT JOIN fin_payments p ON p.approval_id = a.id
       WHERE a.action_type = 'finance.make_payment'
     ) q
     WHERE ($1::text IS NULL OR q.stage = $1)
     ORDER BY (q.stage = 'pending_approval') DESC, (q.stage = 'awaiting_bank_payment') DESC, q.requested_at DESC LIMIT 300`,
    [stage ?? null],
  );
}

async function loadPayment(db: TenantDb, id: string): Promise<any> {
  const p = await db.maybeOne<any>('SELECT * FROM fin_payments WHERE id = $1 FOR UPDATE', [id]);
  if (!p) throw notFound('Payment');
  return p;
}

/** A person paid from the bank: record the reference, make the expense a verified fact, close the bill. */
export async function confirmPayment(
  db: TenantDb,
  id: string,
  input: { reference: string; paidDate: string; method?: string | null; accountId?: string | null },
  userId: string,
): Promise<any> {
  const p = await loadPayment(db, id);
  if (p.status !== 'approved') throw conflict(`This payment is already ${p.status}`);
  if (input.accountId) await assertAccount(db, input.accountId);
  const accountId = input.accountId ?? p.account_id;
  const method = input.method ?? p.method;
  await db.exec(
    `UPDATE fin_transactions SET verified = true, txn_date = $2, account_id = $3, payment_method = $4, description = $5 WHERE id = $1 AND status = 'posted'`,
    [p.transaction_id, input.paidDate, accountId, method, `${p.description || `Payment to ${p.payee}`} (ref ${input.reference})`.slice(0, 500)],
  );
  if (p.bill_id) await db.exec("UPDATE fin_bills SET status = 'paid' WHERE id = $1", [p.bill_id]);
  return db.one(
    "UPDATE fin_payments SET status = 'confirmed', reference = $2, paid_date = $3, method = $4, account_id = $5, confirmed_by = $6, confirmed_at = now() WHERE id = $1 RETURNING *",
    [id, input.reference.trim(), input.paidDate, method, accountId, userId],
  );
}

/** The approved payment was not made after all: void its provisional expense and reopen the bill. */
export async function cancelPayment(db: TenantDb, id: string, reason: string, userId: string): Promise<any> {
  const p = await loadPayment(db, id);
  if (p.status !== 'approved') throw conflict(`This payment is already ${p.status}`);
  await db.exec("UPDATE fin_transactions SET status = 'void', void_reason = $2, voided_by = $3, voided_at = now() WHERE id = $1 AND status = 'posted'", [p.transaction_id, `Payment not made: ${reason}`.slice(0, 300), userId]);
  if (p.bill_id) await db.exec("UPDATE fin_bills SET status = 'unpaid', payment_approval_id = NULL WHERE id = $1", [p.bill_id]);
  return db.one("UPDATE fin_payments SET status = 'cancelled', reference = $2 WHERE id = $1 RETURNING *", [id, `Cancelled: ${reason}`.slice(0, 200)]);
}

// ------------------------------------------------------------ refund queue ------------------------------------------------------------

export async function listRefundQueue(db: TenantDb, stage?: string): Promise<any[]> {
  return db.query(
    `SELECT * FROM (
       SELECT COALESCE(r.id, a.id) AS id, a.id AS approval_id, r.id AS refund_id, a.title,
              COALESCE(r.amount, (a.payload->>'amount')::numeric) AS amount,
              COALESCE(r.reason, a.payload->>'reason') AS reason,
              COALESCE(r.customer_name, a.payload->>'customerName') AS customer_name,
              COALESCE(r.source_type, a.payload->>'sourceType') AS source_type,
              COALESCE(r.source_id, a.payload->>'sourceId') AS source_id,
              CASE WHEN r.id IS NOT NULL THEN CASE r.status WHEN 'approved' THEN 'awaiting_bank_payment' WHEN 'confirmed' THEN 'refunded' ELSE 'cancelled' END
                   WHEN a.status = 'pending' THEN 'pending_approval' ELSE a.status END AS stage,
              a.status AS approval_status, a.requested_by_type, a.decision_note,
              r.reference, r.refund_date, COALESCE(r.method, a.payload->>'method') AS method, a.created_at AS requested_at, a.decided_at
       FROM approvals a LEFT JOIN fin_refunds r ON r.approval_id = a.id
       WHERE a.action_type = 'finance.issue_refund'
     ) q
     WHERE ($1::text IS NULL OR q.stage = $1)
     ORDER BY (q.stage = 'pending_approval') DESC, (q.stage = 'awaiting_bank_payment') DESC, q.requested_at DESC LIMIT 300`,
    [stage ?? null],
  );
}

async function loadRefund(db: TenantDb, id: string): Promise<any> {
  const r = await db.maybeOne<any>('SELECT * FROM fin_refunds WHERE id = $1 FOR UPDATE', [id]);
  if (!r) throw notFound('Refund');
  return r;
}

export async function confirmRefund(
  db: TenantDb,
  id: string,
  input: { reference: string; refundDate: string; method?: string | null; accountId?: string | null },
  userId: string,
): Promise<any> {
  const r = await loadRefund(db, id);
  if (r.status !== 'approved') throw conflict(`This refund is already ${r.status}`);
  if (input.accountId) await assertAccount(db, input.accountId);
  const accountId = input.accountId ?? r.account_id;
  const method = input.method ?? r.method;
  await db.exec(`UPDATE fin_transactions SET verified = true, txn_date = $2, account_id = $3, payment_method = $4, description = $5 WHERE id = $1 AND status = 'posted'`, [
    r.transaction_id,
    input.refundDate,
    accountId,
    method,
    `Refund: ${r.reason} (ref ${input.reference})`.slice(0, 500),
  ]);
  return db.one(
    "UPDATE fin_refunds SET status = 'confirmed', reference = $2, refund_date = $3, method = $4, account_id = $5, confirmed_by = $6, confirmed_at = now() WHERE id = $1 RETURNING *",
    [id, input.reference.trim(), input.refundDate, method, accountId, userId],
  );
}

export async function cancelRefund(db: TenantDb, id: string, reason: string, userId: string): Promise<any> {
  const r = await loadRefund(db, id);
  if (r.status !== 'approved') throw conflict(`This refund is already ${r.status}`);
  await db.exec("UPDATE fin_transactions SET status = 'void', void_reason = $2, voided_by = $3, voided_at = now() WHERE id = $1 AND status = 'posted'", [r.transaction_id, `Refund not made: ${reason}`.slice(0, 300), userId]);
  return db.one("UPDATE fin_refunds SET status = 'cancelled', reference = $2 WHERE id = $1 RETURNING *", [id, `Cancelled: ${reason}`.slice(0, 200)]);
}

// ------------------------------------------------------------ investments ------------------------------------------------------------

export async function listInvestments(db: TenantDb): Promise<any[]> {
  return db.query(
    `SELECT id, name, invested_on, amount, attributable_revenue, attributable_costs,
            attributable_revenue - attributable_costs - amount AS net_gain,
            round((attributable_revenue - attributable_costs - amount) / amount * 100, 2) AS roi_pct, notes, created_at
     FROM fin_investments ORDER BY invested_on DESC, created_at DESC LIMIT 500`,
  );
}
