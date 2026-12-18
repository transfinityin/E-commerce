import { addDays, badRequest, pctChange, round2, startOfMonth, type EvidenceRef } from '@transfinity/shared';
import type { TenantDb } from '@transfinity/database';
import { cashPosition, previousComparablePeriod, type DateRange } from './ledger';

/**
 * REPORTS — every figure is a SQL aggregate over verified, posted ledger rows.
 * Profit figures are net of recorded tax (tax collected is owed to the government, not earned);
 * cash figures use the full amounts that moved. Forecasts and scenarios are estimates (`verified: false`).
 */
const VERIFIED = "status = 'posted' AND verified";

export const ledgerEvidence = (from: string, to: string, what = 'Verified ledger entries'): EvidenceRef => ({
  kind: 'record',
  label: `${what} ${from === to ? `on ${from}` : `${from} to ${to}`}`,
  ref: `fin_transactions:${from}..${to}`,
  verified: true,
});

export interface CategoryTotal {
  type: 'income' | 'expense';
  category: string;
  pnlClass: string;
  total: number;
  tax: number;
  count: number;
}

export interface ProfitAndLoss {
  from: string;
  to: string;
  verified: true;
  revenue: number;
  refunds: number;
  directCosts: number;
  operatingExpenses: number;
  expenses: number;
  grossProfit: number;
  netProfit: number;
  marginPct: number | null;
  taxCollected: number;
  taxPaid: number;
  incomeCount: number;
  expenseCount: number;
  byCategory: CategoryTotal[];
  /** Cash movements that are not profit or loss (tax settlements, capital). */
  nonPnl: { inflow: number; outflow: number };
  /** Provisional entries excluded from every figure above. */
  unverified: { count: number; income: number; expense: number };
  dataGaps: string[];
  evidence: EvidenceRef[];
}

