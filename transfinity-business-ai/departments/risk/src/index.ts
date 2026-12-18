import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';
import { actions, analyzers, intents, requests, snapshot, tools } from './agent';
import { routes } from './routes';
import { HIGH_RISK_SCORE } from './schemas';
import { defectRateByMonth, getSettings, overview, topRisks } from './service';
import { ui } from './ui';

/**
 * Business Development, Quality & Risk.
 * Owns the risk register (other departments raise risks through the orchestration layer),
 * quality inspection records with corrective / preventive actions, and the partnership pipeline.
 */
export const riskDepartment: DepartmentModule = {
  id: 'risk',
  name: 'Business Development, Quality & Risk',
  description: 'Risk register with Founder-approved acceptance of high risks, quality inspections with defect rates and corrective actions, and the partnership / opportunity pipeline.',
  features: [
    { name: 'Risk register scored by likelihood × impact, with mitigation plans and review dates', status: 'working' },
    { name: 'Accepting a high risk only through Founder approval (enforced in the database)', status: 'working' },
    { name: 'Other departments raise risks through the orchestration layer (register_risk)', status: 'working' },
    { name: 'Quality inspection records and defect rate by period', status: 'working' },
    { name: 'Non-conformances with corrective / preventive action and effectiveness verification', status: 'working' },
    { name: 'Opportunity / partnership pipeline', status: 'working' },
    { name: 'Partner outreach messages through Founder approval', status: 'working', note: 'Delivery uses the configured channel adapter; without email / WhatsApp credentials messages stay in the local outbox as "simulated".' },
    { name: 'Daily analysis: unmitigated high risks, overdue reviews and corrective actions, defect rate, stale opportunities', status: 'working' },
    { name: 'Automatic import of inspection data from machines or third-party quality systems', status: 'planned' },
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
    const d = emptyDashboard('risk');
    const o = await overview(db, company.today);
    const settings = await getSettings(db);
    d.kpis = [
      { key: 'live_risks', label: 'Live risks', value: o.liveRisks, verified: true },
      { key: 'high_open', label: `High risks open (score ≥ ${HIGH_RISK_SCORE})`, value: o.highOpen, hint: o.highUnmitigated ? `${o.highUnmitigated} without a mitigation plan` : undefined, verified: true },
      { key: 'reviews_overdue', label: 'Risk reviews overdue', value: o.reviewsOverdue, verified: true },
      {
        key: 'defect_rate', label: 'Defect rate (last 30 days)', value: o.quality30d.defectRatePct ?? '—', unit: o.quality30d.defectRatePct === null ? undefined : '%',
        hint: o.quality30d.checks ? `${o.quality30d.defects} defect(s) in ${o.quality30d.sample} unit(s), ${o.quality30d.checks} check(s); alert above ${settings.defectThresholdPct}%` : 'No checks recorded in the last 30 days', verified: true,
      },
      { key: 'capa_overdue', label: 'Corrective actions overdue', value: o.capaOverdue, hint: `${o.openNcrs} non-conformance(s) open`, verified: true },
      { key: 'open_opportunities', label: 'Open opportunities', value: o.openOpportunities, hint: o.opportunitiesNeedingAttention ? `${o.opportunitiesNeedingAttention} need a next step or have gone quiet` : undefined, verified: true },
      { key: 'pipeline_value', label: 'Pipeline value (team estimates)', value: o.pipelineValue, unit: company.currency, verified: false },
    ];

    const byCategory = await db.query(
      `SELECT category, count(*)::int AS risks, count(*) FILTER (WHERE score >= ${HIGH_RISK_SCORE})::int AS high
       FROM risk_risks WHERE status <> 'closed' GROUP BY category ORDER BY risks DESC, category LIMIT 12`,
    );
    if (byCategory.length) d.charts.push({ key: 'risks_by_category', title: 'Live risks by category', type: 'bar', xKey: 'category', series: [{ key: 'risks', label: 'All' }, { key: 'high', label: `High (≥ ${HIGH_RISK_SCORE})` }], data: byCategory });

    const monthly = await defectRateByMonth(db, company.today, 6);
    if (monthly.length) d.charts.push({ key: 'defect_rate_by_month', title: 'Defect rate by month (%)', type: 'line', xKey: 'period', series: [{ key: 'defect_rate_pct', label: 'Defect rate %' }], data: monthly, note: 'Computed from inspection records: defects ÷ units inspected. Months without records are not shown.' });

    const byStage = await db.query("SELECT stage, count(*)::int AS opportunities FROM risk_opportunities GROUP BY stage ORDER BY opportunities DESC");
    if (byStage.length) d.charts.push({ key: 'opportunities_by_stage', title: 'Opportunities by stage', type: 'pie', xKey: 'stage', series: [{ key: 'opportunities', label: 'Opportunities' }], data: byStage });

    const { risks } = await topRisks(db, company.today, 8);
    d.tables.push({
      key: 'top_risks',
      title: 'Top risks',
      columns: [{ key: 'title', label: 'Risk' }, { key: 'category', label: 'Category' }, { key: 'score', label: 'Score' }, { key: 'status', label: 'Status' }, { key: 'owner', label: 'Owner' }, { key: 'review_date', label: 'Review' }],
      rows: risks.map((r) => ({ title: r.title, category: r.category, score: r.score, status: r.status, owner: r.owner, review_date: r.review_date })),
      emptyText: 'No risks recorded yet.',
    });
    // Likelihood × impact matrix: number of live risks in each cell.
    const matrix = await db.query(
      `SELECT l AS likelihood,
              count(r.id) FILTER (WHERE r.impact = 1)::int AS impact_1, count(r.id) FILTER (WHERE r.impact = 2)::int AS impact_2,
              count(r.id) FILTER (WHERE r.impact = 3)::int AS impact_3, count(r.id) FILTER (WHERE r.impact = 4)::int AS impact_4,
              count(r.id) FILTER (WHERE r.impact = 5)::int AS impact_5
       FROM generate_series(5, 1, -1) AS l LEFT JOIN risk_risks r ON r.likelihood = l AND r.status <> 'closed'
       GROUP BY l ORDER BY l DESC`,
    );
    if (o.liveRisks > 0) {
      d.tables.push({
        key: 'risk_matrix',
        title: 'Risk matrix (number of live risks)',
        columns: [{ key: 'likelihood', label: 'Likelihood ↓ / Impact →' }, { key: 'impact_1', label: '1' }, { key: 'impact_2', label: '2' }, { key: 'impact_3', label: '3' }, { key: 'impact_4', label: '4' }, { key: 'impact_5', label: '5' }],
        rows: matrix,
      });
    }
    d.notices.push({ level: 'info', text: `Quality alert: defect rate above ${settings.defectThresholdPct}% over the last 30 days, judged only when at least ${settings.defectMinSample} units were inspected.` });
    d.notices.push({ level: 'limitation', text: 'Opportunity values are estimates typed in by your team. Inspection figures are entered by hand; there is no automatic feed from machines or other quality systems.' });
    return d;
  },
};

export default riskDepartment;
