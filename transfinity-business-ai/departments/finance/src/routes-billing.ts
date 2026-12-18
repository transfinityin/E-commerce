import { z } from 'zod';
import { badRequest, conflict, formatMoney, notFound, round2 } from '@transfinity/shared';
import { audit } from '@transfinity/database';
import { idParams, type RouteKit } from '@transfinity/department-kit';
import { requestAction } from '@transfinity/approval-engine';
import {
  cancelPayment,
  cancelRefund,
  confirmPayment,
  confirmRefund,
  createBill,
  createInvoice,
  getBill,
  getInvoice,
  listBills,
  listInvestments,
  listInvoices,
  listPaymentQueue,
  listRefundQueue,
  markInvoicePaid,
  markInvoiceSent,
  updateInvoice,
  voidBill,
  voidInvoice,
} from './billing';
import { cashPosition, PNL_CLASSES } from './ledger';
import { budgetStatus } from './reports';
import { blank, isoDate, money, optDate, optMoney, optText } from './schemas';

const itemInput = z.object({
  description: z.string().min(1).max(300),
  qty: z.coerce.number().positive().max(1e9),
  unitPrice: z.coerce.number().nonnegative().max(1e11),
  taxRate: blank(z.coerce.number().min(0).max(100)),
});
/** The generic form sends one line (description/qty/unitPrice/taxRate); API clients send `items`. */
const invoiceInput = z
  .object({
    customerName: z.string().min(1).max(200),
    customerEmail: blank(z.email()),
    customerPhone: optText(40),
    customerTaxId: optText(40),
    issueDate: optDate,
    dueDate: isoDate,
    category: optText(80),
    notes: optText(1000),
    items: z.array(itemInput).min(1).max(100).optional(),
    description: optText(300),
    qty: blank(z.coerce.number().positive().max(1e9)),
    unitPrice: blank(z.coerce.number().nonnegative().max(1e11)),
    taxRate: blank(z.coerce.number().min(0).max(100)),
  })
  .transform((b) => {
    const items = b.items ?? (b.description && b.unitPrice !== undefined ? [{ description: b.description, qty: b.qty ?? 1, unitPrice: b.unitPrice, taxRate: b.taxRate }] : []);
    return { customerName: b.customerName, customerEmail: b.customerEmail, customerPhone: b.customerPhone, customerTaxId: b.customerTaxId, issueDate: b.issueDate, dueDate: b.dueDate, category: b.category, notes: b.notes, items };
  });

const stageQuery = z.object({ stage: optText(40) });
const confirmInput = z.object({ reference: z.string().min(2).max(120), date: optDate, method: optText(40), accountId: blank(z.uuid()) });
const cancelInput = z.object({ reason: z.string().min(3).max(200) });