export async function profitAndLoss(db: TenantDb, range: { from: string; to: string }): Promise<ProfitAndLoss> {
  const rows = await db.query<any>(
    `SELECT type, category, pnl_class, sum(amount - tax_amount) AS total, sum(tax_amount) AS tax, sum(amount) AS gross, count(*)::int AS n,
            COALESCE(sum(amount - tax_amount) FILTER (WHERE amount < 0), 0) AS negative
     FROM fin_transactions WHERE ${VERIFIED} AND txn_date BETWEEN $1 AND $2
     GROUP BY type, category, pnl_class ORDER BY type, sum(amount - tax_amount) DESC`,
    [range.from, range.to],
  );
  const unv = await db.one<any>(
    `SELECT count(*)::int AS n, COALESCE(sum(amount) FILTER (WHERE type = 'income'), 0) AS income, COALESCE(sum(amount) FILTER (WHERE type = 'expense'), 0) AS expense
     FROM fin_transactions WHERE status = 'posted' AND NOT verified AND txn_date BETWEEN $1 AND $2`,
    [range.from, range.to],
  );
  const out: ProfitAndLoss = {
    from: range.from, to: range.to, verified: true,
    revenue: 0, refunds: 0, directCosts: 0, operatingExpenses: 0, expenses: 0, grossProfit: 0, netProfit: 0, marginPct: null,
    taxCollected: 0, taxPaid: 0, incomeCount: 0, expenseCount: 0, byCategory: [],
    nonPnl: { inflow: 0, outflow: 0 },
    unverified: { count: unv.n, income: round2(unv.income), expense: round2(unv.expense) },
    dataGaps: [],
    evidence: [ledgerEvidence(range.from, range.to)],
  };
  for (const r of rows) {
    if (r.pnl_class === 'non_pnl') {
      if (r.type === 'income') out.nonPnl.inflow += r.gross;
      else out.nonPnl.outflow += r.gross;
      continue;
    }
    out.byCategory.push({ type: r.type, category: r.category, pnlClass: r.pnl_class, total: round2(r.total), tax: round2(r.tax), count: r.n });
    if (r.type === 'income') {
      out.revenue += r.total;
      out.refunds += -r.negative;
      out.taxCollected += r.tax;
      out.incomeCount += r.n;
    } else {
      if (r.pnl_class === 'direct') out.directCosts += r.total;
      else out.operatingExpenses += r.total;
      out.taxPaid += r.tax;
      out.expenseCount += r.n;
    }
  }
  for (const k of ['revenue', 'refunds', 'directCosts', 'operatingExpenses', 'taxCollected', 'taxPaid'] as const) out[k] = round2(out[k]);
  out.nonPnl = { inflow: round2(out.nonPnl.inflow), outflow: round2(out.nonPnl.outflow) };
  out.expenses = round2(out.directCosts + out.operatingExpenses);
  out.grossProfit = round2(out.revenue - out.directCosts);
  out.netProfit = round2(out.revenue - out.expenses);
  out.marginPct = out.revenue > 0 ? round2((out.netProfit / out.revenue) * 100) : null;

  const span = range.from === range.to ? `on ${range.from}` : `between ${range.from} and ${range.to}`;
  if (out.incomeCount === 0 && out.expenseCount === 0) out.dataGaps.push(`No verified income or expenses are recorded ${span}. Record them in Finance → Transactions or import a CSV.`);
  else {
    if (out.incomeCount === 0) out.dataGaps.push(`No income is recorded ${span}, so revenue shows as zero. Record sales/income in Finance → Transactions.`);
    if (out.expenseCount === 0) out.dataGaps.push(`No expenses are recorded ${span}, so profit equals revenue. Record expenses in Finance → Transactions.`);
    else if (out.directCosts === 0 && out.revenue > 0) out.dataGaps.push('No expense is marked as a direct cost (cost of goods), so gross profit equals revenue. Mark purchase/production costs as "Direct cost".');
  }
  if (unv.n > 0) out.dataGaps.push(`${unv.n} provisional (unverified) entr${unv.n === 1 ? 'y is' : 'ies are'} excluded from these figures. Confirm or verify them in Finance → Transactions.`);
  return out;
}

export interface CashFlowRow {
  period: string;
  inflow: number;
  outflow: number;
  net: number;
}

export async function cashFlow(db: TenantDb, range: { from: string; to: string }, granularity: 'day' | 'month' = 'day') {
  const days = Math.round((Date.parse(`${range.to}T00:00:00Z`) - Date.parse(`${range.from}T00:00:00Z`)) / 86400000) + 1;
  if (granularity === 'day' && days > 366) throw badRequest('Daily cash flow is limited to 366 days. Use granularity=month for longer periods.');
  if (days > 3660) throw badRequest('The period is limited to 10 years.');
  const fmt = granularity === 'day' ? 'YYYY-MM-DD' : 'YYYY-MM';
  const rows = await db.query<any>(
    `WITH buckets AS (
       SELECT generate_series(date_trunc($3, $1::date::timestamp), $2::date::timestamp, ('1 ' || $3)::interval) AS start
     ), moves AS (
       SELECT date_trunc($3, txn_date::timestamp) AS start,
              sum(CASE WHEN (type = 'income') = (amount > 0) THEN abs(amount) ELSE 0 END) AS inflow,
              sum(CASE WHEN (type = 'income') = (amount > 0) THEN 0 ELSE abs(amount) END) AS outflow
       FROM fin_transactions WHERE ${VERIFIED} AND txn_date BETWEEN $1::date AND $2::date GROUP BY 1
     )
     SELECT to_char(b.start, '${fmt}') AS period, COALESCE(m.inflow, 0) AS inflow, COALESCE(m.outflow, 0) AS outflow, COALESCE(m.inflow, 0) - COALESCE(m.outflow, 0) AS net
     FROM buckets b LEFT JOIN moves m ON m.start = b.start ORDER BY b.start`,
    [range.from, range.to, granularity],
  );
  const items: CashFlowRow[] = rows.map((r) => ({ period: r.period, inflow: round2(r.inflow), outflow: round2(r.outflow), net: round2(r.net) }));
  const totals = await db.one<any>(
    `SELECT COALESCE(sum(CASE WHEN (type = 'income') = (amount > 0) THEN abs(amount) ELSE 0 END), 0) AS inflow,
            COALESCE(sum(CASE WHEN (type = 'income') = (amount > 0) THEN 0 ELSE abs(amount) END), 0) AS outflow, count(*)::int AS n
     FROM fin_transactions WHERE ${VERIFIED} AND txn_date BETWEEN $1 AND $2`,
    [range.from, range.to],
  );
  return {
    from: range.from,
    to: range.to,
    granularity,
    verified: true as const,
    inflow: round2(totals.inflow),
    outflow: round2(totals.outflow),
    net: round2(totals.inflow - totals.outflow),
    transactions: totals.n as number,
    items,
    dataGaps: totals.n === 0 ? [`No verified cash movements are recorded between ${range.from} and ${range.to}. Record income and expenses in Finance → Transactions.`] : [],
    evidence: [ledgerEvidence(range.from, range.to, 'Verified cash movements')],
  };
}

