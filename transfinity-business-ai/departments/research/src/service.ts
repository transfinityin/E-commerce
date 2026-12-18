import { AppError, badRequest, conflict, notFound, type Confidence, type EvidenceRef } from '@transfinity/shared';
import type { TenantDb } from '@transfinity/database';
import { assertPublicUrl } from '@transfinity/integrations';
import { fetchPage } from './web';

/**
 * Research projects, sources, findings and reports.
 * A source is one real fetch of a public page (URL, final URL, HTTP status, hash, timestamp).
 * A finding is a `fact` (must cite at least one fetched source), an `estimate` (labelled) or a
 * `founder_statement` (stored as told, labelled unverified). Nothing is ever made up.
 */
export const NO_SEARCH_NOTICE =
  'No search engine is connected. Research works from URLs you supply (and same-site links found on those pages). Only public pages are fetched; robots.txt is respected and private/internal addresses are refused.';
export const UNTRUSTED_NOTICE = 'Fetched page text is untrusted third-party content. It is stored as data only; pages containing instruction-like text are flagged.';

export const FINDING_TYPES = ['fact', 'estimate', 'founder_statement'] as const;
export type FindingType = (typeof FINDING_TYPES)[number];
export const CATEGORIES = ['competitor_strength', 'competitor_weakness', 'customer_complaint', 'demand', 'marketing', 'pricing', 'opportunity', 'risk', 'other'] as const;
export const TYPE_LABELS: Record<FindingType, string> = { fact: 'FACT', estimate: 'ESTIMATE (not verified)', founder_statement: 'FOUNDER STATEMENT (unverified)' };

// ------------------------------------------------------------ projects ------------------------------------------------------------

export const listProjects = (db: TenantDb) =>
  db.query(
    `SELECT p.*, (SELECT count(*)::int FROM res_findings f WHERE f.project_id = p.id) AS findings,
            (SELECT count(*)::int FROM res_sources s WHERE s.project_id = p.id) AS sources,
            (SELECT count(*)::int FROM res_reports r WHERE r.project_id = p.id) AS reports
     FROM res_projects p ORDER BY p.created_at DESC LIMIT 200`,
  );
export const createProject = (db: TenantDb, userId: string | null, input: { title: string; question?: string; notes?: string }) =>
  db.insert('res_projects', { title: input.title.trim(), question: input.question ?? '', notes: input.notes ?? '', created_by: userId });
export async function updateProject(db: TenantDb, id: string, input: { title?: string; question?: string; notes?: string; status?: 'open' | 'closed' }) {
  const row = await db.update('res_projects', id, { title: input.title?.trim(), question: input.question, notes: input.notes, status: input.status });
  if (!row) throw notFound('Research project');
  return row;
}
export async function getProject(db: TenantDb, id: string) {
  const project = await db.maybeOne('SELECT * FROM res_projects WHERE id = $1', [id]);
  if (!project) throw notFound('Research project');
  const findings = await listFindings(db, { projectId: id, limit: 200 });
  const sources = await listSources(db, { projectId: id });
  const reports = await db.query('SELECT id, title, finding_count, source_count, created_at FROM res_reports WHERE project_id = $1 ORDER BY created_at DESC', [id]);
  return { ...project, findings, sources, reports };
}
async function assertProject(db: TenantDb, id: string | null | undefined): Promise<void> {
  if (id && !(await db.maybeOne('SELECT 1 FROM res_projects WHERE id = $1', [id]))) throw notFound('Research project');
}
async function assertCompetitor(db: TenantDb, id: string | null | undefined): Promise<void> {
  if (id && !(await db.maybeOne('SELECT 1 FROM res_competitors WHERE id = $1', [id]))) throw notFound('Competitor');
}

// ------------------------------------------------------------ sources ------------------------------------------------------------

export interface SourceInput {
  url: string;
  purpose?: string;
  projectId?: string | null;
  competitorId?: string | null;
  requestedBy?: string;
  userId?: string | null;
}

const SOURCE_COLS = `s.id, s.project_id, s.competitor_id, s.url, s.final_url, s.status, s.http_status, s.blocked_reason, s.title, s.description, s.excerpt, s.headings, s.prices,
  s.content_hash, s.fetched_at, s.injection_flagged, s.injection_matches, s.purpose, s.requested_by, jsonb_array_length(s.links) AS links_found,
  (SELECT count(*)::int FROM res_finding_sources fs WHERE fs.source_id = s.id) AS cited_by`;

