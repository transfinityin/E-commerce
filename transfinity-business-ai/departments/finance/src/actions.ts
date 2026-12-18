import { z } from 'zod';
import { round2 } from '@transfinity/shared';
import { queueOutboundMessage, verifyOutboundMessages, type ActionHandler } from '@transfinity/approval-engine';
import { loadCompanyContext } from '@transfinity/ai-core';
import { getInvoice, invoiceText } from './billing';
import { assertAccount, cleanCategory, postTransaction, PNL_CLASSES } from './ledger';

/**
 * CONSEQUENTIAL FINANCE ACTIONS — executed only by the approval engine after a Founder decision.
 * No bank or payment-gateway integration exists: "make payment" and "issue refund" record the
 * Founder's authorisation and a provisional ledger entry; a person then pays from the bank and
 * confirms with the bank reference, which turns the entry into a verified fact.
 */
export const AWAITING_BANK_NOTE = 'Approved. No bank integration is connected: pay this from your bank, then confirm it in Finance with the bank reference.';

export const paymentPayload = z.object({
  amount: z.number().positive().max(1e11),
  payee: z.string().min(1).max(200),
  category: z.string().max(80).optional(),
  description: z.string().max(500).optional(),
  taxAmount: z.number().nonnegative().optional(),
  pnlClass: z.enum(PNL_CLASSES).optional(),
  method: z.string().max(40).optional(),
  accountId: z.uuid().optional(),
  billId: z.uuid().optional(),
  sourceType: z.string().max(60).optional(),
  sourceId: z.string().max(120).optional(),
});
export type PaymentPayload = z.infer<typeof paymentPayload>;

/** Shape other departments use when they propose a refund. */
export const refundPayload = z.object({
  amount: z.number().positive().max(1e11),
  reason: z.string().min(3).max(500),
  customerName: z.string().max(200).optional(),
  sourceType: z.string().max(60).optional(),
  sourceId: z.string().max(120).optional(),
  method: z.string().max(40).optional(),
  taxAmount: z.number().nonnegative().optional(),
  accountId: z.uuid().optional(),
});
export type RefundPayload = z.infer<typeof refundPayload>;

export const budgetPayload = z.object({
  category: z.string().min(1).max(80),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM'),
  amount: z.number().nonnegative().max(1e11),
  notes: z.string().max(300).optional(),
});
export type BudgetPayload = z.infer<typeof budgetPayload>;

export const sendInvoicePayload = z.object({
  invoiceId: z.uuid(),
  channel: z.enum(['email', 'whatsapp']),
  to: z.string().min(3).max(200),
  message: z.string().max(2000).optional(),
});
export type SendInvoicePayload = z.infer<typeof sendInvoicePayload>;