export interface ExpenseChange {
  category: string;
  current: number;
  previous: number;
  change: number;
  /** null when the category had no spending in the earlier period (it is new). */
  changePct: number | null;
  direction: 'up' | 'down' | 'same' | 'new';
}

export async function expenseComparison(db: TenantDb, current: DateRange, previous: DateRange = previousComparablePeriod(current)) {
  const rows = await db.query<any>(
    `SELECT category,
            COALESCE(sum(amount - tax_amount) FILTER (WHERE txn_date BETWEEN $1::date AND $2::date), 0) AS current,
            COALESCE(sum(amount - tax_amount) FILTER (WHERE txn_date BETWEEN $3::date AND $4::date), 0) AS previous
     FROM fin_transactions
     WHERE type = 'expense' AND pnl_class <> 'non_pnl' AND ${VERIFIED}
       AND (txn_date BETWEEN $1::date AND $2::date OR txn_date BETWEEN $3::date AND $4::date)
     GROUP BY category`,
    [current.from, current.to, previous.from, previous.to],
  );
  const items: ExpenseChange[] = rows.map((r) => {
    const change = round2(r.current - r.previous);
    return {
      category: r.category,
      current: round2(r.current),
      previous: round2(r.previous),
      change,
      changePct: pctChange(r.current, r.previous),
      direction: r.previous === 0 && r.current > 0 ? 'new' : change > 0 ? 'up' : change < 0 ? 'down' : 'same',
    };
  });
  items.sort((a, b) => b.change - a.change);
  const totalCurrent = round2(items.reduce((s, i) => s + i.current, 0));
  const totalPrevious = round2(items.reduce((s, i) => s + i.previous, 0));
  const dataGaps: string[] = [];
  if (totalCurrent === 0) dataGaps.push(`No expenses are recorded for ${current.from} to ${current.to}. Record them in Finance → Transactions.`);
  if (totalPrevious === 0) dataGaps.push(`No expenses are recorded for the comparison period ${previous.from} to ${previous.to}, so changes cannot be measured against it.`);
  return {
    current: { from: current.from, to: current.to, total: totalCurrent },
    previous: { from: previous.from, to: previous.to, total: totalPrevious },
    totalChange: round2(totalCurrent - totalPrevious),
    totalChangePct: pctChange(totalCurrent, totalPrevious),
    verified: true as const,
    items,
    increased: items.filter((i) => i.direction === 'up' || i.direction === 'new'),
    decreased: items.filter((i) => i.direction === 'down'),
    dataGaps,
    evidence: [ledgerEvidence(current.from, current.to, 'Verified expenses'), ledgerEvidence(previous.from, previous.to, 'Verified expenses')],
  };
}