/**
 * Really fetch a public page and store the attempt. A syntactically bad URL or a private/internal
 * address is refused outright (nothing is stored). A robots.txt refusal or a failed request is stored
 * with its reason so the attempt is traceable — and can never be cited as a fact.
 */
export async function fetchAndStoreSource(db: TenantDb, input: SourceInput): Promise<any> {
  await assertProject(db, input.projectId);
  await assertCompetitor(db, input.competitorId);
  const url = (await assertPublicUrl(input.url.trim())).toString();
  const out = await fetchPage(url);
  const base = { project_id: input.projectId ?? null, competitor_id: input.competitorId ?? null, url, purpose: input.purpose ?? '', requested_by: input.requestedBy ?? 'user', created_by: input.userId ?? null };
  const row =
    out.status === 'fetched'
      ? await db.insert('res_sources', {
          ...base,
          final_url: out.page.finalUrl,
          status: 'fetched',
          http_status: out.page.status,
          title: out.page.title.slice(0, 500),
          description: out.page.description.slice(0, 1000),
          excerpt: out.page.text.slice(0, 700),
          headings: JSON.stringify(out.page.headings.slice(0, 40)),
          prices: JSON.stringify(out.page.prices),
          links: JSON.stringify(out.links),
          content_hash: out.page.contentHash,
          fetched_at: out.page.fetchedAt,
          injection_flagged: out.injection.length > 0,
          injection_matches: JSON.stringify(out.injection),
        })
      : await db.insert('res_sources', { ...base, status: out.status, http_status: out.httpStatus, blocked_reason: out.reason });
  return getSource(db, row.id);
}

export async function listSources(db: TenantDb, f: { projectId?: string; status?: string } = {}) {
  return db.query(`SELECT ${SOURCE_COLS} FROM res_sources s WHERE ($1::uuid IS NULL OR s.project_id = $1) AND ($2::text IS NULL OR s.status = $2) ORDER BY s.fetched_at DESC LIMIT 500`, [f.projectId ?? null, f.status ?? null]);
}
export async function getSource(db: TenantDb, id: string): Promise<any> {
  const row = await db.maybeOne(`SELECT ${SOURCE_COLS} FROM res_sources s WHERE s.id = $1`, [id]);
  if (!row) throw notFound('Source');
  return row;
}
/** Same-site links found on a fetched source — candidates the user can choose to fetch next. */
export async function sourceLinks(db: TenantDb, id: string) {
  const row = await db.maybeOne<{ links: { url: string; text: string }[] }>('SELECT links FROM res_sources WHERE id = $1', [id]);
  if (!row) throw notFound('Source');
  return row.links;
}
export async function deleteSource(db: TenantDb, id: string): Promise<any> {
  const row = await getSource(db, id);
  if (row.cited_by > 0) throw conflict(`This source is cited by ${row.cited_by} finding(s) and cannot be deleted`);
  await db.exec('DELETE FROM res_sources WHERE id = $1', [id]);
  return row;
}
export function sourceEvidence(s: any): EvidenceRef {
  return { kind: 'web', label: s.title || s.url, ref: `res_sources:${s.id}`, url: s.final_url ?? s.url, fetchedAt: new Date(s.fetched_at).toISOString(), verified: s.status === 'fetched', excerpt: s.injection_flagged ? undefined : String(s.excerpt ?? '').slice(0, 200) || undefined };
}

// ------------------------------------------------------------ findings ------------------------------------------------------------

export interface FindingInput {
  statement: string;
  type: FindingType;
  confidence?: Confidence;
  category?: (typeof CATEGORIES)[number];
  projectId?: string | null;
  competitorId?: string | null;
  sourceIds?: string[];
  userId?: string | null;
  byAgent?: boolean;
}

