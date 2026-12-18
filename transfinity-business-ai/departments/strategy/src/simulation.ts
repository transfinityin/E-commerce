import { addDays, badRequest, endOfMonth, notFound, round2, startOfMonth, type Actor, type EvidenceRef } from '@transfinity/shared';
import { audit, type TenantDb } from '@transfinity/database';
import { requestDepartment, type CompanyContext } from '@transfinity/ai-core';
import type { SimulationInput } from './schemas';

type Row = Record<string, any>;

export const HORIZONS = [3, 6, 12] as const;
export const SIMULATION_DISCLAIMER =
  'Scenario estimate, not a forecast: it applies your assumptions mechanically to the baseline and ignores seasonality, taxes, loan repayments and anything else not entered.';

export interface SimulationBaseline {
  monthlyRevenue: number;
  monthlyCost: number;
  startingCash: number;
  revenueSource: 'finance' | 'user';
  costSource: 'finance' | 'user';
  cashSource: 'finance' | 'user' | 'not_provided';
  /** The month the Finance figures cover (null when Finance supplied nothing). */
  financePeriod: { from: string; to: string } | null;
  financeStatus: 'used' | 'no_data' | 'unavailable';
}

export interface SimulationMonth {
  month: number;
  revenue: number;
  cost: number;
  profit: number;
  cumulativeCash: number;
}

export interface HorizonSummary {
  months: number;
  revenue: number;
  cost: number;
  profit: number;
  endingCash: number;
}