// ------------------------------------------------------------ monthly series, forecast, scenario ------------------------------------------------------------

export interface MonthRow {
  month: string;
  revenue: number;
  expenses: number;
  profit: number;
  netCash: number;
  transactions: number;
}

/** One row per calendar month that has verified records, between two dates. */
export async function monthlySeries(db: TenantDb, from: string, to: string): Promise<MonthRow[]> {
  const rows = await db.query<any>(
    `SELECT to_char(date_trunc('month', txn_date::timestamp), 'YYYY-MM') AS month,
            COALESCE(sum(amount - tax_amount) FILTER (WHERE type = 'income' AND pnl_class <> 'non_pnl'), 0) AS revenue,
            COALESCE(sum(amount - tax_amount) FILTER (WHERE type = 'expense' AND pnl_class <> 'non_pnl'), 0) AS expenses,
            sum(CASE WHEN type = 'income' THEN amount ELSE -amount END) AS net_cash, count(*)::int AS n
     FROM fin_transactions WHERE ${VERIFIED} AND txn_date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`,
    [from, to],
  );
  return rows.map((r) => ({ month: r.month, revenue: round2(r.revenue), expenses: round2(r.expenses), profit: round2(r.revenue - r.expenses), netCash: round2(r.net_cash), transactions: r.n }));
}

/** Twelve rows (Jan–Dec) for the annual report; months without records are shown as zero and counted in `monthsWithRecords`. */
export async function annualReport(db: TenantDb, year: number) {
  const recorded = new Map((await monthlySeries(db, `${year}-01-01`, `${year}-12-31`)).map((m) => [m.month, m]));
  const items: MonthRow[] = Array.from({ length: 12 }, (_, i) => {
    const month = `${year}-${String(i + 1).padStart(2, '0')}`;
    return recorded.get(month) ?? { month, revenue: 0, expenses: 0, profit: 0, netCash: 0, transactions: 0 };
  });
  const sum = (k: 'revenue' | 'expenses' | 'profit') => round2(items.reduce((s, m) => s + m[k], 0));
  return {
    year,
    verified: true as const,
    revenue: sum('revenue'),
    expenses: sum('expenses'),
    profit: sum('profit'),
    monthsWithRecords: recorded.size,
    items,
    dataGaps: recorded.size === 0 ? [`No verified transactions are recorded in ${year}.`] : [],
    evidence: [ledgerEvidence(`${year}-01-01`, `${year}-12-31`)],
  };
}

