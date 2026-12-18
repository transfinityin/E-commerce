import { z } from 'zod';
import { addDays, formatMoney, pctChange, round2, startOfMonth, type DepartmentSnapshot, type EvidenceRef } from '@transfinity/shared';
import type { Analyzer, RequestHandler, SnapshotProvider } from '@transfinity/ai-core';
import { cashPosition, DATE_RE, postTransaction, previousComparablePeriod, resolvePeriod, type TxnType } from './ledger';
import { budgetStatus, cashRunway, expenseComparison, ledgerEvidence, profitAndLoss } from './reports';

export { tools } from './tools';
export { intents } from './intents';
export { actions } from './actions';

// ------------------------------------------------------------ orchestration requests ------------------------------------------------------------

const date = z.string().regex(DATE_RE, 'Use YYYY-MM-DD');

const recordPayload = z.object({
  amount: z.number().positive().max(1e11),
  date: date.optional(),
  category: z.string().min(1).max(80),
  description: z.string().max(500),
  sourceType: z.string().min(1).max(60),
  sourceId: z.string().min(1).max(120),
  taxAmount: z.number().nonnegative().optional(),
  counterparty: z.string().max(200).optional(),
  paymentMethod: z.string().max(40).optional(),
});

/** Another department reports money that was really received / spent. Idempotent on sourceType + sourceId. */
const record =
  (type: TxnType): RequestHandler =>
  async ({ db, company, from, payload }) => {
    const p = recordPayload.parse(payload);
    const { transaction, duplicate } = await postTransaction(db, { ...p, type, date: p.date ?? company.today, sourceType: p.sourceType, sourceId: p.sourceId, verified: true });
    return {
      response: { transactionId: transaction.id, duplicate },
      evidence: [{ kind: 'record', label: `Ledger ${type} entry posted for ${from} (${p.sourceType} ${p.sourceId})`, ref: `fin_transactions:${transaction.id}`, verified: true }],
    };
  };

const TAX_LEDGER_ROW_LIMIT = 2000;

