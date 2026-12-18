import { addDays, daysBetween, endOfMonth, pctChange, round2, startOfMonth } from '@transfinity/shared';
import type { TenantDb } from '@transfinity/database';
import { OPEN_STAGES, STAGE_LABEL, type DealStage } from './service';

/**
 * Sales analysis. Every figure is an SQL aggregate over this company's recorded sales and
 * deals; nothing is assumed. Projections are returned in separate, clearly named fields so
 * callers can label them as estimates.
 */

export interface Period {
  from: string;
  to: string;
}

export async function hasSales(db: TenantDb): Promise<boolean> {
  return Boolean(await db.maybeOne("SELECT 1 FROM sales_orders WHERE status = 'recorded' LIMIT 1"));
}

/** Shape agreed in the request catalogue (`sales:sales_summary`). */
export async function salesSummary(db: TenantDb, from: string, to: string) {
  const totals = await db.one<{ total: number; count: number }>(
    "SELECT coalesce(sum(total), 0) AS total, coalesce(sum(bill_count), 0)::int AS count FROM sales_orders WHERE status = 'recorded' AND sale_date BETWEEN $1 AND $2",
    [from, to],
  );
  const byDay = await db.query<{ date: string; total: number; count: number }>(
    "SELECT sale_date AS date, sum(total) AS total, sum(bill_count)::int AS count FROM sales_orders WHERE status = 'recorded' AND sale_date BETWEEN $1 AND $2 GROUP BY sale_date ORDER BY sale_date",
    [from, to],
  );
  const byChannel = await db.query<{ channel: string; total: number }>(
    "SELECT channel, sum(total) AS total FROM sales_orders WHERE status = 'recorded' AND sale_date BETWEEN $1 AND $2 GROUP BY channel ORDER BY sum(total) DESC",
    [from, to],
  );
  return { from, to, total: totals.total, count: totals.count, byDay, byChannel };
}

/** Today against yesterday, the same weekday last week and the average of the previous 7 days. */
export async function dailyComparison(db: TenantDb, today: string) {
  const r = await db.one<any>(
    `SELECT coalesce(sum(total) FILTER (WHERE sale_date = $1::date), 0) AS today,
            coalesce(sum(bill_count) FILTER (WHERE sale_date = $1::date), 0)::int AS today_count,
            coalesce(sum(total) FILTER (WHERE sale_date = $1::date - 1), 0) AS yesterday,
            coalesce(sum(bill_count) FILTER (WHERE sale_date = $1::date - 1), 0)::int AS yesterday_count,
            coalesce(sum(total) FILTER (WHERE sale_date = $1::date - 7), 0) AS last_week_day,
            coalesce(sum(total) FILTER (WHERE sale_date BETWEEN $1::date - 7 AND $1::date - 1), 0) AS prev7_total,
            count(DISTINCT sale_date) FILTER (WHERE sale_date BETWEEN $1::date - 7 AND $1::date - 1)::int AS prev7_days
     FROM sales_orders WHERE status = 'recorded' AND sale_date BETWEEN $1::date - 7 AND $1::date`,
    [today],
  );
  const avg7 = round2(r.prev7_total / 7);
  return {
    date: today,
    today: r.today as number,
    todayCount: r.today_count as number,
    yesterday: r.yesterday as number,
    yesterdayCount: r.yesterday_count as number,
    sameWeekdayLastWeek: r.last_week_day as number,
    sevenDayAverage: avg7,
    /** How many of the previous 7 days have any recorded sale (a low number means the average is thin). */
    sevenDayRecordedDays: r.prev7_days as number,
    vsYesterdayPct: pctChange(r.today, r.yesterday),
    vsLastWeekPct: pctChange(r.today, r.last_week_day),
    vsAveragePct: pctChange(r.today, avg7),
  };
}

export type ChangePeriod = 'day' | 'week' | 'month' | 'last7_complete';

