import { expireApprovals } from '@transfinity/approval-engine';
import { loadCompanyContext, runAnalyzers } from '@transfinity/ai-core';
import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';
import { actions, analyzers, intents, tools } from './agent';
import { generateBriefing } from './briefing';
import { routes } from './routes';

export * from './onboarding';
export * from './briefing';

/**
 * AI CEO / Executive Management.
 * Owns onboarding, the conversation with the Founder, the daily briefing, the
 * orchestration bus between departments and the daily analysis cycle.
 */
export const ceoDepartment: DepartmentModule = {
  id: 'ceo',
  name: 'AI CEO / Executive Management',
  description: 'Conversational onboarding, business analysis, department coordination, daily briefing and proactive recommendations.',
  features: [
    { name: 'Conversational onboarding with business-type specific questions (English/Tamil)', status: 'working' },
    { name: 'AI CEO conversation with evidence, data gaps and run trace', status: 'working' },
    { name: 'Built-in rules engine (no LLM needed)', status: 'working', note: 'Answers a fixed set of business questions from recorded data.' },
    { name: 'LLM reasoning via Ollama / Claude / OpenAI-compatible servers', status: 'partial', note: 'Adapters implemented and tested with a scripted model; not run against live model servers in this build.' },
    { name: 'Daily briefing and proactive insights', status: 'working' },
    { name: 'Department orchestration bus', status: 'working' },
    { name: 'Policy / Founder rule changes through approval', status: 'working' },
  ],
  tools,
  intents,
  actions,
  analyzers,
  jobs: {
    /** Daily cycle per company: expire stale requests, analyse, compile the briefing. */
    'ceo.daily_cycle': async ({ db }) => {
      const company = await loadCompanyContext(db);
      if (company.emergencyStop) return { skipped: 'emergency_stop' };
      const expired = await expireApprovals(db);
      const analysis = await runAnalyzers(db);
      const briefing = await generateBriefing(db, company, { notifyFounder: true });
      return { expired, analysis, briefingDate: briefing.date };
    },
  },
  async dashboard(db, company) {
    const d = emptyDashboard('ceo');
    const c = await db.one<any>(
      `SELECT (SELECT count(*)::int FROM approvals WHERE status = 'pending') AS pending,
              (SELECT count(*)::int FROM approvals WHERE status = 'executed' AND executed_at > now() - interval '30 days') AS executed_30d,
              (SELECT count(*)::int FROM approvals WHERE status = 'rejected' AND decided_at > now() - interval '30 days') AS rejected_30d,
              (SELECT count(*)::int FROM insights WHERE status = 'new') AS insights,
              (SELECT count(*)::int FROM agent_runs WHERE started_at > now() - interval '7 days') AS runs_7d,
              (SELECT count(*)::int FROM department_requests WHERE created_at > now() - interval '7 days') AS requests_7d`,
    );
    d.kpis = [
      { key: 'pending', label: 'Waiting for your approval', value: c.pending, verified: true },
      { key: 'executed', label: 'Approved actions executed (30 days)', value: c.executed_30d, verified: true },
      { key: 'rejected', label: 'Proposals you rejected (30 days)', value: c.rejected_30d, verified: true },
      { key: 'insights', label: 'Open insights', value: c.insights, verified: true },
      { key: 'runs', label: 'AI runs (7 days)', value: c.runs_7d, verified: true },
      { key: 'requests', label: 'Department hand-offs (7 days)', value: c.requests_7d, verified: true },
    ];
    d.tables = [
      {
        key: 'requests',
        title: 'Recent coordination between departments',
        columns: [
          { key: 'from_department', label: 'From' },
          { key: 'to_department', label: 'To' },
          { key: 'type', label: 'Request' },
          { key: 'status', label: 'Status' },
          { key: 'created_at', label: 'When' },
        ],
        rows: await db.query('SELECT from_department, to_department, type, status, created_at FROM department_requests ORDER BY created_at DESC LIMIT 10'),
        emptyText: 'No department hand-offs yet.',
      },
    ];
    d.notices.push({ level: 'info', text: `Business day: ${company.today} (${company.timezone}).` });
    return d;
  },
  routes,
};

export default ceoDepartment;
