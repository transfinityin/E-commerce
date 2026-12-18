import { isDepartmentId, type DepartmentId, type EvidenceRef } from '@transfinity/shared';
import { audit, notify, type TenantDb } from '@transfinity/database';
import { proposeAction } from '@transfinity/approval-engine';
import { getRequestHandler, listAnalyzers, type InsightInput } from './registry';
import { loadCompanyContext } from './runtime';
import type { CompanyContext } from './types';

/**
 * AI CEO ORCHESTRATION LAYER
 * Departments never import or call each other. When one department needs something from
 * another (HR asking Finance whether the budget allows a hire, Operations asking Finance
 * whether cash covers a purchase...) the request is routed here, recorded in
 * `department_requests`, answered by the target department's registered handler, and audited.
 */
export interface DepartmentRequest {
  from: DepartmentId;
  to: DepartmentId;
  type: string;
  subject?: string;
  payload?: Record<string, unknown>;
  correlationId?: string;
  agentRunId?: string;
}

export interface DepartmentResponse {
  requestId: string;
  status: 'completed' | 'failed' | 'unsupported';
  response: Record<string, any> | null;
  evidence: EvidenceRef[];
  error?: string;
}

export async function requestDepartment(db: TenantDb, req: DepartmentRequest, company?: CompanyContext): Promise<DepartmentResponse> {
  if (!isDepartmentId(req.to) || !isDepartmentId(req.from)) throw new Error('Unknown department in request');
  const ctx = company ?? (await loadCompanyContext(db));
  const row = await db.one<{ id: string }>(
    `INSERT INTO department_requests (company_id, from_department, to_department, type, subject, payload, correlation_id, agent_run_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [db.companyId, req.from, req.to, req.type, req.subject ?? '', JSON.stringify(req.payload ?? {}), req.correlationId ?? null, req.agentRunId ?? null],
  );
  const enabled = await db.maybeOne<{ enabled: boolean }>('SELECT enabled FROM company_departments WHERE company_id = $1 AND department_id = $2', [db.companyId, req.to]);
  const handler = getRequestHandler(req.to, req.type);
  if (!handler || enabled?.enabled === false) {
    const reason = !handler ? `${req.to} does not handle "${req.type}" requests` : `${req.to} department is disabled for this company`;
    await db.exec("UPDATE department_requests SET status = 'unsupported', error = $2, completed_at = now() WHERE id = $1", [row.id, reason]);
    return { requestId: row.id, status: 'unsupported', response: null, evidence: [], error: reason };
  }
  try {
    const out = await db.savepoint(() => handler({ db, company: ctx, from: req.from, payload: req.payload ?? {} }));
    await db.exec("UPDATE department_requests SET status = 'completed', response = $2, completed_at = now() WHERE id = $1", [row.id, JSON.stringify(out.response)]);
    await audit(db, { kind: 'agent', agentId: 'ceo' }, {
      action: 'orchestration.request',
      entityType: 'department_request',
      entityId: row.id,
      summary: `AI CEO routed "${req.type}" from ${req.from} to ${req.to}${req.subject ? `: ${req.subject}` : ''}`,
    });
    return { requestId: row.id, status: 'completed', response: out.response, evidence: out.evidence ?? [] };
  } catch (err) {
    const message = (err as Error).message;
    await db.exec("UPDATE department_requests SET status = 'failed', error = $2, completed_at = now() WHERE id = $1", [row.id, message.slice(0, 1000)]);
    return { requestId: row.id, status: 'failed', response: null, evidence: [], error: message };
  }
}

export async function listDepartmentRequests(db: TenantDb, limit = 50) {
  return db.query('SELECT * FROM department_requests ORDER BY created_at DESC LIMIT $1', [Math.min(limit, 200)]);
}

/**
 * Run every registered analyzer for this company and store NEW findings as insights.
 * Analyzers may attach a proposal; it is created as a pending Founder approval, never executed here.
 */
export async function runAnalyzers(db: TenantDb, only?: DepartmentId[]): Promise<{ created: number; proposals: number; errors: string[] }> {
  const company = await loadCompanyContext(db);
  if (company.emergencyStop) return { created: 0, proposals: 0, errors: ['Emergency Stop is active — analysis paused'] };
  const disabled = new Set((await db.query<{ department_id: string }>('SELECT department_id FROM company_departments WHERE NOT enabled')).map((r) => r.department_id));
  let created = 0;
  let proposals = 0;
  const errors: string[] = [];
  for (const analyzer of listAnalyzers()) {
    if (disabled.has(analyzer.department) || (only && !only.includes(analyzer.department))) continue;
    let findings: InsightInput[] = [];
    try {
      findings = await db.savepoint(() =>
        analyzer.run({
          db,
          company,
          ask: async (to, type, payload, subject) => (await requestDepartment(db, { from: analyzer.department, to, type, payload, subject }, company)).response,
        }),
      );
    } catch (err) {
      errors.push(`${analyzer.id}: ${(err as Error).message}`);
      continue;
    }
    for (const f of findings) {
      const row = await db.maybeOne<{ id: string }>(
        `INSERT INTO insights (company_id, department, kind, severity, title, detail, recommendation, evidence, dedupe_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (company_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING RETURNING id`,
        [db.companyId, analyzer.department, f.kind, f.severity, f.title, f.detail, f.recommendation ?? null, JSON.stringify(f.evidence), f.dedupeKey],
      );
      if (!row) continue; // already reported
      created++;
      if (f.proposal) {
        try {
          const approval = await db.savepoint(() => proposeAction(db, { kind: 'agent', agentId: analyzer.department }, { ...f.proposal!, evidence: f.proposal!.evidence ?? f.evidence }));
          await db.exec('UPDATE insights SET approval_id = $2 WHERE id = $1', [row.id, approval.id]);
          proposals++;
        } catch (err) {
          errors.push(`${analyzer.id} proposal: ${(err as Error).message}`);
        }
      } else if (f.severity === 'warning' || f.severity === 'critical') {
        await notify(db, { kind: 'insight', severity: f.severity === 'critical' ? 'critical' : 'warning', title: f.title, body: f.detail.slice(0, 400), link: '/app/dashboard', data: { insightId: row.id } });
      }
    }
  }
  return { created, proposals, errors };
}