export function resolvePeriods(kind: ChangePeriod, today: string): { current: Period; previous: Period; label: string; previousLabel: string } {
  if (kind === 'day') return { current: { from: today, to: today }, previous: { from: addDays(today, -1), to: addDays(today, -1) }, label: 'today', previousLabel: 'yesterday' };
  if (kind === 'month') {
    const start = startOfMonth(today);
    const prevStart = startOfMonth(addDays(start, -1));
    const span = daysBetween(start, today);
    const prevEndRaw = addDays(prevStart, span);
    const prevEnd = prevEndRaw > endOfMonth(prevStart) ? endOfMonth(prevStart) : prevEndRaw;
    return { current: { from: start, to: today }, previous: { from: prevStart, to: prevEnd }, label: 'this month so far', previousLabel: 'the same days of last month' };
  }
  const end = kind === 'last7_complete' ? addDays(today, -1) : today;
  return {
    current: { from: addDays(end, -6), to: end },
    previous: { from: addDays(end, -13), to: addDays(end, -7) },
    label: kind === 'last7_complete' ? 'the last 7 complete days' : 'the last 7 days',
    previousLabel: 'the 7 days before',
  };
}

export interface Contributor {
  dimension: 'orders' | 'order_value' | 'channel' | 'product';
  name: string;
  change: number;
}

/**
 * Measured decomposition of the change in recorded sales between two periods.
 *   total = orders x average order value, so
 *   change = (orders2 - orders1) x aov1  +  (aov2 - aov1) x orders2      (exact identity)
 * plus the change per channel and per product (product level only for itemised sales).
 * It states what the records show; it does not explain causes it has no data for.
 */
