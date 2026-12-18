import { z } from 'zod';
import { formatMoney } from '@transfinity/shared';
import type { AgentTool } from '@transfinity/ai-core';
import { listInvoices, listPaymentQueue, listRefundQueue } from './billing';
import { cashPosition, DATE_RE, PERIODS, PNL_CLASSES, postTransaction, resolvePeriod } from './ledger';
import { ageingReport, budgetStatus, calculateRoi, cashFlow, cashRunway, expenseComparison, forecast, profitAndLoss, simulateScenario } from './reports';

const date = z.string().regex(DATE_RE, 'Use YYYY-MM-DD');
const periodInput = {
  period: z.enum(PERIODS).optional().describe('Named period; ignored when from/to are given. Default this_month.'),
  from: date.optional(),
  to: date.optional(),
};

export const tools: AgentTool[] = [
  {
    name: 'finance.get_profit_loss',
    department: 'finance',
    kind: 'read',
    description: 'Profit and loss for a period from the verified ledger: revenue, direct costs, gross profit, operating expenses by category, net profit, tax collected/paid. Profit figures exclude recorded tax.',
    input: z.object(periodInput),
    async run(ctx, input) {
      const range = resolvePeriod(ctx.company.today, input);
      const pnl = await profitAndLoss(ctx.db, range);
      return {
        data: { ...pnl, label: range.label },
        summary: `Net profit ${formatMoney(pnl.netProfit, ctx.company.currency)} for ${range.label} (revenue ${formatMoney(pnl.revenue, ctx.company.currency)}, expenses ${formatMoney(pnl.expenses, ctx.company.currency)})`,
        evidence: pnl.evidence,
        dataGaps: pnl.dataGaps,
      };
    },
  },
  {
    name: 'finance.get_today_profit',
    department: 'finance',
    kind: 'read',
    description: "Today's income, expenses and profit from the verified ledger, with what is missing (for example no expenses recorded today).",
    input: z.object({}),
    async run(ctx) {
      const today = ctx.company.today;
      const pnl = await profitAndLoss(ctx.db, { from: today, to: today });
      return {
        data: { ...pnl, date: today },
        summary: `Profit today ${formatMoney(pnl.netProfit, ctx.company.currency)} (${pnl.incomeCount} income, ${pnl.expenseCount} expense entries)`,
        evidence: pnl.evidence,
        dataGaps: pnl.dataGaps,
      };
    },
  },
  {
    name: 'finance.get_cash_position',
    department: 'finance',
    kind: 'read',
    description: 'Cash balance by account (opening balances + verified ledger movements), this month\'s cash in/out, payments awaiting bank confirmation and the estimated cash runway.',
    input: z.object({}),
    async run(ctx) {
      const today = ctx.company.today;
      const position = await cashPosition(ctx.db, today);
      const month = await cashFlow(ctx.db, resolvePeriod(today, { period: 'this_month' }), 'day');
      const runway = await cashRunway(ctx.db, today);
      return {
        data: { ...position, monthToDate: { from: month.from, to: month.to, inflow: month.inflow, outflow: month.outflow, net: month.net, transactions: month.transactions }, runway: { ...runway, verified: false } },
        summary: position.known ? `Cash balance ${formatMoney(position.cashBalance!, ctx.company.currency)} across ${position.accounts.length} account(s)` : 'Cash balance unknown (no accounts recorded)',
        evidence: [...position.evidence, ...month.evidence],
        dataGaps: [...position.dataGaps, ...month.dataGaps],
      };
    },
  },
  {
    name: 'finance.get_cash_flow',
    department: 'finance',
    kind: 'read',
    description: 'Cash received and paid per day or month for a period, from the verified ledger.',
    input: z.object({ ...periodInput, granularity: z.enum(['day', 'month']).optional() }),
    async run(ctx, input) {
      const range = resolvePeriod(ctx.company.today, input);
      const flow = await cashFlow(ctx.db, range, input.granularity ?? 'day');
      return { data: flow, summary: `Cash in ${formatMoney(flow.inflow, ctx.company.currency)}, out ${formatMoney(flow.outflow, ctx.company.currency)}, net ${formatMoney(flow.net, ctx.company.currency)} for ${range.label}`, evidence: flow.evidence, dataGaps: flow.dataGaps };
    },
  },
  {
    name: 'finance.compare_expenses',
    department: 'finance',
    kind: 'read',
    description: 'Which expense categories went up or down: compares a period with the same number of days in the previous month (or the preceding period), with amounts and percentages.',
    input: z.object(periodInput),
    async run(ctx, input) {
      const cmp = await expenseComparison(ctx.db, resolvePeriod(ctx.company.today, input));
      return { data: cmp, summary: `${cmp.increased.length} expense categor${cmp.increased.length === 1 ? 'y' : 'ies'} increased, ${cmp.decreased.length} decreased`, evidence: cmp.evidence, dataGaps: cmp.dataGaps };
    },
  },
  {
    name: 'finance.get_overdue_invoices',
    department: 'finance',
    kind: 'read',
    description: 'Invoices that were sent, are unpaid and are past their due date, plus the total still to be collected.',
    input: z.object({}),
    async run(ctx) {
      const overdue = await listInvoices(ctx.db, ctx.company.today, { status: 'overdue' });
      const counts = await ctx.db.one<any>("SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'sent')::int AS open, COALESCE(sum(total) FILTER (WHERE status = 'sent'), 0) AS open_amount FROM fin_invoices");
      return {
        data: {
          overdue: overdue.map((i) => ({ id: i.id, number: i.number, customerName: i.customer_name, total: i.total, dueDate: i.due_date, daysOverdue: i.days_overdue })),
          overdueTotal: overdue.reduce((s, i) => s + i.total, 0),
          openInvoices: counts.open,
          openAmount: counts.open_amount,
          invoicesRecorded: counts.total,
        },
        summary: `${overdue.length} overdue invoice(s)`,
        evidence: [{ kind: 'record', label: `Sent, unpaid invoices past their due date as of ${ctx.company.today}`, ref: `fin_invoices:status=sent,due_date<${ctx.company.today}`, verified: true }],
        dataGaps: counts.total === 0 ? ['No invoices are recorded. Create them in Finance → Invoices.'] : [],
      };
    },
  },
  {
    name: 'finance.get_budget_status',
    department: 'finance',
    kind: 'read',
    description: 'Budget, amount spent and amount remaining per expense category for a month (default: the current month).',
    input: z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() }),
    async run(ctx, input) {
      const month = input.month ?? ctx.company.today.slice(0, 7);
      const rows = await budgetStatus(ctx.db, month);
      return {
        data: { month, budgets: rows.map((b) => ({ category: b.category, budget: b.budget, spent: b.spent, remaining: b.remaining, usedPct: b.used_pct, overBudget: b.over_budget })) },
        summary: `${rows.length} budget(s) for ${month}, ${rows.filter((b) => b.over_budget).length} over budget`,
        evidence: [{ kind: 'record', label: `Approved budgets and verified spending for ${month}`, ref: `fin_budgets:${month}`, verified: true }],
        dataGaps: rows.length === 0 ? [`No budgets are set for ${month}. Propose them in Finance → Budgets (each budget needs the Founder's approval).`] : [],
      };
    },
  },
  {
    name: 'finance.get_ageing',
    department: 'finance',
    kind: 'read',
    description: 'Receivables (unpaid invoices) and payables (unpaid bills) grouped by how many days they are past due.',
    input: z.object({}),
    async run(ctx) {
      const report = await ageingReport(ctx.db, ctx.company.today);
      return {
        data: report,
        summary: `Receivables ${formatMoney(report.receivables.total, ctx.company.currency)} (${formatMoney(report.receivables.overdue, ctx.company.currency)} overdue); payables ${formatMoney(report.payables.total, ctx.company.currency)}`,
        evidence: report.evidence,
        dataGaps: report.receivables.count + report.payables.count === 0 ? ['No unpaid invoices or bills are recorded.'] : [],
      };
    },
  },
  {
    name: 'finance.forecast',
    department: 'finance',
    kind: 'read',
    description: 'ESTIMATE of revenue, expenses and profit for the next months (moving average / straight-line trend over recorded months). Refuses when fewer than 3 completed months are recorded. Always present the result as an estimate.',
    input: z.object({ months: z.number().int().min(1).max(12).optional() }),
    async run(ctx, input) {
      const f = await forecast(ctx.db, ctx.company.today, input.months ?? 3);
      return { data: f, summary: f.ok ? `Estimate for ${f.projections.length} month(s) from ${f.monthsAvailable} recorded months (${f.method})` : `No forecast: ${f.reason}`, evidence: f.evidence, dataGaps: f.dataGaps };
    },
  },
  {
    name: 'finance.simulate_scenario',
    department: 'finance',
    kind: 'read',
    description: 'ESTIMATE of a what-if: revenue ±%, expenses ±%, a new fixed monthly cost such as a hire → projected monthly profit and cash runway. Based on the average of recorded months; always present it as an estimate.',
    input: z.object({
      revenueChangePct: z.number().min(-100).max(1000).optional(),
      expenseChangePct: z.number().min(-100).max(1000).optional(),
      newMonthlyCost: z.number().optional(),
      months: z.number().int().min(1).max(36).optional(),
    }),
    async run(ctx, input) {
      const s = await simulateScenario(ctx.db, ctx.company.today, input);
      return { data: s, summary: s.ok ? `Estimated monthly profit ${formatMoney(s.projected.profit, ctx.company.currency)} (baseline ${formatMoney(s.baseline.profit, ctx.company.currency)})` : `No scenario: ${s.reason}`, evidence: s.evidence, dataGaps: s.dataGaps };
    },
  },
  {
    name: 'finance.calculate_roi',
    department: 'finance',
    kind: 'read',
    description: 'Return on investment from figures you supply: investment, revenue attributable to it and optional attributable costs. A calculation on supplied numbers, not a ledger fact.',
    input: z.object({ investment: z.number().positive(), attributableRevenue: z.number().nonnegative(), attributableCosts: z.number().nonnegative().optional(), months: z.number().positive().optional() }),
    async run(_ctx, input) {
      const roi = calculateRoi(input);
      return {
        data: { ...roi, verified: false },
        summary: `ROI ${roi.roiPct}% (net gain ${roi.netGain})`,
        evidence: [{ kind: 'calculation', label: 'ROI calculated from supplied figures (not ledger records)', verified: false }],
      };
    },
  },
  {
    name: 'finance.get_approval_queues',
    department: 'finance',
    kind: 'read',
    description: 'Payments and refunds that are waiting for the Founder, or approved and waiting for a person to pay from the bank and confirm.',
    input: z.object({}),
    async run(ctx) {
      const open = (r: any) => r.stage === 'pending_approval' || r.stage === 'awaiting_bank_payment';
      const payments = (await listPaymentQueue(ctx.db)).filter(open);
      const refunds = (await listRefundQueue(ctx.db)).filter(open);
      const slim = (r: any) => ({ approvalId: r.approval_id, title: r.title, amount: r.amount, stage: r.stage, requestedAt: r.requested_at });
      return {
        data: { payments: payments.map(slim), refunds: refunds.map(slim) },
        summary: `${payments.length} payment(s) and ${refunds.length} refund(s) open`,
        evidence: [{ kind: 'record', label: 'Payment and refund approval queues', ref: 'approvals:action_type=finance.make_payment|finance.issue_refund', verified: true }],
      };
    },
  },
  {
    name: 'finance.record_transaction',
    department: 'finance',
    kind: 'draft',
    description: 'Write down an income or expense that the user states has already happened. It is saved as PROVISIONAL (unverified) until a person verifies it in Finance → Transactions. Never use it for amounts you estimated yourself.',
    input: z.object({
      type: z.enum(['income', 'expense']),
      amount: z.number().positive(),
      date: date.optional(),
      category: z.string().max(80).optional(),
      description: z.string().max(500),
      counterparty: z.string().max(200).optional(),
      taxAmount: z.number().nonnegative().optional(),
      pnlClass: z.enum(PNL_CLASSES).optional(),
    }),
    async run(ctx, input) {
      const { transaction } = await postTransaction(ctx.db, { ...input, date: input.date ?? ctx.company.today, sourceType: 'assistant', sourceId: `${ctx.runId}:${input.type}:${input.amount}:${input.description.slice(0, 40)}`, verified: false });
      return {
        data: { transactionId: transaction.id, verified: false },
        summary: `Provisional ${input.type} of ${formatMoney(input.amount, ctx.company.currency)} saved; it needs verification`,
        evidence: [{ kind: 'user_statement', label: `Provisional ${input.type} entry noted from the conversation`, ref: `fin_transactions:${transaction.id}`, verified: false }],
        dataGaps: ['The entry is provisional and is not counted in reports until someone verifies it in Finance → Transactions.'],
      };
    },
  },
  {
    name: 'finance.propose_payment',
    department: 'finance',
    kind: 'propose',
    description: 'Ask the Founder to approve a payment. Nothing is paid: after approval a person pays from the bank and confirms it.',
    input: z.object({ payee: z.string().min(1).max(200), amount: z.number().positive(), category: z.string().max(80).optional(), description: z.string().max(500), reason: z.string().min(5).max(500), billId: z.uuid().optional() }),
    async run(ctx, input) {
      const cash = await cashPosition(ctx.db, ctx.company.today);
      const approval = await ctx.propose({
        actionType: 'finance.make_payment',
        title: `Pay ${input.payee} ${formatMoney(input.amount, ctx.company.currency)}`,
        summary: `${input.reason}\n${input.description}\n${cash.known ? `Recorded cash balance: ${formatMoney(cash.cashBalance!, ctx.company.currency)}.` : 'The cash balance is not known (no accounts recorded).'}`,
        payload: { payee: input.payee, amount: input.amount, category: input.category, description: input.description, billId: input.billId },
        costEstimate: input.amount,
        currency: ctx.company.currency,
        evidence: cash.evidence,
        benefits: [input.reason],
        risks: [`Cash reduces by ${formatMoney(input.amount, ctx.company.currency)} once paid.`],
        relatedType: input.billId ? 'fin_bill' : undefined,
        relatedId: input.billId,
      });
      return { data: { approvalId: approval.id, status: approval.status }, summary: 'Payment approval requested from the Founder', proposals: [approval] };
    },
  },
  {
    name: 'finance.propose_refund',
    department: 'finance',
    kind: 'propose',
    description: 'Ask the Founder to approve refunding a customer. Nothing is refunded until the Founder approves and a person pays it.',
    input: z.object({ amount: z.number().positive(), reason: z.string().min(3).max(500), customerName: z.string().max(200).optional(), sourceType: z.string().max(60).optional(), sourceId: z.string().max(120).optional(), method: z.string().max(40).optional() }),
    async run(ctx, input) {
      const approval = await ctx.propose({
        actionType: 'finance.issue_refund',
        title: `Refund ${formatMoney(input.amount, ctx.company.currency)}${input.customerName ? ` to ${input.customerName}` : ''}`,
        summary: `Refund ${formatMoney(input.amount, ctx.company.currency)}${input.customerName ? ` to ${input.customerName}` : ''}. Reason: ${input.reason}`,
        payload: input,
        costEstimate: input.amount,
        currency: ctx.company.currency,
        risks: [`Revenue and cash reduce by ${formatMoney(input.amount, ctx.company.currency)} once refunded.`],
        relatedType: input.sourceType,
        relatedId: input.sourceId,
      });
      return { data: { approvalId: approval.id, status: approval.status }, summary: 'Refund approval requested from the Founder', proposals: [approval] };
    },
  },
  {
    name: 'finance.propose_budget',
    department: 'finance',
    kind: 'propose',
    description: 'Ask the Founder to set or change the monthly budget of an expense category.',
    input: z.object({ category: z.string().min(1).max(80), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(), amount: z.number().nonnegative(), reason: z.string().min(5).max(500) }),
    async run(ctx, input) {
      const month = input.month ?? ctx.company.today.slice(0, 7);
      const approval = await ctx.propose({
        actionType: 'finance.set_budget',
        title: `Set ${input.category} budget for ${month} to ${formatMoney(input.amount, ctx.company.currency)}`,
        summary: input.reason,
        payload: { category: input.category, month, amount: input.amount },
        currency: ctx.company.currency,
        benefits: [input.reason],
        risks: ['Budget alerts and budget checks for other departments will use the new amount.'],
      });
      return { data: { approvalId: approval.id, status: approval.status }, summary: 'Budget approval requested from the Founder', proposals: [approval] };
    },
  },
  {
    name: 'finance.propose_send_invoice',
    department: 'finance',
    kind: 'propose',
    description: 'Ask the Founder to approve sending an existing invoice to its customer by email or WhatsApp.',
    input: z.object({ invoiceId: z.uuid(), channel: z.enum(['email', 'whatsapp']).optional(), to: z.string().min(3).max(200).optional(), message: z.string().max(2000).optional() }),
    async run(ctx, input) {
      const inv = await ctx.db.maybeOne<any>('SELECT id, number, customer_name, customer_email, customer_phone, total, due_date, status FROM fin_invoices WHERE id = $1', [input.invoiceId]);
      if (!inv) return { data: null, summary: 'Invoice not found', dataGaps: ['That invoice does not exist in Finance → Invoices.'] };
      const channel = input.channel ?? 'email';
      const to = input.to ?? (channel === 'email' ? inv.customer_email : inv.customer_phone);
      if (!to || inv.status === 'void' || inv.status === 'paid') {
        return { data: null, summary: 'Invoice cannot be sent', dataGaps: [!to ? `No ${channel} contact is recorded for ${inv.customer_name}. Add it to the invoice first.` : `Invoice ${inv.number} is ${inv.status} and cannot be sent.`] };
      }
      const approval = await ctx.propose({
        actionType: 'finance.send_invoice',
        title: `Send invoice ${inv.number} (${formatMoney(inv.total, ctx.company.currency)}) to ${inv.customer_name}`,
        summary: `Send invoice ${inv.number} for ${formatMoney(inv.total, ctx.company.currency)}, due ${inv.due_date}, to ${inv.customer_name} by ${channel} at ${to}.`,
        payload: { invoiceId: inv.id, channel, to, message: input.message },
        evidence: [{ kind: 'record', label: `Invoice ${inv.number}`, ref: `fin_invoices:${inv.id}`, verified: true }],
        risks: ['The message is sent in the company name and cannot be recalled once delivered.'],
        relatedType: 'fin_invoice',
        relatedId: inv.id,
      });
      return { data: { approvalId: approval.id, status: approval.status }, summary: 'Approval to send the invoice requested from the Founder', proposals: [approval] };
    },
  },
];