export function billingRoutes(kit: RouteKit): void {
  // ---------------- invoices ----------------
  kit.route({
    method: 'GET',
    path: '/invoices',
    query: z.object({ status: blank(z.enum(['draft', 'sent', 'paid', 'overdue', 'void'])), q: optText(100) }),
    handler: ({ db, query, company }) => listInvoices(db, company.today, query),
  });
  kit.route({
    method: 'POST',
    path: '/invoices',
    body: invoiceInput,
    async handler({ db, actor, body, company }) {
      if (body.items.length === 0) throw badRequest('Add at least one line item (description, quantity, unit price)');
      const inv = await createInvoice(db, { ...body, issueDate: body.issueDate ?? company.today }, actor.userId);
      await audit(db, actor, { action: 'finance.invoice.create', entityType: 'fin_invoice', entityId: inv.id, summary: `Created draft invoice ${inv.number} for ${inv.customer_name}: ${formatMoney(inv.total, company.currency)}` });
      return getInvoice(db, inv.id, company.today);
    },
  });
  kit.route({ method: 'GET', path: '/invoices/:id', params: idParams, handler: ({ db, params, company }) => getInvoice(db, params.id, company.today) });
  kit.route({
    method: 'PATCH',
    path: '/invoices/:id',
    params: idParams,
    body: z.object({
      customerName: blank(z.string().min(1).max(200)),
      customerEmail: blank(z.email()),
      customerPhone: optText(40),
      customerTaxId: optText(40),
      issueDate: optDate,
      dueDate: optDate,
      category: optText(80),
      notes: optText(1000),
      items: z.array(itemInput).min(1).max(100).optional(),
    }),
    async handler({ db, actor, params, body, company }) {
      const inv = await updateInvoice(db, params.id, body);
      await audit(db, actor, { action: 'finance.invoice.update', entityType: 'fin_invoice', entityId: params.id, summary: `Edited draft invoice ${inv.number}` });
      return getInvoice(db, params.id, company.today);
    },
  });
  // Sending to the customer is an external message → Founder approval.
  kit.route({
    method: 'POST',
    path: '/invoices/:id/send',
    params: idParams,
    body: z.object({ channel: blank(z.enum(['email', 'whatsapp'])), to: optText(200), message: optText(2000) }),
    async handler({ db, actor, params, body, company }) {
      const inv = await getInvoice(db, params.id, company.today);
      if (inv.status === 'void' || inv.status === 'paid') throw conflict(`A ${inv.status} invoice cannot be sent`);
      const channel = body.channel ?? 'email';
      const to = body.to ?? (channel === 'email' ? inv.customer_email : inv.customer_phone);
      if (!to) throw badRequest(`No ${channel === 'email' ? 'email address' : 'phone number'} is recorded for this customer. Enter where to send the invoice.`);
      return requestAction(db, actor, {
        actionType: 'finance.send_invoice',
        title: `Send invoice ${inv.number} (${formatMoney(inv.total, company.currency)}) to ${inv.customer_name}`,
        summary: `Send invoice ${inv.number} for ${formatMoney(inv.total, company.currency)}, due ${inv.due_date}, to ${inv.customer_name} by ${channel} at ${to}.`,
        payload: { invoiceId: inv.id, channel, to, message: body.message },
        evidence: [{ kind: 'record', label: `Invoice ${inv.number}`, ref: `fin_invoices:${inv.id}`, verified: true }],
        benefits: ['The customer receives the invoice and can pay it.'],
        risks: ['The message is sent in the company name and cannot be recalled once delivered.'],
        relatedType: 'fin_invoice',
        relatedId: inv.id,
      });
    },
  });
  kit.route({
    method: 'POST',
    path: '/invoices/:id/mark-sent',
    params: idParams,
    async handler({ db, actor, params }) {
      const inv = await markInvoiceSent(db, params.id);
      await audit(db, actor, { action: 'finance.invoice.mark_sent', entityType: 'fin_invoice', entityId: inv.id, summary: `Invoice ${inv.number} marked as sent (delivered outside the system)` });
      return inv;
    },
  });
  kit.route({
    method: 'POST',
    path: '/invoices/:id/mark-paid',
    params: idParams,
    body: z.object({ paidDate: optDate, method: optText(40), accountId: blank(z.uuid()) }),
    async handler({ db, actor, params, body, company }) {
      const res = await markInvoicePaid(db, params.id, { paidDate: body.paidDate ?? company.today, method: body.method, accountId: body.accountId }, actor.userId);
      if (!res.duplicate) {
        await audit(db, actor, { action: 'finance.invoice.paid', entityType: 'fin_invoice', entityId: params.id, summary: `Invoice ${res.invoice.number} recorded as paid: ${formatMoney(res.invoice.total, company.currency)} posted to the ledger` });
      }
      return { invoice: res.invoice, transactionId: res.transactionId, duplicate: res.duplicate };
    },
  });
  kit.route({
    method: 'POST',
    path: '/invoices/:id/void',
    params: idParams,
    async handler({ db, actor, params }) {
      const inv = await voidInvoice(db, params.id);
      await audit(db, actor, { action: 'finance.invoice.void', entityType: 'fin_invoice', entityId: inv.id, summary: `Voided invoice ${inv.number}` });
      return inv;
    },
  });

  // ---------------- bills ----------------
  kit.route({
    method: 'GET',
    path: '/bills',
    query: z.object({ status: blank(z.enum(['unpaid', 'pending_approval', 'payment_approved', 'paid', 'void'])) }),
    handler: ({ db, query, company }) => listBills(db, company.today, query),
  });
  kit.route({
    method: 'POST',
    path: '/bills',
    body: z.object({
      vendorName: z.string().min(1).max(200),
      billNumber: optText(80),
      billDate: optDate,
      dueDate: isoDate,
      amount: money,
      taxAmount: optMoney,
      category: optText(80),
      pnlClass: blank(z.enum(PNL_CLASSES)),
      description: optText(500),
    }),
    async handler({ db, actor, body, company }) {
      const bill = await createBill(db, { ...body, billDate: body.billDate ?? company.today }, actor.userId);
      await audit(db, actor, { action: 'finance.bill.create', entityType: 'fin_bill', entityId: bill.id, summary: `Recorded bill from ${bill.vendor_name}: ${formatMoney(bill.amount, company.currency)} due ${bill.due_date}` });
      return bill;
    },
  });
  kit.route({ method: 'GET', path: '/bills/:id', params: idParams, handler: ({ db, params }) => getBill(db, params.id) });
  kit.route({
    method: 'POST',
    path: '/bills/:id/void',
    params: idParams,
    async handler({ db, actor, params }) {
      const bill = await voidBill(db, params.id);
      await audit(db, actor, { action: 'finance.bill.void', entityType: 'fin_bill', entityId: bill.id, summary: `Voided bill from ${bill.vendor_name}` });
      return bill;
    },
  });
  // Paying a bill is consequential → payment approval queue.
  kit.route({
    method: 'POST',
    path: '/bills/:id/request-payment',
    params: idParams,
    body: z.object({ method: optText(40), accountId: blank(z.uuid()), note: optText(300) }),
    async handler({ db, actor, params, body, company }) {
      const bill = await getBill(db, params.id);
      if (bill.status !== 'unpaid') throw conflict(`A payment cannot be requested for a bill that is ${bill.status.replace('_', ' ')}`);
      if (body.accountId && !(await db.maybeOne('SELECT 1 FROM fin_accounts WHERE id = $1', [body.accountId]))) throw notFound('Account');
      const cash = await cashPosition(db, company.today);
      const budget = (await budgetStatus(db, company.today.slice(0, 7))).find((b) => b.category.toLowerCase() === String(bill.category).toLowerCase());
      const res = await requestAction(db, actor, {
        actionType: 'finance.make_payment',
        title: `Pay ${bill.vendor_name} ${formatMoney(bill.amount, company.currency)}${bill.bill_number ? ` (bill ${bill.bill_number})` : ''}`,
        summary: [
          `Pay the bill from ${bill.vendor_name} for ${formatMoney(bill.amount, company.currency)} (${bill.category}), due ${bill.due_date}.`,
          bill.description,
          body.note,
          cash.known ? `Recorded cash balance: ${formatMoney(cash.cashBalance!, company.currency)}.` : 'The cash balance is not known (no accounts recorded).',
          budget ? `${budget.category} budget this month: ${formatMoney(budget.remaining, company.currency)} remaining of ${formatMoney(budget.budget, company.currency)}.` : '',
          'No bank integration is connected: after approval a person pays from the bank and confirms with the reference.',
        ]
          .filter(Boolean)
          .join('\n'),
        payload: { amount: bill.amount, payee: bill.vendor_name, category: bill.category, description: bill.description || `Bill ${bill.bill_number ?? ''} from ${bill.vendor_name}`.trim(), taxAmount: bill.tax_amount, pnlClass: bill.pnl_class, method: body.method, accountId: body.accountId, billId: bill.id },
        costEstimate: bill.amount,
        currency: company.currency,
        evidence: [{ kind: 'record', label: `Bill from ${bill.vendor_name} due ${bill.due_date}`, ref: `fin_bills:${bill.id}`, verified: true }, ...cash.evidence],
        benefits: ['The vendor is paid and the payable is cleared.'],
        risks: [bill.due_date < company.today ? 'This bill is already past its due date.' : `Cash reduces by ${formatMoney(bill.amount, company.currency)} once paid.`],
        relatedType: 'fin_bill',
        relatedId: bill.id,
      });
      if (!res.executed && res.approval.status === 'pending') await db.exec("UPDATE fin_bills SET status = 'pending_approval', payment_approval_id = $2 WHERE id = $1 AND status = 'unpaid'", [bill.id, res.approval.id]);
      return res;
    },
  });

  // ---------------- payment approval queue ----------------
  kit.route({ method: 'GET', path: '/payments', query: stageQuery, handler: ({ db, query }) => listPaymentQueue(db, query.stage) });
  kit.route({
    method: 'POST',
    path: '/payments',
    body: z.object({ payee: z.string().min(1).max(200), amount: money, category: optText(80), description: optText(500), taxAmount: optMoney, pnlClass: blank(z.enum(PNL_CLASSES)), method: optText(40), accountId: blank(z.uuid()) }),
    async handler({ db, actor, body, company }) {
      if (body.taxAmount !== undefined && body.taxAmount > body.amount) throw badRequest('Tax amount cannot exceed the payment amount');
      if (body.accountId && !(await db.maybeOne('SELECT 1 FROM fin_accounts WHERE id = $1', [body.accountId]))) throw notFound('Account');
      const cash = await cashPosition(db, company.today);
      return requestAction(db, actor, {
        actionType: 'finance.make_payment',
        title: `Pay ${body.payee} ${formatMoney(body.amount, company.currency)}`,
        summary: [
          `Pay ${formatMoney(body.amount, company.currency)} to ${body.payee}${body.category ? ` (${body.category})` : ''}.`,
          body.description,
          cash.known ? `Recorded cash balance: ${formatMoney(cash.cashBalance!, company.currency)}.` : 'The cash balance is not known (no accounts recorded).',
          'No bank integration is connected: after approval a person pays from the bank and confirms with the reference.',
        ]
          .filter(Boolean)
          .join('\n'),
        payload: { ...body, amount: round2(body.amount) },
        costEstimate: body.amount,
        currency: company.currency,
        evidence: cash.evidence,
        risks: [`Cash reduces by ${formatMoney(body.amount, company.currency)} once paid.`],
      });
    },
  });
  kit.route({
    method: 'POST',
    path: '/payments/:id/confirm',
    params: idParams,
    body: confirmInput,
    async handler({ db, actor, params, body, company }) {
      const p = await confirmPayment(db, params.id, { reference: body.reference, paidDate: body.date ?? company.today, method: body.method, accountId: body.accountId }, actor.userId);
      await audit(db, actor, { action: 'finance.payment.confirm', entityType: 'fin_payment', entityId: p.id, summary: `Confirmed payment of ${formatMoney(p.amount, company.currency)} to ${p.payee} (ref ${p.reference}, paid ${p.paid_date})`, data: { approvalId: p.approval_id } });
      return p;
    },
  });
  kit.route({
    method: 'POST',
    path: '/payments/:id/cancel',
    params: idParams,
    body: cancelInput,
    async handler({ db, actor, params, body, company }) {
      const p = await cancelPayment(db, params.id, body.reason, actor.userId);
      await audit(db, actor, { action: 'finance.payment.cancel', entityType: 'fin_payment', entityId: p.id, summary: `Approved payment of ${formatMoney(p.amount, company.currency)} to ${p.payee} was not made: ${body.reason}`, data: { approvalId: p.approval_id } });
      return p;
    },
  });

  // ---------------- refund approval queue ----------------
  kit.route({ method: 'GET', path: '/refunds', query: stageQuery, handler: ({ db, query }) => listRefundQueue(db, query.stage) });
  kit.route({
    method: 'POST',
    path: '/refunds',
    body: z.object({ amount: money, reason: z.string().min(3).max(500), customerName: optText(200), sourceType: optText(60), sourceId: optText(120), method: optText(40), taxAmount: optMoney, accountId: blank(z.uuid()), invoiceId: blank(z.uuid()) }),
    async handler({ db, actor, body, company }) {
      if (body.taxAmount !== undefined && body.taxAmount > body.amount) throw badRequest('Tax amount cannot exceed the refund amount');
      if (body.accountId && !(await db.maybeOne('SELECT 1 FROM fin_accounts WHERE id = $1', [body.accountId]))) throw notFound('Account');
      const evidence = [];
      let { customerName, sourceType, sourceId } = body;
      if (body.invoiceId) {
        const inv = await getInvoice(db, body.invoiceId, company.today);
        if (inv.status !== 'paid') throw conflict('Only a paid invoice can be refunded. Void an unpaid invoice instead.');
        if (body.amount > inv.total) throw badRequest(`The refund cannot exceed the invoice total of ${formatMoney(inv.total, company.currency)}`);
        customerName ??= inv.customer_name;
        sourceType = 'invoice';
        sourceId = inv.id;
        evidence.push({ kind: 'record' as const, label: `Paid invoice ${inv.number} (${formatMoney(inv.total, company.currency)})`, ref: `fin_invoices:${inv.id}`, verified: true });
      }
      return requestAction(db, actor, {
        actionType: 'finance.issue_refund',
        title: `Refund ${formatMoney(body.amount, company.currency)}${customerName ? ` to ${customerName}` : ''}`,
        summary: `Refund ${formatMoney(body.amount, company.currency)}${customerName ? ` to ${customerName}` : ''}. Reason: ${body.reason}\nNo payment-gateway integration is connected: after approval a person pays the refund and confirms with the reference.`,
        payload: { amount: round2(body.amount), reason: body.reason, customerName, sourceType, sourceId, method: body.method, taxAmount: body.taxAmount, accountId: body.accountId },
        costEstimate: body.amount,
        currency: company.currency,
        evidence,
        risks: [`Revenue and cash reduce by ${formatMoney(body.amount, company.currency)} once refunded.`],
        relatedType: sourceType,
        relatedId: sourceId,
      });
    },
  });
  kit.route({
    method: 'POST',
    path: '/refunds/:id/confirm',
    params: idParams,
    body: confirmInput,
    async handler({ db, actor, params, body, company }) {
      const r = await confirmRefund(db, params.id, { reference: body.reference, refundDate: body.date ?? company.today, method: body.method, accountId: body.accountId }, actor.userId);
      await audit(db, actor, { action: 'finance.refund.confirm', entityType: 'fin_refund', entityId: r.id, summary: `Confirmed refund of ${formatMoney(r.amount, company.currency)}${r.customer_name ? ` to ${r.customer_name}` : ''} (ref ${r.reference})`, data: { approvalId: r.approval_id } });
      return r;
    },
  });
  kit.route({
    method: 'POST',
    path: '/refunds/:id/cancel',
    params: idParams,
    body: cancelInput,
    async handler({ db, actor, params, body, company }) {
      const r = await cancelRefund(db, params.id, body.reason, actor.userId);
      await audit(db, actor, { action: 'finance.refund.cancel', entityType: 'fin_refund', entityId: r.id, summary: `Approved refund of ${formatMoney(r.amount, company.currency)} was not made: ${body.reason}`, data: { approvalId: r.approval_id } });
      return r;
    },
  });

  // ---------------- investments (register for ROI) ----------------
  kit.route({ method: 'GET', path: '/investments', handler: ({ db }) => listInvestments(db) });
  kit.route({
    method: 'POST',
    path: '/investments',
    body: z.object({ name: z.string().min(1).max(200), investedOn: optDate, amount: money, attributableRevenue: optMoney, attributableCosts: optMoney, notes: optText(500) }),
    async handler({ db, actor, body, company }) {
      const row = await db.insert('fin_investments', { name: body.name.trim(), invested_on: body.investedOn ?? company.today, amount: round2(body.amount), attributable_revenue: body.attributableRevenue ?? 0, attributable_costs: body.attributableCosts ?? 0, notes: body.notes ?? null, created_by: actor.userId });
      await audit(db, actor, { action: 'finance.investment.create', entityType: 'fin_investment', entityId: row.id, summary: `Recorded investment "${row.name}" of ${formatMoney(row.amount, company.currency)}` });
      return row;
    },
  });
  kit.route({
    method: 'PATCH',
    path: '/investments/:id',
    params: idParams,
    body: z.object({ name: blank(z.string().min(1).max(200)), attributableRevenue: optMoney, attributableCosts: optMoney, notes: optText(500) }),
    async handler({ db, actor, params, body }) {
      const row = await db.update('fin_investments', params.id, { name: body.name?.trim(), attributable_revenue: body.attributableRevenue, attributable_costs: body.attributableCosts, notes: body.notes });
      if (!row) throw notFound('Investment');
      await audit(db, actor, { action: 'finance.investment.update', entityType: 'fin_investment', entityId: row.id, summary: `Updated investment "${row.name}" (attributable revenue ${row.attributable_revenue}, costs ${row.attributable_costs})` });
      return row;
    },
  });
}