export async function analyzeChange(db: TenantDb, current: Period, previous: Period) {
  const t = await db.one<any>(
    `SELECT coalesce(sum(total) FILTER (WHERE sale_date BETWEEN $1 AND $2), 0) AS cur_total,
            coalesce(sum(bill_count) FILTER (WHERE sale_date BETWEEN $1 AND $2), 0)::int AS cur_count,
            count(DISTINCT sale_date) FILTER (WHERE sale_date BETWEEN $1 AND $2)::int AS cur_days,
            coalesce(sum(total) FILTER (WHERE sale_date BETWEEN $3 AND $4), 0) AS prev_total,
            coalesce(sum(bill_count) FILTER (WHERE sale_date BETWEEN $3 AND $4), 0)::int AS prev_count,
            count(DISTINCT sale_date) FILTER (WHERE sale_date BETWEEN $3 AND $4)::int AS prev_days
     FROM sales_orders WHERE status = 'recorded' AND (sale_date BETWEEN $1 AND $2 OR sale_date BETWEEN $3 AND $4)`,
    [current.from, current.to, previous.from, previous.to],
  );
  const byChannel = await db.query<{ name: string; current: number; previous: number; change: number }>(
    `SELECT channel AS name,
            coalesce(sum(total) FILTER (WHERE sale_date BETWEEN $1 AND $2), 0) AS current,
            coalesce(sum(total) FILTER (WHERE sale_date BETWEEN $3 AND $4), 0) AS previous,
            coalesce(sum(total) FILTER (WHERE sale_date BETWEEN $1 AND $2), 0) - coalesce(sum(total) FILTER (WHERE sale_date BETWEEN $3 AND $4), 0) AS change
     FROM sales_orders WHERE status = 'recorded' AND (sale_date BETWEEN $1 AND $2 OR sale_date BETWEEN $3 AND $4)
     GROUP BY channel ORDER BY 4`,
    [current.from, current.to, previous.from, previous.to],
  );
  const byProduct = await db.query<{ name: string; current: number; previous: number; change: number }>(
    `SELECT min(i.name) AS name,
            coalesce(sum(i.line_total) FILTER (WHERE o.sale_date BETWEEN $1 AND $2), 0) AS current,
            coalesce(sum(i.line_total) FILTER (WHERE o.sale_date BETWEEN $3 AND $4), 0) AS previous,
            coalesce(sum(i.line_total) FILTER (WHERE o.sale_date BETWEEN $1 AND $2), 0) - coalesce(sum(i.line_total) FILTER (WHERE o.sale_date BETWEEN $3 AND $4), 0) AS change
     FROM sales_order_items i JOIN sales_orders o ON o.id = i.order_id
     WHERE o.status = 'recorded' AND (o.sale_date BETWEEN $1 AND $2 OR o.sale_date BETWEEN $3 AND $4)
     GROUP BY lower(i.name) ORDER BY 4 LIMIT 50`,
    [current.from, current.to, previous.from, previous.to],
  );
  const itemised = await db.one<{ total: number }>(
    `SELECT coalesce(sum(i.line_total), 0) AS total FROM sales_order_items i JOIN sales_orders o ON o.id = i.order_id
     WHERE o.status = 'recorded' AND (o.sale_date BETWEEN $1 AND $2 OR o.sale_date BETWEEN $3 AND $4)`,
    [current.from, current.to, previous.from, previous.to],
  );

  const curAov = t.cur_count ? round2(t.cur_total / t.cur_count) : 0;
  const prevAov = t.prev_count ? round2(t.prev_total / t.prev_count) : 0;
  const change = round2(t.cur_total - t.prev_total);
  const orderCountEffect = round2((t.cur_count - t.prev_count) * (t.prev_count ? t.prev_total / t.prev_count : 0));
  const orderValueEffect = round2(change - orderCountEffect);

  const contributors: Contributor[] = [
    { dimension: 'orders', name: `number of bills (${t.prev_count} → ${t.cur_count})`, change: orderCountEffect },
    { dimension: 'order_value', name: `average bill value (${prevAov} → ${curAov})`, change: orderValueEffect },
    ...byChannel.map((c) => ({ dimension: 'channel' as const, name: c.name, change: round2(c.change) })),
    ...byProduct.map((p) => ({ dimension: 'product' as const, name: p.name, change: round2(p.change) })),
  ];
  const largestNegative = contributors.filter((c) => c.change < 0).sort((a, b) => a.change - b.change);

  const allSales = round2(t.cur_total + t.prev_total);
  const dataGaps: string[] = [];
  if (t.prev_count === 0) dataGaps.push(`No sales are recorded for the comparison period (${previous.from} to ${previous.to}), so there is nothing to compare against.`);
  if (t.cur_count === 0) dataGaps.push(`No sales are recorded for ${current.from} to ${current.to}. If sales happened, record them in Sales → Daily sales entry.`);
  if (allSales > 0 && itemised.total < allSales * 0.5) {
    dataGaps.push(`Only ${Math.round((itemised.total / allSales) * 100)}% of the sales value in these periods has product line items, so the product breakdown is partial. Record sales with items to see which products moved.`);
  }
  dataGaps.push(
    'The records show WHAT changed, not WHY. I have no data on store footfall / website visitors, advertising spend, stock-outs, competitor prices or local events for these periods. Record footfall, connect marketing spend and keep stock levels in Operations to explain causes.',
  );

  return {
    current: { ...current, total: t.cur_total as number, count: t.cur_count as number, averageOrderValue: curAov, daysWithSales: t.cur_days as number },
    previous: { ...previous, total: t.prev_total as number, count: t.prev_count as number, averageOrderValue: prevAov, daysWithSales: t.prev_days as number },
    change,
    changePct: pctChange(t.cur_total, t.prev_total),
    effects: { orderCount: orderCountEffect, averageOrderValue: orderValueEffect },
    byChannel: byChannel.map((c) => ({ ...c, change: round2(c.change) })),
    byProduct: byProduct.map((p) => ({ ...p, change: round2(p.change) })),
    largestNegative,
    dataGaps,
  };
}

export async function topProducts(db: TenantDb, from: string, to: string, limit = 10) {
  const rows = await db.query<{ name: string; qty: number; revenue: number; orders: number }>(
    `SELECT min(i.name) AS name, sum(i.qty) AS qty, sum(i.line_total) AS revenue, count(DISTINCT i.order_id)::int AS orders
     FROM sales_order_items i JOIN sales_orders o ON o.id = i.order_id
     WHERE o.status = 'recorded' AND o.sale_date BETWEEN $1 AND $2
     GROUP BY lower(i.name) ORDER BY sum(i.line_total) DESC LIMIT $3`,
    [from, to, limit],
  );
  const cover = await db.one<{ total: number; itemised: number }>(
    `SELECT coalesce(sum(o.total), 0) AS total,
            coalesce((SELECT sum(i.line_total) FROM sales_order_items i JOIN sales_orders o2 ON o2.id = i.order_id WHERE o2.status = 'recorded' AND o2.sale_date BETWEEN $1 AND $2), 0) AS itemised
     FROM sales_orders o WHERE o.status = 'recorded' AND o.sale_date BETWEEN $1 AND $2`,
    [from, to],
  );
  return { from, to, products: rows, totalSales: cover.total, itemisedSales: cover.itemised };
}