function shiftMonth(month: string, n: number): string {
  const d = new Date(`${month}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
}
const monthIndex = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7));

/** Completed calendar months (the running month is excluded) that have verified records — newest last. */
export async function completedMonths(db: TenantDb, today: string, maxMonths = 12): Promise<MonthRow[]> {
  const thisMonth = startOfMonth(today);
  const from = `${shiftMonth(today.slice(0, 7), -maxMonths)}-01`;
  return monthlySeries(db, from, addDays(thisMonth, -1));
}

function linearFit(xs: number[], ys: number[]): { slope: number; intercept: number } {
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  const sxx = xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  const slope = sxx === 0 ? 0 : xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0) / sxx;
  return { slope, intercept: my - slope * mx };
}

export const MIN_FORECAST_MONTHS = 3;
const ESTIMATE_NOTE = 'This is an estimate projected from past recorded months, not a recorded fact. Actual results will differ.';

/**
 * Simple, explainable forecast: a 3-month moving average when there are 3–5 recorded months,
 * a straight-line trend when there are 6 or more. Refuses below 3 completed months of records.
 */
export async function forecast(db: TenantDb, today: string, horizon = 3) {
  const history = await completedMonths(db, today, 12);
  const evidence: EvidenceRef[] = history.length
    ? [{ kind: 'calculation', label: `Projection from ${history.length} recorded month(s): ${history[0].month} to ${history[history.length - 1].month}`, ref: `fin_transactions:${history[0].month}..${history[history.length - 1].month}`, verified: false, confidence: history.length >= 6 ? 'medium' : 'low' }]
    : [];
  if (history.length < MIN_FORECAST_MONTHS) {
    const reason = `A forecast needs at least ${MIN_FORECAST_MONTHS} completed months of recorded income and expenses; ${history.length} ${history.length === 1 ? 'is' : 'are'} available.`;
    return { ok: false as const, verified: false as const, reason, monthsAvailable: history.length, history, projections: [], dataGaps: [`${reason} Keep recording transactions, or import past months from CSV in Finance → Transactions.`], evidence };
  }
  const last3 = history.slice(-3);
  const avg = (k: 'revenue' | 'expenses') => round2(last3.reduce((s, m) => s + m[k], 0) / last3.length);
  const movingAverage = { revenue: avg('revenue'), expenses: avg('expenses'), profit: round2(avg('revenue') - avg('expenses')) };
  const base = monthIndex(history[0].month);
  const xs = history.map((m) => monthIndex(m.month) - base);
  const rev = linearFit(xs, history.map((m) => m.revenue));
  const exp = linearFit(xs, history.map((m) => m.expenses));
  const method: 'moving_average' | 'linear_trend' = history.length >= 6 ? 'linear_trend' : 'moving_average';
  const lastMonth = history[history.length - 1].month;
  const lastX = xs[xs.length - 1];
  const projections = Array.from({ length: Math.min(Math.max(horizon, 1), 12) }, (_, i) => {
    const x = lastX + i + 1;
    const revenue = method === 'linear_trend' ? Math.max(0, round2(rev.intercept + rev.slope * x)) : movingAverage.revenue;
    const expenses = method === 'linear_trend' ? Math.max(0, round2(exp.intercept + exp.slope * x)) : movingAverage.expenses;
    return { month: shiftMonth(lastMonth, i + 1), revenue, expenses, profit: round2(revenue - expenses), verified: false as const };
  });
  const dataGaps: string[] = [];
  const expected = monthIndex(lastMonth) - base + 1;
  if (expected > history.length) dataGaps.push(`${expected - history.length} month(s) between ${history[0].month} and ${lastMonth} have no records; the projection ignores them.`);
  return {
    ok: true as const,
    verified: false as const,
    method,
    methodNote:
      method === 'linear_trend'
        ? `Straight-line trend fitted to ${history.length} recorded months.`
        : `Average of the last ${last3.length} recorded months (a trend line needs at least 6 months).`,
    confidence: history.length >= 6 ? ('medium' as const) : ('low' as const),
    monthsAvailable: history.length,
    history,
    movingAverage,
    trend: { revenuePerMonth: round2(rev.slope), expensesPerMonth: round2(exp.slope) },
    projections,
    note: ESTIMATE_NOTE,
    dataGaps,
    evidence,
  };
}

export interface ScenarioInput {
  revenueChangePct?: number;
  expenseChangePct?: number;
  /** New fixed cost per month, e.g. the salary of a hire. */
  newMonthlyCost?: number;
  months?: number;
}

/** What-if on the average of the last (up to 3) completed months. An estimate, never a recorded fact. */
export async function simulateScenario(db: TenantDb, today: string, input: ScenarioInput) {
  const history = (await completedMonths(db, today, 12)).slice(-3);
  if (history.length === 0) {
    const reason = 'A scenario needs at least one completed month of recorded income and expenses as its baseline; none is available.';
    return { ok: false as const, verified: false as const, reason, monthsAvailable: 0, dataGaps: [`${reason} Record or import past transactions in Finance → Transactions.`], evidence: [] as EvidenceRef[] };
  }
  const avg = (k: 'revenue' | 'expenses' | 'netCash') => history.reduce((s, m) => s + m[k], 0) / history.length;
  const baseline = { revenue: round2(avg('revenue')), expenses: round2(avg('expenses')), profit: round2(avg('revenue') - avg('expenses')), netCash: round2(avg('netCash')) };
  const months = Math.min(Math.max(input.months ?? 6, 1), 36);
  const revenue = round2(baseline.revenue * (1 + (input.revenueChangePct ?? 0) / 100));
  const expenses = round2(baseline.expenses * (1 + (input.expenseChangePct ?? 0) / 100) + (input.newMonthlyCost ?? 0));
  const profit = round2(revenue - expenses);
  const cash = await cashPosition(db, today);
  // Cash effect of the scenario = baseline monthly cash movement shifted by the change in profit.
  const monthlyCash = round2(baseline.netCash + (profit - baseline.profit));
  const runwayMonths = cash.cashBalance !== null && monthlyCash < 0 ? round2(cash.cashBalance / -monthlyCash) : null;
  const dataGaps = [...cash.dataGaps];
  if (history.length < 3) dataGaps.push(`The baseline uses only ${history.length} completed month(s) of records, so this scenario has low confidence.`);
  return {
    ok: true as const,
    verified: false as const,
    confidence: history.length >= 3 ? ('medium' as const) : ('low' as const),
    monthsAvailable: history.length,
    baselineMonths: history.map((m) => m.month),
    assumptions: { revenueChangePct: input.revenueChangePct ?? 0, expenseChangePct: input.expenseChangePct ?? 0, newMonthlyCost: input.newMonthlyCost ?? 0, months },
    baseline,
    projected: { revenue, expenses, profit, monthlyCashMovement: monthlyCash },
    profitChange: round2(profit - baseline.profit),
    profitOverPeriod: round2(profit * months),
    cashBalance: cash.cashBalance,
    projectedCashAfterPeriod: cash.cashBalance !== null ? round2(cash.cashBalance + monthlyCash * months) : null,
    /** Months until cash runs out under this scenario; null when cash is not being used up or the balance is unknown. */
    runwayMonths,
    note: ESTIMATE_NOTE,
    dataGaps,
    evidence: [
      { kind: 'calculation', label: `Scenario on the average of recorded months ${history[0].month} to ${history[history.length - 1].month}`, ref: `fin_transactions:${history[0].month}..${history[history.length - 1].month}`, verified: false, confidence: history.length >= 3 ? 'medium' : 'low' },
    ] as EvidenceRef[],
  };
}

/** Months of cash left at the average monthly cash burn of the last (up to 3) completed recorded months. */
export async function cashRunway(db: TenantDb, today: string) {
  const cash = await cashPosition(db, today);
  const history = (await completedMonths(db, today, 3)).slice(-3);
  if (!cash.known || history.length === 0) return { known: false as const, cashBalance: cash.cashBalance, monthlyBurn: null, runwayMonths: null, basisMonths: history.map((m) => m.month) };
  const avgNet = history.reduce((s, m) => s + m.netCash, 0) / history.length;
  const monthlyBurn = avgNet < 0 ? round2(-avgNet) : 0;
  return {
    known: true as const,
    cashBalance: cash.cashBalance as number,
    monthlyBurn,
    runwayMonths: monthlyBurn > 0 ? round2(Math.max(cash.cashBalance as number, 0) / monthlyBurn) : null,
    basisMonths: history.map((m) => m.month),
  };
}

export interface RoiInput {
  investment: number;
  attributableRevenue: number;
  attributableCosts?: number;
  months?: number;
}

/** Plain ROI arithmetic on figures supplied by the caller. */
export function calculateRoi(input: RoiInput) {
  const costs = input.attributableCosts ?? 0;
  const netGain = round2(input.attributableRevenue - costs - input.investment);
  const monthlyReturn = input.months ? (input.attributableRevenue - costs) / input.months : null;
  return {
    investment: round2(input.investment),
    attributableRevenue: round2(input.attributableRevenue),
    attributableCosts: round2(costs),
    netGain,
    roiPct: round2((netGain / input.investment) * 100),
    paybackMonths: monthlyReturn && monthlyReturn > 0 ? round2(input.investment / monthlyReturn) : null,
    recovered: netGain >= 0,
    formula: 'ROI % = (attributable revenue − attributable costs − investment) ÷ investment × 100',
  };
}

// ------------------------------------------------------------ budgets & ageing ------------------------------------------------------------

export async function budgetStatus(db: TenantDb, month?: string | null): Promise<any[]> {
  return db.query(
    `SELECT b.id, b.category, to_char(b.month, 'YYYY-MM') AS month, b.amount AS budget, COALESCE(s.spent, 0) AS spent,
            b.amount - COALESCE(s.spent, 0) AS remaining,
            CASE WHEN b.amount > 0 THEN round(COALESCE(s.spent, 0) / b.amount * 100, 1) END AS used_pct,
            COALESCE(s.spent, 0) > b.amount AS over_budget, b.notes, b.approval_id, b.updated_at
     FROM fin_budgets b
     LEFT JOIN LATERAL (
       SELECT sum(t.amount - t.tax_amount) AS spent FROM fin_transactions t
       WHERE t.type = 'expense' AND t.status = 'posted' AND t.verified AND lower(t.category) = lower(b.category)
         AND t.txn_date >= b.month AND t.txn_date < (b.month + interval '1 month')
     ) s ON true
     WHERE ($1::date IS NULL OR b.month = $1::date)
     ORDER BY b.month DESC, b.category`,
    [month ? `${month.slice(0, 7)}-01` : null],
  );
}

const AGE_BUCKETS = ['not_due', '1_30', '31_60', '61_90', 'over_90'] as const;
const AGE_CASE = `CASE WHEN due_date >= $1::date THEN 'not_due' WHEN $1::date - due_date <= 30 THEN '1_30' WHEN $1::date - due_date <= 60 THEN '31_60' WHEN $1::date - due_date <= 90 THEN '61_90' ELSE 'over_90' END`;

function ageing(rows: any[]) {
  const map = new Map(rows.map((r) => [r.bucket, r]));
  const buckets = AGE_BUCKETS.map((b) => ({ bucket: b, count: (map.get(b)?.n ?? 0) as number, total: round2(map.get(b)?.total ?? 0) }));
  return {
    total: round2(buckets.reduce((s, b) => s + b.total, 0)),
    count: buckets.reduce((s, b) => s + b.count, 0),
    overdue: round2(buckets.filter((b) => b.bucket !== 'not_due').reduce((s, b) => s + b.total, 0)),
    overdueCount: buckets.filter((b) => b.bucket !== 'not_due').reduce((s, b) => s + b.count, 0),
    buckets,
  };
}

/** Receivables (sent, unpaid invoices) and payables (unpaid bills) by days past the due date. */
export async function ageingReport(db: TenantDb, today: string) {
  const rec = await db.query(`SELECT ${AGE_CASE} AS bucket, count(*)::int AS n, sum(total) AS total FROM fin_invoices WHERE status = 'sent' GROUP BY 1`, [today]);
  const pay = await db.query(`SELECT ${AGE_CASE} AS bucket, count(*)::int AS n, sum(amount) AS total FROM fin_bills WHERE status IN ('unpaid', 'pending_approval', 'payment_approved') GROUP BY 1`, [today]);
  return {
    asOf: today,
    verified: true as const,
    receivables: ageing(rec),
    payables: ageing(pay),
    evidence: [
      { kind: 'record', label: `Unpaid sent invoices as of ${today}`, ref: 'fin_invoices:status=sent', verified: true },
      { kind: 'record', label: `Unpaid bills as of ${today}`, ref: 'fin_bills:status=unpaid', verified: true },
    ] as EvidenceRef[],
  };
}