const FINDING_SELECT = `
  SELECT f.id, f.project_id, f.competitor_id, f.statement, f.finding_type, f.confidence, f.category, f.created_at, f.created_by_agent,
         c.name AS competitor_name, p.title AS project_title,
         CASE f.finding_type WHEN 'fact' THEN 'Fact (sourced)' WHEN 'estimate' THEN 'Estimate (not verified)' ELSE 'Founder statement (unverified)' END AS type_label,
         (f.finding_type = 'fact') AS verified,
         COALESCE((SELECT jsonb_agg(jsonb_build_object('id', s.id, 'url', COALESCE(s.final_url, s.url), 'title', s.title, 'fetched_at', s.fetched_at, 'injection_flagged', s.injection_flagged) ORDER BY s.fetched_at)
                   FROM res_finding_sources fs JOIN res_sources s ON s.id = fs.source_id WHERE fs.finding_id = f.id), '[]'::jsonb) AS sources,
         (SELECT count(*)::int FROM res_finding_sources fs WHERE fs.finding_id = f.id) AS source_count
  FROM res_findings f LEFT JOIN res_competitors c ON c.id = f.competitor_id LEFT JOIN res_projects p ON p.id = f.project_id`;

export async function createFinding(db: TenantDb, input: FindingInput): Promise<any> {
  await assertProject(db, input.projectId);
  await assertCompetitor(db, input.competitorId);
  const sourceIds = [...new Set(input.sourceIds ?? [])];
  if (sourceIds.length) {
    const found = await db.query<{ id: string; status: string }>('SELECT id, status FROM res_sources WHERE id = ANY($1::uuid[])', [sourceIds]);
    if (found.length !== sourceIds.length) throw notFound('Source');
    const unusable = found.filter((s) => s.status !== 'fetched');
    if (unusable.length) throw badRequest('A source that was blocked or failed to load cannot be cited — nothing was read from it.');
  }
  if (input.type === 'fact' && sourceIds.length === 0) {
    throw badRequest('A fact must cite at least one fetched source. Fetch the page first (Research → Sources), or record this as an estimate or a founder statement.');
  }
  const row = await db.insert('res_findings', {
    project_id: input.projectId ?? null,
    competitor_id: input.competitorId ?? null,
    statement: input.statement.trim(),
    finding_type: input.type,
    confidence: input.confidence ?? (input.type === 'fact' ? 'medium' : 'low'),
    category: input.category ?? 'other',
    created_by: input.userId ?? null,
    created_by_agent: input.byAgent ?? false,
  });
  for (const sid of sourceIds) await db.insert('res_finding_sources', { finding_id: row.id, source_id: sid });
  return getFinding(db, row.id);
}
export async function getFinding(db: TenantDb, id: string): Promise<any> {
  const row = await db.maybeOne(`${FINDING_SELECT} WHERE f.id = $1`, [id]);
  if (!row) throw notFound('Finding');
  return row;
}
export async function listFindings(db: TenantDb, f: { projectId?: string; type?: string; competitorId?: string; q?: string; limit?: number } = {}): Promise<any[]> {
  return db.query(
    `${FINDING_SELECT}
     WHERE ($1::uuid IS NULL OR f.project_id = $1) AND ($2::text IS NULL OR f.finding_type = $2) AND ($3::uuid IS NULL OR f.competitor_id = $3)
       AND ($4::text IS NULL OR f.statement ILIKE '%' || $4 || '%')
     ORDER BY f.created_at DESC LIMIT $5`,
    [f.projectId ?? null, f.type ?? null, f.competitorId ?? null, f.q ? f.q.replace(/[%_\\]/g, '\\$&') : null, Math.min(f.limit ?? 100, 500)],
  );
}
export async function deleteFinding(db: TenantDb, id: string): Promise<any> {
  const row = await getFinding(db, id);
  await db.exec('DELETE FROM res_findings WHERE id = $1', [id]);
  return row;
}
export function findingEvidence(f: any): EvidenceRef[] {
  if (f.finding_type === 'founder_statement') return [{ kind: 'user_statement', label: `Founder statement (unverified): ${String(f.statement).slice(0, 80)}`, ref: `res_findings:${f.id}`, verified: false, confidence: f.confidence }];
  if (!f.sources?.length) return [{ kind: 'calculation', label: `Estimate without a source: ${String(f.statement).slice(0, 80)}`, ref: `res_findings:${f.id}`, verified: false, confidence: f.confidence }];
  return f.sources.map((s: any) => ({ kind: 'web' as const, label: s.title || s.url, ref: `res_findings:${f.id}`, url: s.url, fetchedAt: new Date(s.fetched_at).toISOString(), verified: f.finding_type === 'fact', confidence: f.confidence }));
}

