import { addDays } from '@transfinity/shared';
import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';
import { actions, analyzers, intents, requests, snapshot, tools } from './agent';
import { dailyComparison, hasSales, pipelineSummary, salesSummary, STALE_DEAL_DAYS, targetAttainment, topProducts } from './analysis';
import { routes } from './routes';
import { getSettings } from './service';
import { ui } from './ui';

/**
 * SALES
 * Price list, recorded sales (quick daily entry, bills with items, CSV import), deals
 * pipeline, monthly targets, quotations and record-based sales analysis. Recorded sales are
 * posted to Finance through the AI CEO orchestration layer; nothing here reads another
 * department's tables.
 */
export const salesDepartment: DepartmentModule = {
  id: 'sales',
  name: 'Sales',
  description: 'Price list, daily sales records, deals pipeline, targets, quotations and measured sales analysis.',
  features: [
    { name: 'Products and price list (add, edit details, CSV import)', status: 'working', note: 'Adding a product records its current price; later price or tax-rate changes go through Founder approval.' },
    { name: 'Price change with Founder approval and price history', status: 'working' },
    { name: 'Recording sales: quick daily total, bills with line items, CSV import (re-import safe)', status: 'working' },
    { name: 'Posting each recorded sale to Finance through the orchestration layer', status: 'working', note: 'When Finance is not installed or disabled the sale is kept, marked "unavailable" and can be re-posted later. Voiding a sale does not reverse the Finance entry automatically.' },
    { name: 'Deals pipeline (stages, value, expected close, next step, loss reason, activity log)', status: 'working' },
    { name: 'Assigning a deal to another team member with Founder approval', status: 'working' },
    { name: 'Monthly sales targets and attainment', status: 'working', note: 'The month-end projection is a straight-line estimate and is labelled as such.' },
    { name: 'Quotations with line items and validity', status: 'working' },
    { name: 'Sending a quotation by email / WhatsApp with Founder approval', status: 'partial', note: 'The message goes to the outbox after approval; delivery is simulated unless SMTP / WhatsApp credentials are configured. Plain text, no PDF.' },
    { name: 'Discount threshold: larger discounts and threshold changes need Founder approval', status: 'working', note: 'Applies to quotations. A discount on a sale that already happened is recorded as a fact.' },
    { name: 'Sales analysis from records: today vs yesterday / last week / 7-day average, measured change breakdown, top products, pipeline and win rate', status: 'working', note: 'States what changed in the records; it does not explain causes it has no data for (footfall, ad spend, stock-outs).' },
    { name: 'Proactive insights: week-over-week drop, target shortfall estimate, idle deals', status: 'working' },
    { name: 'Requests for other departments: record_sale, sales_summary, create_deal', status: 'working' },
    { name: 'Invoices, payment collection and receivables ageing', status: 'planned', note: 'Payment status is recorded per sale; invoicing and payments belong to Finance.' },
    { name: 'Point-of-sale / marketplace integrations', status: 'planned' },
  ],
  tools,
  intents,
  actions,
  analyzers,
  requests,
  snapshot,
  ui,
  routes,
  async dashboard(db, company) {
    const d = emptyDashboard('sales');
    const today = company.today;
    const from30 = addDays(today, -29);
    const [any, day, target, pipeline, month, products, settings] = [
      await hasSales(db),
      await dailyComparison(db, today),
      await targetAttainment(db, today),
      await pipelineSummary(db),
      await salesSummary(db, from30, today),
      await topProducts(db, from30, today, 8),
      await getSettings(db),
    ];
    d.kpis = [
      { key: 'today', label: 'Sales today', value: day.today, unit: company.currency, changePct: day.vsYesterdayPct, hint: `${day.todayCount} bill(s); change is against yesterday`, verified: true },
      { key: 'avg7', label: 'Average of previous 7 days', value: day.sevenDayAverage, unit: company.currency, hint: `${day.sevenDayRecordedDays} of 7 days have recorded sales`, verified: true },
      { key: 'month', label: `Sales in ${target.month}`, value: target.achieved, unit: company.currency, verified: true },
      { key: 'aov', label: 'Average bill value (30 days)', value: month.count ? Math.round((month.total / month.count) * 100) / 100 : 0, unit: company.currency, verified: true },
      { key: 'pipeline', label: 'Open pipeline value', value: pipeline.openValue, unit: company.currency, hint: `${pipeline.openCount} open deal(s)`, verified: true },
      { key: 'win_rate', label: 'Win rate (closed in 90 days)', value: pipeline.winRatePct ?? '—', unit: pipeline.winRatePct === null ? undefined : '%', hint: `${pipeline.closed90d.won} won, ${pipeline.closed90d.lost} lost`, verified: true },
    ];
    if (target.target) {
      d.kpis.push({ key: 'target', label: `Target attainment ${target.month}`, value: target.attainmentPct ?? 0, unit: '%', hint: `Target ${target.target}`, verified: true });
      d.kpis.push({ key: 'projection', label: 'Month-end projection (estimate)', value: target.projected, unit: company.currency, hint: 'Month-to-date daily rate extended to the full month', verified: false });
    }
    d.charts = [
      { key: 'daily', title: 'Recorded sales per day (last 30 days)', type: 'line', xKey: 'date', series: [{ key: 'total', label: 'Sales' }], data: month.byDay.map((r) => ({ date: r.date, total: r.total, count: r.count })), note: 'Days without a recorded sale are not shown.' },
      { key: 'channels', title: 'Sales by channel (last 30 days)', type: 'pie', xKey: 'channel', series: [{ key: 'total', label: 'Sales' }], data: month.byChannel.map((r) => ({ channel: r.channel, total: r.total })) },
      {
        key: 'products',
        title: 'Top products by revenue (last 30 days)',
        type: 'bar',
        xKey: 'name',
        series: [{ key: 'revenue', label: 'Revenue' }],
        data: products.products.map((p) => ({ name: p.name, revenue: p.revenue, qty: p.qty })),
        note: products.totalSales > 0 ? `Covers ${Math.round((products.itemisedSales / products.totalSales) * 100)}% of sales value (sales recorded with items).` : undefined,
      },
      { key: 'pipeline', title: 'Open pipeline by stage', type: 'bar', xKey: 'label', series: [{ key: 'value', label: 'Value' }, { key: 'count', label: 'Deals' }], data: pipeline.byStage.map((s) => ({ label: s.label, value: s.value, count: s.count })) },
    ];
    d.tables = [
      {
        key: 'recent',
        title: 'Latest recorded sales',
        columns: [
          { key: 'order_no', label: 'No.' },
          { key: 'sale_date', label: 'Date' },
          { key: 'channel', label: 'Channel' },
          { key: 'customer_name', label: 'Customer' },
          { key: 'total', label: 'Total' },
          { key: 'finance_status', label: 'Finance' },
        ],
        rows: await db.query("SELECT order_no, sale_date, channel, customer_name, total, finance_status FROM sales_orders WHERE status = 'recorded' ORDER BY sale_date DESC, created_at DESC LIMIT 10"),
        emptyText: 'No sales recorded yet.',
      },
      {
        key: 'stale',
        title: `Open deals with no activity for ${STALE_DEAL_DAYS}+ days`,
        columns: [
          { key: 'title', label: 'Deal' },
          { key: 'customer_name', label: 'Customer' },
          { key: 'stage', label: 'Stage' },
          { key: 'value', label: 'Value' },
          { key: 'owner_name', label: 'Owner' },
          { key: 'days_inactive', label: 'Days idle' },
        ],
        rows: pipeline.stale,
        emptyText: 'No idle deals.',
      },
    ];
    if (!any) d.notices.push({ level: 'warning', text: 'No sales are recorded yet. Use Sales → Daily sales entry, or import a CSV.' });
    const unposted = await db.one<{ n: number }>("SELECT count(*)::int AS n FROM sales_orders WHERE status = 'recorded' AND total > 0 AND finance_status IN ('unavailable', 'failed')");
    if (unposted.n > 0) d.notices.push({ level: 'warning', text: `${unposted.n} recorded sale(s) are not posted to Finance (Finance was unavailable). Open the sale and use "Post to Finance again".` });
    d.notices.push({ level: 'info', text: `Discounts above ${settings.discountThresholdPct}% on quotations need Founder approval. Figures are for business day ${today} (${company.timezone}).` });
    d.notices.push({ level: 'limitation', text: 'Quotations are sent as plain text through the outbox after approval; delivery is simulated unless SMTP / WhatsApp credentials are configured. The analysis reports what changed in recorded sales, not why.' });
    return d;
  },
};

export default salesDepartment;