export const requests: Record<string, RequestHandler> = {
  /** Can the company afford this? Answers only from recorded cash and approved budgets. */
  budget_check: async ({ db, company, payload }) => {
    const p = z.object({ amount: z.number().positive(), purpose: z.string().max(300), category: z.string().max(80).optional() }).parse(payload);
    const cash = await cashPosition(db, company.today);
    const month = company.today.slice(0, 7);
    const budget = p.category ? (await budgetStatus(db, month)).find((b) => b.category.toLowerCase() === p.category!.trim().toLowerCase()) : undefined;
    const budgetRemaining: number | null = budget ? round2(budget.remaining) : null;
    const known = cash.known || budgetRemaining !== null;
    const withinCash = cash.cashBalance === null ? null : p.amount <= cash.cashBalance;
    const withinBudget = budgetRemaining === null ? null : p.amount <= budgetRemaining;
    const affordable = !known ? null : withinCash !== false && withinBudget !== false;
    const m = (n: number) => formatMoney(n, company.currency);
    const basis = !known
      ? 'Unknown: no cash/bank account with an opening balance is recorded and no budget is set for this category.'
      : [
          cash.cashBalance === null ? 'Cash balance unknown (no accounts recorded).' : `Recorded cash balance ${m(cash.cashBalance)} ${withinCash ? 'covers' : 'does not cover'} ${m(p.amount)}.`,
          budgetRemaining === null ? (p.category ? `No ${month} budget is set for "${p.category}".` : 'No budget category was given.') : `${budget.category} budget for ${month}: ${m(budgetRemaining)} remaining of ${m(budget.budget)} — ${withinBudget ? 'within' : 'exceeds'} budget.`,
          cash.committedOutflow > 0 ? `${m(cash.committedOutflow)} of approved payments/refunds are not yet deducted.` : '',
        ]
          .filter(Boolean)
          .join(' ');
    return {
      response: { known, affordable, cashBalance: cash.cashBalance, budgetRemaining, basis },
      evidence: [...cash.evidence, ...(budget ? [{ kind: 'record', label: `${budget.category} budget for ${month}`, ref: `fin_budgets:${budget.id}`, verified: true } as EvidenceRef] : [])],
    };
  },
  record_income: record('income'),
  record_expense: record('expense'),
  financial_summary: async ({ db, company, payload }) => {
    const p = z.object({ from: date.optional(), to: date.optional() }).parse(payload);
    const range = resolvePeriod(company.today, p);
    const pnl = await profitAndLoss(db, range);
    const cash = await cashPosition(db, company.today);
    return {
      response: {
        from: range.from,
        to: range.to,
        revenue: pnl.revenue,
        expenses: pnl.expenses,
        profit: pnl.netProfit,
        cashBalance: cash.cashBalance,
        byCategory: pnl.byCategory.map((c) => ({ category: c.category, type: c.type, total: c.total })),
        taxCollected: pnl.taxCollected,
        taxPaid: pnl.taxPaid,
        basis: 'Verified ledger entries; revenue, expenses and profit exclude recorded tax.',
        dataGaps: [...pnl.dataGaps, ...cash.dataGaps],
      },
      evidence: [...pnl.evidence, ...cash.evidence],
    };
  },
  /** Sales and purchases with their recorded tax, for the tax department's working summaries. */
  tax_ledger: async ({ db, payload }) => {
    const p = z.object({ from: date, to: date }).parse(payload);
    const rows = (type: TxnType) =>
      db.query<any>(
        `SELECT id, txn_date AS date, amount, tax_amount AS "taxAmount", description, counterparty, category
         FROM fin_transactions
         WHERE type = $3 AND status = 'posted' AND verified AND pnl_class <> 'non_pnl' AND txn_date BETWEEN $1 AND $2
         ORDER BY txn_date, created_at LIMIT ${TAX_LEDGER_ROW_LIMIT}`,
        [p.from, p.to, type],
      );
    const totals = await db.query<any>(
      `SELECT type, count(*)::int AS count, COALESCE(sum(amount), 0) AS amount, COALESCE(sum(tax_amount), 0) AS "taxAmount", count(*) FILTER (WHERE tax_amount <> 0)::int AS "withTax"
       FROM fin_transactions WHERE status = 'posted' AND verified AND pnl_class <> 'non_pnl' AND txn_date BETWEEN $1 AND $2 GROUP BY type`,
      [p.from, p.to],
    );
    const total = (type: TxnType) => {
      const t = totals.find((r) => r.type === type);
      return { count: t?.count ?? 0, amount: round2(t?.amount ?? 0), taxAmount: round2(t?.taxAmount ?? 0), withTax: t?.withTax ?? 0 };
    };
    const sales = await rows('income');
    const purchases = await rows('expense');
    const t = { sales: total('income'), purchases: total('expense') };
    return {
      response: {
        sales,
        purchases,
        totals: t,
        truncated: t.sales.count > sales.length || t.purchases.count > purchases.length,
        basis: 'Verified ledger entries. amount includes tax; taxAmount is the tax recorded inside it.',
      },
      evidence: [ledgerEvidence(p.from, p.to, 'Verified ledger entries with recorded tax')],
    };
  },
};

// ------------------------------------------------------------ analyzers ------------------------------------------------------------