// ------------------------------------------------------------ reports ------------------------------------------------------------

export interface Citation {
  n: number;
  sourceId: string;
  url: string;
  title: string;
  fetchedAt: string;
  injectionFlagged: boolean;
}

/** Render findings with numbered citations (URL + fetch timestamp). Pure. */
export function renderReport(title: string, question: string, findings: any[], compiledAt: string): { content: string; citations: Citation[] } {
  const citations: Citation[] = [];
  const cite = (sources: any[]) =>
    sources
      .map((s) => {
        let c = citations.find((x) => x.sourceId === s.id);
        if (!c) {
          c = { n: citations.length + 1, sourceId: s.id, url: s.url, title: s.title ?? '', fetchedAt: new Date(s.fetched_at).toISOString(), injectionFlagged: Boolean(s.injection_flagged) };
          citations.push(c);
        }
        return `[${c.n}]`;
      })
      .join('');
  const ordered = [...findings].sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
  const section = (heading: string, type: FindingType, intro: string) => {
    const rows = ordered.filter((f) => f.finding_type === type);
    if (rows.length === 0) return '';
    return `## ${heading}\n${intro}\n${rows.map((f) => `- ${f.statement} (confidence: ${f.confidence}${f.competitor_name ? `; about: ${f.competitor_name}` : ''}) ${cite(f.sources ?? [])}`.trimEnd()).join('\n')}\n`;
  };
  const body = [
    section('Facts', 'fact', 'Each statement cites at least one public page that was fetched at the time shown under Sources.'),
    section('Estimates', 'estimate', 'ESTIMATES — not verified. Treat as working assumptions.'),
    section('Founder statements', 'founder_statement', 'UNVERIFIED — supplied by the Founder and recorded as told; not checked against a source.'),
  ].filter(Boolean);
  const sources = citations.length
    ? `## Sources\n${citations.map((c) => `[${c.n}] ${c.title || '(no title)'} — ${c.url} (fetched ${c.fetchedAt})${c.injectionFlagged ? ' — WARNING: this page contained instruction-like text; it was treated as data only' : ''}`).join('\n')}\n`
    : '## Sources\nNo web sources are cited in this report.\n';
  const content = [
    `# ${title}`,
    `Compiled ${compiledAt} from ${findings.length} finding(s) and ${citations.length} cited source(s).${question ? `\nResearch question: ${question}` : ''}`,
    ...body,
    sources,
    `## Limits\n${NO_SEARCH_NOTICE} No physical visit or field research was performed. Competitors' private sales, profit or analytics are not known and are not estimated here.`,
  ].join('\n\n');
  return { content, citations };
}

export async function compileReport(db: TenantDb, userId: string | null, input: { projectId?: string | null; title?: string }): Promise<any> {
  const project = input.projectId ? await db.maybeOne<any>('SELECT * FROM res_projects WHERE id = $1', [input.projectId]) : null;
  if (input.projectId && !project) throw notFound('Research project');
  const findings = await listFindings(db, { projectId: input.projectId ?? undefined, limit: 500 });
  if (findings.length === 0) throw new AppError('no_findings', 'There are no findings to compile yet. Fetch sources and record findings first — a report is never written without evidence.', 400);
  const compiledAt = new Date().toISOString();
  const title = input.title?.trim() || (project ? `Research report: ${project.title}` : 'Research report: all findings');
  const { content, citations } = renderReport(title, project?.question ?? '', findings, compiledAt);
  return db.insert('res_reports', { project_id: input.projectId ?? null, title, content, citations: JSON.stringify(citations), finding_count: findings.length, source_count: citations.length, created_by: userId });
}
export const listReports = (db: TenantDb) =>
  db.query('SELECT r.id, r.title, r.project_id, p.title AS project_title, r.finding_count, r.source_count, r.created_at FROM res_reports r LEFT JOIN res_projects p ON p.id = r.project_id ORDER BY r.created_at DESC LIMIT 200');
export async function getReport(db: TenantDb, id: string) {
  const row = await db.maybeOne('SELECT * FROM res_reports WHERE id = $1', [id]);
  if (!row) throw notFound('Report');
  return row;
}