/** Pure projection: no I/O, so the arithmetic is easy to check. */
export function project(baseline: Pick<SimulationBaseline, 'monthlyRevenue' | 'monthlyCost' | 'startingCash'>, a: Pick<SimulationInput, 'revenueGrowthPct' | 'costChangePct' | 'oneOffInvestment' | 'newMonthlyCost'>) {
  const months: SimulationMonth[] = [];
  const runningCost = baseline.monthlyCost * (1 + a.costChangePct / 100) + a.newMonthlyCost;
  let cash = baseline.startingCash;
  for (let m = 1; m <= 12; m++) {
    const revenue = round2(baseline.monthlyRevenue * Math.pow(1 + a.revenueGrowthPct / 100, m));
    const cost = round2(runningCost + (m === 1 ? a.oneOffInvestment : 0));
    const profit = round2(revenue - cost);
    cash = round2(cash + profit);
    months.push({ month: m, revenue, cost, profit, cumulativeCash: cash });
  }
  const summary = Object.fromEntries(
    HORIZONS.map((h) => {
      const slice = months.slice(0, h);
      const sum = (k: 'revenue' | 'cost' | 'profit') => round2(slice.reduce((n, x) => n + x[k], 0));
      return [`h${h}`, { months: h, revenue: sum('revenue'), cost: sum('cost'), profit: sum('profit'), endingCash: slice[slice.length - 1].cumulativeCash } satisfies HorizonSummary];
    }),
  ) as Record<'h3' | 'h6' | 'h12', HorizonSummary>;
  const breakEven = months.find((x) => x.profit >= 0)?.month ?? null;
  return { months, summary, firstProfitableMonth: breakEven };
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Work out the monthly baseline. Finance is asked through the orchestration layer for the last
 * full calendar month; when it is not installed, switched off, fails, or has no figures for that
 * month, only the numbers the user typed are used — and the result says so.
 */
export async function resolveBaseline(db: TenantDb, company: CompanyContext, input: SimulationInput): Promise<{ baseline: SimulationBaseline; notes: string[]; evidence: EvidenceRef[] }> {
  const prevMonthEnd = addDays(startOfMonth(company.today), -1);
  const period = { from: startOfMonth(prevMonthEnd), to: endOfMonth(prevMonthEnd) };
  const res = await requestDepartment(db, { from: 'strategy', to: 'finance', type: 'financial_summary', payload: period, subject: 'Baseline for a scenario simulation' }, company);
  const notes: string[] = [];
  const evidence: EvidenceRef[] = [];

  const f = res.status === 'completed' ? res.response : null;
  const financeHasFigures = Boolean(f && isNum(f.revenue) && isNum(f.expenses) && (f.revenue !== 0 || f.expenses !== 0));
  let financeStatus: SimulationBaseline['financeStatus'] = 'used';
  let why: string | null = null;
  if (!financeHasFigures && res.status === 'completed') {
    financeStatus = 'no_data';
    why = `Finance has no recorded income or expenses for ${period.from} to ${period.to}.`;
  } else if (!financeHasFigures) {
    financeStatus = 'unavailable';
    why = `Finance could not supply a baseline (${res.error ?? res.status}).`;
  }
  if (why) notes.push(`${why} This simulation uses only the baseline numbers you entered.`);

  const revenue = input.baselineRevenue ?? (financeHasFigures ? (f!.revenue as number) : undefined);
  const cost = input.baselineCost ?? (financeHasFigures ? (f!.expenses as number) : undefined);
  if (revenue === undefined || cost === undefined) {
    throw badRequest(`${why} Enter the baseline monthly revenue and baseline monthly cost to run the simulation (or record last month's income and expenses in Finance).`);
  }
  const revenueSource = input.baselineRevenue !== undefined ? 'user' : 'finance';
  const costSource = input.baselineCost !== undefined ? 'user' : 'finance';
  const usesFinance = revenueSource === 'finance' || costSource === 'finance';
  if (financeHasFigures && !usesFinance) {
    financeStatus = 'no_data';
    notes.push(`You entered your own baseline; Finance records for ${period.from} to ${period.to} show revenue ${f!.revenue} and expenses ${f!.expenses}.`);
  }

  let startingCash = 0;
  let cashSource: SimulationBaseline['cashSource'] = 'not_provided';
  if (input.startingCash !== undefined) {
    startingCash = input.startingCash;
    cashSource = 'user';
  } else if (f && isNum(f.cashBalance)) {
    startingCash = f.cashBalance;
    cashSource = 'finance';
  } else notes.push('No starting cash balance is known, so "cumulative cash" shows the change in cash from today (starting at 0), not a bank balance.');

  if (usesFinance || cashSource === 'finance') {
    evidence.push(...res.evidence);
    evidence.push({ kind: 'record', label: `Finance summary ${period.from} to ${period.to} (via AI CEO orchestration)`, ref: `department_requests:${res.requestId}`, verified: true });
  }
  if (revenueSource === 'user' || costSource === 'user' || cashSource === 'user') {
    evidence.push({ kind: 'user_statement', label: 'Baseline numbers entered for this simulation', verified: false });
  }
  notes.push(SIMULATION_DISCLAIMER);
  return {
    baseline: { monthlyRevenue: revenue, monthlyCost: cost, startingCash, revenueSource, costSource, cashSource, financePeriod: usesFinance || cashSource === 'finance' ? period : null, financeStatus },
    notes,
    evidence,
  };
}

function shape(row: Row): Row {
  return {
    id: row.id,
    name: row.name,
    created_at: row.created_at,
    verified: false,
    label: 'estimate',
    assumptions: row.assumptions,
    baseline: row.baseline,
    summary: row.summary,
    firstProfitableMonth: row.summary.firstProfitableMonth ?? null,
    notes: row.notes,
    months: row.projection,
  };
}

export async function runSimulation(db: TenantDb, actor: Actor, company: CompanyContext, input: SimulationInput): Promise<Row & { evidence: EvidenceRef[] }> {
  const { baseline, notes, evidence } = await resolveBaseline(db, company, input);
  const assumptions = { revenueGrowthPct: input.revenueGrowthPct, costChangePct: input.costChangePct, oneOffInvestment: input.oneOffInvestment, newMonthlyCost: input.newMonthlyCost };
  const { months, summary, firstProfitableMonth } = project(baseline, assumptions);
  const row = await db.insert('strat_simulations', {
    name: input.name,
    assumptions,
    baseline,
    projection: months,
    summary: { ...summary, firstProfitableMonth },
    notes: JSON.stringify(notes),
    created_by: actor.kind === 'user' ? actor.userId : null,
  });
  await audit(db, actor, {
    action: 'strategy.simulation.created',
    entityType: 'strat_simulation',
    entityId: row.id,
    summary: `Scenario simulation "${row.name}" (estimate; baseline from ${baseline.revenueSource === 'finance' || baseline.costSource === 'finance' ? 'Finance records' : 'numbers entered by the user'})`,
  });
  evidence.push({ kind: 'calculation', label: `Scenario simulation "${row.name}" — estimate from stated assumptions`, ref: `strat_simulations:${row.id}`, verified: false, confidence: 'low' });
  return { ...shape(row), evidence };
}

/** Flat rows for the list screen (figures pulled out of the stored projection). */
export async function listSimulations(db: TenantDb, limit = 100): Promise<Row[]> {
  return db.query(
    `SELECT s.id, s.name, s.created_at, s.verified, 'estimate' AS label,
            (s.baseline->>'monthlyRevenue')::numeric AS baseline_revenue, (s.baseline->>'monthlyCost')::numeric AS baseline_cost,
            CASE WHEN s.baseline->>'revenueSource' = 'finance' AND s.baseline->>'costSource' = 'finance' THEN 'finance records'
                 WHEN s.baseline->>'revenueSource' = 'user' AND s.baseline->>'costSource' = 'user' THEN 'entered by user' ELSE 'mixed' END AS baseline_source,
            (s.assumptions->>'revenueGrowthPct')::numeric AS revenue_growth_pct, (s.assumptions->>'costChangePct')::numeric AS cost_change_pct,
            (s.assumptions->>'oneOffInvestment')::numeric AS one_off_investment, (s.assumptions->>'newMonthlyCost')::numeric AS new_monthly_cost,
            (s.summary->'h3'->>'profit')::numeric AS profit_3m, (s.summary->'h6'->>'profit')::numeric AS profit_6m, (s.summary->'h12'->>'profit')::numeric AS profit_12m,
            (s.summary->'h12'->>'endingCash')::numeric AS cash_12m, u.name AS created_by_name
     FROM strat_simulations s LEFT JOIN users u ON u.id = s.created_by ORDER BY s.created_at DESC LIMIT $1`,
    [Math.min(limit, 300)],
  );
}

export async function getSimulation(db: TenantDb, id: string): Promise<Row> {
  const row = await db.maybeOne('SELECT * FROM strat_simulations WHERE id = $1', [id]);
  if (!row) throw notFound('Simulation');
  return shape(row);
}

export async function latestSimulation(db: TenantDb): Promise<Row | null> {
  const row = await db.maybeOne('SELECT * FROM strat_simulations ORDER BY created_at DESC LIMIT 1');
  return row ? shape(row) : null;
}

export async function deleteSimulation(db: TenantDb, actor: Actor, id: string): Promise<void> {
  const row = await db.maybeOne('DELETE FROM strat_simulations WHERE id = $1 RETURNING name', [id]);
  if (!row) throw notFound('Simulation');
  await audit(db, actor, { action: 'strategy.simulation.deleted', entityType: 'strat_simulation', entityId: id, summary: `Scenario simulation deleted: ${row.name}` });
}