export const analyzers: Analyzer[] = [
  {
    id: 'finance.monthly_loss',
    department: 'finance',
    description: 'Flags a net loss in the current month and points to the expense categories behind it.',
    async run({ db, company }) {
      const range = resolvePeriod(company.today, { period: 'this_month' });
      const pnl = await profitAndLoss(db, range);
      if (pnl.incomeCount + pnl.expenseCount === 0 || pnl.netProfit >= 0) return [];
      const m = (n: number) => formatMoney(n, company.currency);
      const cmp = await expenseComparison(db, range);
      const top = pnl.byCategory.filter((c) => c.type === 'expense').slice(0, 3).map((c) => `${c.category} ${m(c.total)}`);
      const up = cmp.increased.slice(0, 3).map((i) => (i.direction === 'new' ? `${i.category} (new, ${m(i.current)})` : `${i.category} (+${i.changePct}%)`));
      return [
        {
          kind: 'monthly_loss',
          severity: 'critical',
          title: `Loss of ${m(-pnl.netProfit)} so far this month`,
          detail: `From ${range.from} to ${range.to} recorded revenue is ${m(pnl.revenue)} and expenses are ${m(pnl.expenses)}. Largest expenses: ${top.join(', ') || 'none recorded'}.${up.length ? ` Increased versus the same days last month: ${up.join(', ')}.` : ''}${pnl.incomeCount === 0 ? ' No income is recorded this month — check whether sales are missing from the ledger.' : ''}`,
          recommendation: up.length ? `Review ${cmp.increased[0].category} spending first, and confirm all income for the month is recorded.` : 'Confirm all income for the month is recorded, then review the largest expense categories.',
          evidence: [...pnl.evidence, ...cmp.evidence.slice(1)],
          dedupeKey: `finance-loss:${range.from.slice(0, 7)}`,
        },
      ];
    },
  },
  {
    id: 'finance.expense_spike',
    department: 'finance',
    description: 'Flags expense categories more than 25% above the same days of the previous month.',
    async run({ db, company }) {
      const range = resolvePeriod(company.today, { period: 'this_month' });
      const cmp = await expenseComparison(db, range);
      const m = (n: number) => formatMoney(n, company.currency);
      return cmp.increased
        .filter((i) => i.direction === 'up' && i.changePct !== null && i.changePct > 25)
        .slice(0, 5)
        .map((i) => ({
          kind: 'expense_increase',
          severity: 'warning' as const,
          title: `${i.category} spending is up ${i.changePct}%`,
          detail: `${i.category}: ${m(i.current)} from ${cmp.current.from} to ${cmp.current.to}, against ${m(i.previous)} from ${cmp.previous.from} to ${cmp.previous.to} (+${m(i.change)}).`,
          recommendation: `Check what drove the extra ${m(i.change)} in ${i.category}, and set a monthly budget for it if there is none.`,
          evidence: cmp.evidence,
          dedupeKey: `finance-expense-up:${i.category.toLowerCase()}:${range.from.slice(0, 7)}`,
        }));
    },
  },
  {
    id: 'finance.cash_runway',
    department: 'finance',
    description: 'Warns when recorded cash covers less than three months at the recent average burn.',
    async run({ db, company }) {
      const r = await cashRunway(db, company.today);
      if (!r.known || r.runwayMonths === null || r.runwayMonths >= 3) return [];
      const m = (n: number) => formatMoney(n, company.currency);
      return [
        {
          kind: 'cash_runway',
          severity: r.runwayMonths < 1 ? 'critical' : 'warning',
          title: `Cash may last only about ${r.runwayMonths} month(s)`,
          detail: `Estimate: the recorded cash balance is ${m(r.cashBalance)} and cash fell by an average of ${m(r.monthlyBurn!)} a month in ${r.basisMonths.join(', ')}. At that rate it lasts about ${r.runwayMonths} month(s). This is a projection from past months, not a recorded fact.`,
          recommendation: 'Collect overdue invoices, postpone non-essential spending, and run a scenario in Finance before committing to new fixed costs.',
          evidence: [
            { kind: 'record', label: `Cash balance as of ${company.today}`, ref: 'fin_accounts+fin_transactions', verified: true },
            { kind: 'calculation', label: `Average monthly cash burn over ${r.basisMonths.join(', ')}`, ref: `fin_transactions:${r.basisMonths[0]}..${r.basisMonths[r.basisMonths.length - 1]}`, verified: false, confidence: 'medium' },
          ],
          dedupeKey: `finance-runway:${company.today.slice(0, 7)}`,
        },
      ];
    },
  },
  {
    id: 'finance.budget_overrun',
    department: 'finance',
    description: 'Flags categories that have spent more than their approved budget this month.',
    async run({ db, company }) {
      const month = company.today.slice(0, 7);
      const m = (n: number) => formatMoney(n, company.currency);
      return (await budgetStatus(db, month))
        .filter((b) => b.over_budget)
        .map((b) => ({
          kind: 'budget_overrun',
          severity: 'warning' as const,
          title: `${b.category} is over budget by ${m(-b.remaining)}`,
          detail: `${b.category} spending in ${month} is ${m(b.spent)} against an approved budget of ${m(b.budget)}.`,
          recommendation: `Hold further ${b.category} spending this month, or ask the Founder to raise the budget.`,
          evidence: [
            { kind: 'record', label: `${b.category} budget for ${month}`, ref: `fin_budgets:${b.id}`, verified: true },
            ledgerEvidence(`${month}-01`, company.today, `Verified ${b.category} expenses`),
          ] as EvidenceRef[],
          dedupeKey: `finance-budget-over:${b.category.toLowerCase()}:${month}`,
        }));
    },
  },
  {
    id: 'finance.overdue_invoices',
    department: 'finance',
    description: 'Reminds about sent invoices that are unpaid past their due date.',
    async run({ db, company }) {
      const rows = await db.query<any>("SELECT id, number, customer_name, total, due_date, $1::date - due_date AS days FROM fin_invoices WHERE status = 'sent' AND due_date < $1::date ORDER BY due_date LIMIT 50", [company.today]);
      if (rows.length === 0) return [];
      const m = (n: number) => formatMoney(n, company.currency);
      const total = rows.reduce((s, r) => s + r.total, 0);
      const dow = (new Date(`${company.today}T00:00:00Z`).getUTCDay() + 6) % 7;
      return [
        {
          kind: 'overdue_invoices',
          severity: 'warning',
          title: `${rows.length} invoice(s) overdue, ${m(total)} to collect`,
          detail: `Oldest: ${rows[0].number} for ${rows[0].customer_name}, ${m(rows[0].total)}, ${rows[0].days} day(s) past its due date ${rows[0].due_date}.`,
          recommendation: 'Follow up with these customers. Sending a reminder is an external message and needs your approval.',
          evidence: [{ kind: 'record', label: `Sent invoices unpaid past due as of ${company.today}`, ref: `fin_invoices:${rows.slice(0, 10).map((r) => r.id).join(',')}`, verified: true }],
          dedupeKey: `finance-overdue-invoices:${addDays(company.today, -dow)}`,
        },
      ];
    },
  },
  {
    id: 'finance.unusual_transaction',
    department: 'finance',
    description: 'Flags a recent entry more than three times the 90-day average for its type.',
    async run({ db, company }) {
      const rows = await db.query<any>(
        `WITH base AS (
           SELECT type, avg(amount) AS avg_amount, count(*)::int AS n FROM fin_transactions
           WHERE status = 'posted' AND verified AND amount > 0 AND pnl_class <> 'non_pnl' AND txn_date >= $1::date - 97 AND txn_date < $1::date - 7 GROUP BY type
         )
         SELECT t.id, t.type, t.amount, t.txn_date, t.category, t.description, t.counterparty, b.avg_amount, b.n
         FROM fin_transactions t JOIN base b ON b.type = t.type
         WHERE t.status = 'posted' AND t.verified AND t.txn_date >= $1::date - 7 AND b.n >= 5 AND t.amount > 3 * b.avg_amount
         ORDER BY t.amount DESC LIMIT 5`,
        [company.today],
      );
      const m = (n: number) => formatMoney(n, company.currency);
      return rows.map((r) => ({
        kind: 'unusual_transaction',
        severity: r.type === 'expense' ? ('warning' as const) : ('info' as const),
        title: `Unusually large ${r.type}: ${m(r.amount)} (${r.category})`,
        detail: `${r.txn_date}: ${r.description || r.category}${r.counterparty ? ` — ${r.counterparty}` : ''}. This is ${round2(r.amount / r.avg_amount)} times the average ${r.type} entry of ${m(round2(r.avg_amount))} over the previous 90 days (${r.n} entries).`,
        recommendation: 'Confirm the entry is correct (amount, date and category) and not a duplicate or a typing mistake.',
        evidence: [{ kind: 'record', label: `Ledger entry of ${r.txn_date}`, ref: `fin_transactions:${r.id}`, verified: true }] as EvidenceRef[],
        dedupeKey: `finance-unusual:${r.id}`,
      }));
    },
  },
];