export const actions: ActionHandler[] = [
  {
    type: 'finance.make_payment',
    department: 'finance',
    title: 'Make a payment',
    description: 'Authorise paying a vendor, bill, tax or other payee. Recorded for a person to pay from the bank and confirm; no money is moved by the system.',
    riskLevel: 'high',
    payload: paymentPayload,
    amountOf: (p) => p.amount,
    async execute({ db, approval, payload }) {
      const company = await loadCompanyContext(db);
      await assertAccount(db, payload.accountId);
      let bill: any = null;
      if (payload.billId) {
        bill = await db.maybeOne<any>('SELECT * FROM fin_bills WHERE id = $1 FOR UPDATE', [payload.billId]);
        if (!bill) throw new Error('The bill this payment refers to no longer exists');
        if (!['unpaid', 'pending_approval'].includes(bill.status)) throw new Error(`The bill is already ${bill.status.replace('_', ' ')}`);
        if (bill.payment_approval_id && bill.payment_approval_id !== approval.id) throw new Error('Another payment request is already open for this bill');
        if (round2(bill.amount) !== round2(payload.amount)) throw new Error('The approved amount does not match the bill amount (part payments are not supported)');
      }
      const payment = await db.insert('fin_payments', {
        approval_id: approval.id,
        bill_id: bill?.id ?? null,
        payee: payload.payee,
        amount: round2(payload.amount),
        tax_amount: round2(payload.taxAmount ?? bill?.tax_amount ?? 0),
        category: cleanCategory(payload.category ?? bill?.category),
        pnl_class: payload.pnlClass ?? bill?.pnl_class ?? 'operating',
        description: payload.description ?? bill?.description ?? '',
        method: payload.method ?? null,
        account_id: payload.accountId ?? null,
        source_type: payload.sourceType ?? null,
        source_id: payload.sourceId ?? null,
      });
      // Provisional until a person confirms the bank payment; excluded from verified reports until then.
      const { transaction } = await postTransaction(db, {
        type: 'expense',
        date: company.today,
        amount: payment.amount,
        taxAmount: payment.tax_amount,
        category: payment.category,
        pnlClass: payment.pnl_class,
        description: `${payment.description || `Payment to ${payment.payee}`} — approved, awaiting bank payment confirmation`,
        counterparty: payment.payee,
        paymentMethod: payment.method,
        accountId: payment.account_id,
        sourceType: 'payment',
        sourceId: payment.id,
        verified: false,
      });
      await db.exec('UPDATE fin_payments SET transaction_id = $2 WHERE id = $1', [payment.id, transaction.id]);
      if (bill) await db.exec("UPDATE fin_bills SET status = 'payment_approved', payment_approval_id = $2 WHERE id = $1", [bill.id, approval.id]);
      return { paymentId: payment.id, transactionId: transaction.id, status: 'approved_awaiting_bank_payment', moneyMoved: false, note: AWAITING_BANK_NOTE };
    },
    async verify({ db, approval, result }) {
      const row = await db.maybeOne<any>(
        'SELECT p.id FROM fin_payments p JOIN fin_transactions t ON t.id = p.transaction_id WHERE p.id = $1 AND p.approval_id = $2',
        [result.paymentId, approval.id],
      );
      return {
        verified: Boolean(row),
        details: row ? 'The payment authorisation and its provisional expense are recorded. No money has moved yet: pay from the bank and confirm with the reference.' : 'The payment record was not found.',
      };
    },
    async onRejected({ db, approval, payload }) {
      if (payload.billId) await db.exec("UPDATE fin_bills SET status = 'unpaid', payment_approval_id = NULL WHERE id = $1 AND payment_approval_id = $2 AND status = 'pending_approval'", [payload.billId, approval.id]);
    },
  } satisfies ActionHandler<PaymentPayload>,

  {
    type: 'finance.issue_refund',
    department: 'finance',
    title: 'Issue a refund',
    description: 'Authorise refunding a customer. Recorded for a person to pay from the bank and confirm; no money is moved by the system.',
    riskLevel: 'high',
    payload: refundPayload,
    amountOf: (p) => p.amount,
    async execute({ db, approval, payload }) {
      const company = await loadCompanyContext(db);
      await assertAccount(db, payload.accountId);
      const refund = await db.insert('fin_refunds', {
        approval_id: approval.id,
        amount: round2(payload.amount),
        tax_amount: round2(payload.taxAmount ?? 0),
        reason: payload.reason,
        customer_name: payload.customerName ?? null,
        source_type: payload.sourceType ?? null,
        source_id: payload.sourceId ?? null,
        method: payload.method ?? null,
        account_id: payload.accountId ?? null,
      });
      // A refund reverses income: a negative income entry in the "Refunds" category.
      const { transaction } = await postTransaction(db, {
        type: 'income',
        date: company.today,
        amount: -refund.amount,
        taxAmount: -refund.tax_amount,
        category: 'Refunds',
        description: `Refund: ${refund.reason} — approved, awaiting bank payment confirmation`,
        counterparty: refund.customer_name,
        paymentMethod: refund.method,
        accountId: refund.account_id,
        sourceType: 'refund',
        sourceId: refund.id,
        verified: false,
      });
      await db.exec('UPDATE fin_refunds SET transaction_id = $2 WHERE id = $1', [refund.id, transaction.id]);
      return { refundId: refund.id, transactionId: transaction.id, status: 'approved_awaiting_bank_payment', moneyMoved: false, note: AWAITING_BANK_NOTE };
    },
    async verify({ db, approval, result }) {
      const row = await db.maybeOne<any>(
        'SELECT r.id FROM fin_refunds r JOIN fin_transactions t ON t.id = r.transaction_id WHERE r.id = $1 AND r.approval_id = $2 AND t.amount < 0',
        [result.refundId, approval.id],
      );
      return {
        verified: Boolean(row),
        details: row ? 'The refund authorisation and its provisional income reversal are recorded. No money has moved yet: pay from the bank and confirm with the reference.' : 'The refund record was not found.',
      };
    },
  } satisfies ActionHandler<RefundPayload>,

  {
    type: 'finance.set_budget',
    department: 'finance',
    title: 'Set or change a budget',
    description: 'Set the spending budget of one expense category for one month.',
    riskLevel: 'medium',
    payload: budgetPayload,
    amountOf: (p) => p.amount,
    async execute({ db, approval, payload }) {
      const month = `${payload.month}-01`;
      const category = cleanCategory(payload.category);
      const existing = await db.maybeOne<any>('SELECT id, amount FROM fin_budgets WHERE lower(category) = lower($1) AND month = $2', [category, month]);
      if (existing) {
        await db.exec('UPDATE fin_budgets SET amount = $2, notes = $3, approval_id = $4 WHERE id = $1', [existing.id, round2(payload.amount), payload.notes ?? null, approval.id]);
        return { budgetId: existing.id, category, month: payload.month, amount: round2(payload.amount), previousAmount: existing.amount };
      }
      const row = await db.insert('fin_budgets', { approval_id: approval.id, category, month, amount: round2(payload.amount), notes: payload.notes ?? null });
      return { budgetId: row.id, category, month: payload.month, amount: round2(payload.amount), previousAmount: null };
    },
    async verify({ db, approval, result }) {
      const row = await db.maybeOne<any>('SELECT amount FROM fin_budgets WHERE id = $1 AND approval_id = $2', [result.budgetId, approval.id]);
      return { verified: Boolean(row) && row.amount === result.amount, details: row ? `Budget for ${result.category} in ${result.month} is now ${row.amount}.` : 'The budget record was not found.' };
    },
  } satisfies ActionHandler<BudgetPayload>,

  {
    type: 'finance.send_invoice',
    department: 'finance',
    title: 'Send an invoice to a customer',
    description: 'Send one invoice to the customer by email or WhatsApp.',
    riskLevel: 'medium',
    payload: sendInvoicePayload,
    async execute({ db, approval, payload }) {
      const company = await loadCompanyContext(db);
      const inv = await getInvoice(db, payload.invoiceId, company.today).catch(() => null);
      if (!inv) throw new Error('The invoice no longer exists');
      if (inv.status === 'void') throw new Error('A void invoice cannot be sent');
      if (inv.status === 'paid') throw new Error('This invoice is already paid');
      const { messageId } = await queueOutboundMessage(db, approval, {
        channel: payload.channel,
        to: payload.to,
        toName: inv.customer_name,
        subject: `Invoice ${inv.number} from ${company.name}`,
        body: invoiceText(inv, company.name, company.currency, payload.message),
        relatedType: 'fin_invoice',
        relatedId: inv.id,
      });
      await db.exec("UPDATE fin_invoices SET status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END, sent_at = now(), sent_via = $2 WHERE id = $1", [inv.id, payload.channel]);
      return { messageId, invoiceId: inv.id, number: inv.number, channel: payload.channel, to: payload.to };
    },
    verify: ({ db, approval }) => verifyOutboundMessages(db, approval.id, 1),
  } satisfies ActionHandler<SendInvoicePayload>,
];
