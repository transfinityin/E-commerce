import { DEPARTMENTS, type DepartmentSnapshot, type EvidenceRef, type Language } from '@transfinity/shared';
import { notify, type TenantDb } from '@transfinity/database';
import { collectSnapshots, type CompanyContext } from '@transfinity/ai-core';

export interface Briefing {
  date: string;
  companyName: string;
  headline: string;
  metrics: { department: string; key: string; label: string; value: number | string; unit?: string; changePct?: number | null; verified: boolean }[];
  highlights: { department: string; text: string }[];
  insights: { id: string; department: string; severity: string; title: string; detail: string; recommendation: string | null }[];
  pendingApprovals: { id: string; title: string; department: string; riskLevel: string; createdAt: string }[];
  recommendations: string[];
  dataGaps: string[];
  evidence: EvidenceRef[];
  generatedAt: string;
}

const deptName = (id: string) => DEPARTMENTS.find((d) => d.id === id)?.short ?? id;

/** Compile the daily briefing strictly from recorded data. Anything missing is listed under dataGaps. */
export async function compileBriefing(db: TenantDb, company: CompanyContext): Promise<Briefing> {
  const disabled = new Set((await db.query<{ department_id: string }>('SELECT department_id FROM company_departments WHERE NOT enabled')).map((r) => r.department_id));
  const snapshots: DepartmentSnapshot[] = (await collectSnapshots(db, company)).filter((s) => !disabled.has(s.department));
  const insights = await db.query<any>(
    "SELECT id, department, severity, title, detail, recommendation FROM insights WHERE status = 'new' ORDER BY (severity = 'critical') DESC, (severity = 'warning') DESC, created_at DESC LIMIT 12",
  );
  const approvals = await db.query<any>("SELECT id, title, department, risk_level, created_at FROM approvals WHERE status = 'pending' ORDER BY created_at LIMIT 20");

  const metrics = snapshots.flatMap((s) => s.metrics.map((m) => ({ department: s.department, ...m })));
  const highlights = snapshots.flatMap((s) => s.highlights.map((text) => ({ department: s.department, text })));
  const dataGaps = [...new Set(snapshots.flatMap((s) => s.dataGaps))];
  const evidence = snapshots.flatMap((s) => s.evidence);
  const recommendations = [
    ...insights.filter((i) => i.recommendation).map((i) => `${deptName(i.department)}: ${i.recommendation}`),
    ...(approvals.length ? [`${approvals.length} request(s) are waiting for your Yes/No in the Approval Center.`] : []),
  ].slice(0, 8);

  const find = (key: string) => metrics.find((m) => m.key === key);
  const sales = find('revenue_today');
  const profit = find('profit_today');
  const parts: string[] = [];
  if (sales) parts.push(`Sales today: ${sales.value}${sales.unit ? ` ${sales.unit}` : ''}`);
  if (profit) parts.push(`profit today: ${profit.value}${profit.unit ? ` ${profit.unit}` : ''}`);
  parts.push(`${approvals.length} approval(s) pending`);
  const urgent = insights.filter((i) => i.severity === 'critical' || i.severity === 'warning').length;
  if (urgent) parts.push(`${urgent} issue(s) need attention`);

  return {
    date: company.today,
    companyName: company.name,
    headline: parts.join(' · '),
    metrics,
    highlights,
    insights: insights.map((i) => ({ id: i.id, department: i.department, severity: i.severity, title: i.title, detail: i.detail, recommendation: i.recommendation })),
    pendingApprovals: approvals.map((a) => ({ id: a.id, title: a.title, department: a.department, riskLevel: a.risk_level, createdAt: new Date(a.created_at).toISOString() })),
    recommendations,
    dataGaps,
    evidence,
    generatedAt: new Date().toISOString(),
  };
}

export function briefingText(b: Briefing, lang: Language): string {
  const lines: string[] = [];
  if (lang === 'ta') {
    lines.push(`${b.companyName} — ${b.date} தினசரி அறிக்கை`);
    lines.push(b.headline);
    if (b.highlights.length) lines.push('முக்கிய அம்சங்கள்:', ...b.highlights.slice(0, 8).map((h) => `• ${deptName(h.department)}: ${h.text}`));
    if (b.insights.length) lines.push('கவனிக்க வேண்டியவை:', ...b.insights.slice(0, 6).map((i) => `• ${i.title}`));
    if (b.recommendations.length) lines.push('பரிந்துரைகள்:', ...b.recommendations.map((r) => `• ${r}`));
    if (b.dataGaps.length) lines.push('கிடைக்காத தரவு:', ...b.dataGaps.slice(0, 6).map((g) => `• ${g}`));
  } else {
    lines.push(`Daily briefing for ${b.companyName} — ${b.date}`);
    lines.push(b.headline);
    if (b.highlights.length) lines.push('Highlights:', ...b.highlights.slice(0, 8).map((h) => `• ${deptName(h.department)}: ${h.text}`));
    if (b.insights.length) lines.push('Needs attention:', ...b.insights.slice(0, 6).map((i) => `• ${i.title} — ${i.detail}`));
    if (b.recommendations.length) lines.push('Recommended next steps:', ...b.recommendations.map((r) => `• ${r}`));
    if (b.dataGaps.length) lines.push('Data I do not have yet:', ...b.dataGaps.slice(0, 6).map((g) => `• ${g}`));
  }
  return lines.join('\n');
}

/** Generate (or refresh) today's briefing and store it. */
export async function generateBriefing(db: TenantDb, company: CompanyContext, opts: { notifyFounder?: boolean } = {}): Promise<Briefing> {
  const briefing = await compileBriefing(db, company);
  const summary = briefingText(briefing, company.language);
  const existing = await db.maybeOne('SELECT id FROM briefings WHERE briefing_date = $1', [briefing.date]);
  await db.exec(
    `INSERT INTO briefings (company_id, briefing_date, summary, data) VALUES ($1, $2, $3, $4)
     ON CONFLICT (company_id, briefing_date) DO UPDATE SET summary = EXCLUDED.summary, data = EXCLUDED.data, created_at = now()`,
    [db.companyId, briefing.date, summary, JSON.stringify(briefing)],
  );
  if (opts.notifyFounder && !existing) {
    await notify(db, { kind: 'briefing.ready', title: `Your daily briefing for ${briefing.date} is ready`, body: briefing.headline, link: '/app/reports' });
  }
  return briefing;
}

export async function getBriefing(db: TenantDb, date: string): Promise<Briefing | null> {
  const row = await db.maybeOne<{ data: Briefing }>('SELECT data FROM briefings WHERE briefing_date = $1', [date]);
  return row?.data ?? null;
}