// ------------------------------------------------------------ snapshot ------------------------------------------------------------

export const snapshot: SnapshotProvider = async (db, company) => {
  const today = company.today;
  const cur = company.currency;
  const month = resolvePeriod(today, { period: 'this_month' });
  const prev = previousComparablePeriod(month);
  const [day, mtd, last, cash] = [await profitAndLoss(db, { from: today, to: today }), await profitAndLoss(db, month), await profitAndLoss(db, prev), await cashPosition(db, today)];
  const overdue = await db.one<any>("SELECT count(*)::int AS n, COALESCE(sum(total), 0) AS total FROM fin_invoices WHERE status = 'sent' AND due_date < $1::date", [today]);
  const pending = await db.one<any>("SELECT count(*)::int AS n FROM approvals WHERE status = 'pending' AND action_type IN ('finance.make_payment', 'finance.issue_refund')");
  const any = await db.one<any>("SELECT count(*)::int AS n FROM fin_transactions WHERE status = 'posted'");

  const snap: DepartmentSnapshot = { department: 'finance', metrics: [], highlights: [], dataGaps: [], evidence: [] };
  if (any.n === 0) {
    snap.dataGaps.push('No income or expenses are recorded yet. Record them in Finance → Transactions or import a CSV.');
    if (!cash.known) snap.dataGaps.push(...cash.dataGaps);
    return snap;
  }
  const hasToday = day.incomeCount + day.expenseCount > 0;
  if (hasToday) {
    snap.metrics.push({ key: 'profit_today', label: 'Profit today', value: day.netProfit, unit: cur, verified: true });
    snap.metrics.push({ key: 'income_today', label: 'Income recorded today', value: day.revenue, unit: cur, verified: true });
    snap.metrics.push({ key: 'expenses_today', label: 'Expenses recorded today', value: day.expenses, unit: cur, verified: true });
  } else snap.dataGaps.push(`No income or expenses are recorded for today (${today}), so today's profit is unknown. Record them in Finance → Transactions.`);
  if (hasToday && day.expenseCount === 0) snap.dataGaps.push('No expenses are recorded today, so the profit shown for today may be overstated.');
  snap.metrics.push({ key: 'profit_month', label: 'Net profit this month', value: mtd.netProfit, unit: cur, changePct: last.incomeCount + last.expenseCount > 0 ? pctChange(mtd.netProfit, last.netProfit) : null, verified: true });
  if (cash.known) snap.metrics.push({ key: 'cash_balance', label: 'Cash balance', value: cash.cashBalance!, unit: cur, verified: true });
  else snap.dataGaps.push(...cash.dataGaps);
  if (overdue.n > 0) snap.metrics.push({ key: 'overdue_invoices', label: 'Overdue invoices', value: overdue.total, unit: cur, verified: true });

  const m = (n: number) => formatMoney(n, cur);
  snap.highlights.push(`This month so far: revenue ${m(mtd.revenue)}, expenses ${m(mtd.expenses)}, ${mtd.netProfit < 0 ? `loss ${m(-mtd.netProfit)}` : `profit ${m(mtd.netProfit)}`}.`);
  if (overdue.n > 0) snap.highlights.push(`${overdue.n} invoice(s) worth ${m(overdue.total)} are overdue.`);
  if (pending.n > 0) snap.highlights.push(`${pending.n} payment/refund request(s) are waiting for your approval.`);
  if (mtd.unverified.count > 0) snap.dataGaps.push(`${mtd.unverified.count} provisional ledger entr${mtd.unverified.count === 1 ? 'y is' : 'ies are'} not counted until confirmed or verified.`);
  snap.evidence.push(ledgerEvidence(startOfMonth(today), today), ...(cash.known ? cash.evidence : []));
  return snap;
};