/** Target attainment for the month of `today`, with a straight-line projection (an estimate, not a record). */
export async function targetAttainment(db: TenantDb, today: string) {
  const month = startOfMonth(today);
  const end = endOfMonth(today);
  const row = await db.one<{ target: number | null; achieved: number; days_recorded: number }>(
    `SELECT (SELECT target_amount FROM sales_targets WHERE month = $1) AS target,
            coalesce(sum(total), 0) AS achieved, count(DISTINCT sale_date)::int AS days_recorded
     FROM sales_orders WHERE status = 'recorded' AND sale_date BETWEEN $1 AND $2`,
    [month, today],
  );
  const daysElapsed = daysBetween(month, today) + 1;
  const daysInMonth = daysBetween(month, end) + 1;
  const projected = round2((row.achieved / daysElapsed) * daysInMonth);
  return {
    month: month.slice(0, 7),
    target: row.target,
    achieved: row.achieved,
    attainmentPct: row.target ? round2((row.achieved / row.target) * 100) : null,
    daysElapsed,
    daysInMonth,
    daysWithSales: row.days_recorded,
    /** ESTIMATE: month-to-date daily rate extended to the full month. */
    projected,
    projectedPct: row.target ? round2((projected / row.target) * 100) : null,
    projectedShortfall: row.target ? round2(Math.max(0, row.target - projected)) : null,
    requiredPerDay: row.target && daysInMonth > daysElapsed ? round2(Math.max(0, row.target - row.achieved) / (daysInMonth - daysElapsed)) : null,
  };
}

export const STALE_DEAL_DAYS = 14;

export async function pipelineSummary(db: TenantDb) {
  const stages = await db.query<{ stage: DealStage; count: number; value: number }>(
    'SELECT stage, count(*)::int AS count, coalesce(sum(value), 0) AS value FROM sales_deals GROUP BY stage',
  );
  const closed = await db.one<{ won: number; lost: number; won_value: number }>(
    `SELECT count(*) FILTER (WHERE stage = 'won')::int AS won, count(*) FILTER (WHERE stage = 'lost')::int AS lost,
            coalesce(sum(value) FILTER (WHERE stage = 'won'), 0) AS won_value
     FROM sales_deals WHERE stage IN ('won', 'lost') AND closed_at > now() - interval '90 days'`,
  );
  const stale = await db.query<any>(
    `SELECT d.id, d.title, d.customer_name, d.stage, d.value, d.next_step, u.name AS owner_name, d.last_activity_at,
            floor(extract(epoch FROM now() - d.last_activity_at) / 86400)::int AS days_inactive
     FROM sales_deals d LEFT JOIN users u ON u.id = d.owner_id
     WHERE d.stage NOT IN ('won', 'lost') AND d.last_activity_at < now() - make_interval(days => $1::int)
     ORDER BY d.last_activity_at LIMIT 25`,
    [STALE_DEAL_DAYS],
  );
  const lossReasons = await db.query<{ reason: string; count: number }>(
    "SELECT loss_reason AS reason, count(*)::int AS count FROM sales_deals WHERE stage = 'lost' AND loss_reason IS NOT NULL AND closed_at > now() - interval '90 days' GROUP BY loss_reason ORDER BY count(*) DESC LIMIT 5",
  );
  const byStage = OPEN_STAGES.map((s) => {
    const r = stages.find((x) => x.stage === s);
    return { stage: s, label: STAGE_LABEL[s], count: r?.count ?? 0, value: r?.value ?? 0 };
  });
  const decided = closed.won + closed.lost;
  return {
    totalDeals: stages.reduce((n, s) => n + s.count, 0),
    openCount: byStage.reduce((n, s) => n + s.count, 0),
    openValue: round2(byStage.reduce((n, s) => n + s.value, 0)),
    byStage,
    closed90d: { won: closed.won, lost: closed.lost, wonValue: closed.won_value },
    /** Share of deals closed in the last 90 days that were won. null when nothing was closed. */
    winRatePct: decided ? round2((closed.won / decided) * 100) : null,
    stale,
    lossReasons,
  };
}
