import { addDays, badRequest, conflict, notFound, round2, type Actor } from '@transfinity/shared';
import { audit, type TenantDb } from '@transfinity/database';
import type { z } from 'zod';
import {
  HIGH_RISK_SCORE,
  type checkInput,
  type ncrInput,
  type ncrPatch,
  type ncrVerifyInput,
  type opportunityInput,
  type opportunityPatch,
  type riskInput,
  type riskPatch,
} from './schemas';

type Row = Record<string, any>;

/** An open opportunity with no activity for this many days is reported as stale. */
export const STALE_OPPORTUNITY_DAYS = 21;

// ------------------------------------------------------------ settings ------------------------------------------------------------

export interface RiskSettings {
  /** Defect rate (defects / units inspected, %) above which quality is flagged. */
  defectThresholdPct: number;
  /** Minimum units inspected in the period before the defect rate is judged at all. */
  defectMinSample: number;
}
export const DEFAULT_SETTINGS: RiskSettings = { defectThresholdPct: 5, defectMinSample: 30 };

export async function getSettings(db: TenantDb): Promise<RiskSettings> {
  const row = await db.maybeOne<{ settings: Row }>("SELECT settings FROM company_departments WHERE company_id = $1 AND department_id = 'risk'", [db.companyId]);
  const s = row?.settings ?? {};
  return {
    defectThresholdPct: typeof s.defectThresholdPct === 'number' ? s.defectThresholdPct : DEFAULT_SETTINGS.defectThresholdPct,
    defectMinSample: typeof s.defectMinSample === 'number' ? s.defectMinSample : DEFAULT_SETTINGS.defectMinSample,
  };
}

export async function saveSettings(db: TenantDb, patch: Partial<RiskSettings>): Promise<RiskSettings> {
  const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  await db.exec(
    `INSERT INTO company_departments (company_id, department_id, enabled, settings) VALUES ($1, 'risk', true, $2)
     ON CONFLICT (company_id, department_id) DO UPDATE SET settings = company_departments.settings || EXCLUDED.settings`,
    [db.companyId, JSON.stringify(clean)],
  );
  return getSettings(db);
}

// ------------------------------------------------------------ risk register ------------------------------------------------------------

const RISK_SELECT = `
  SELECT r.*,
         CASE WHEN r.score >= ${HIGH_RISK_SCORE} THEN 'high' WHEN r.score >= 8 THEN 'medium' ELSE 'low' END AS level,
         (coalesce(btrim(r.mitigation_plan), '') <> '') AS has_mitigation,
         (r.review_date IS NOT NULL AND r.review_date < $1::date AND r.status <> 'closed') AS review_overdue,
         EXISTS (SELECT 1 FROM approvals a WHERE a.related_type = 'risk_risk' AND a.related_id = r.id::text
                   AND a.action_type = 'risk.accept_risk' AND a.status = 'pending') AS acceptance_pending
  FROM risk_risks r`;

export async function listRisks(db: TenantDb, today: string, filter: { status?: string; minScore?: number; limit?: number } = {}): Promise<Row[]> {
  return db.query(
    `${RISK_SELECT}
     WHERE ($2::text IS NULL OR r.status = $2) AND r.score >= $3
     ORDER BY (r.status = 'closed'), r.score DESC, r.created_at DESC LIMIT $4`,
    [today, filter.status ?? null, filter.minScore ?? 0, Math.min(filter.limit ?? 300, 500)],
  );
}

/** Live (not closed) risks ranked by score — the "top risks" view. */
export async function topRisks(db: TenantDb, today: string, limit = 5): Promise<{ risks: Row[]; total: number }> {
  const risks = await db.query(`${RISK_SELECT} WHERE r.status <> 'closed' ORDER BY r.score DESC, r.impact DESC, r.created_at LIMIT $2`, [today, limit]);
  const total = (await db.one<{ n: number }>("SELECT count(*)::int AS n FROM risk_risks WHERE status <> 'closed'")).n;
  return { risks, total };
}

export async function getRisk(db: TenantDb, today: string, id: string): Promise<Row> {
  const risk = await db.maybeOne(`${RISK_SELECT} WHERE r.id = $2`, [today, id]);
  if (!risk) throw notFound('Risk');
  return risk;
}

export async function getRiskDetail(db: TenantDb, today: string, id: string): Promise<Row> {
  const risk = await getRisk(db, today, id);
  const acceptances = await db.query(
    `SELECT x.id, x.score, x.rationale, x.review_date, x.created_at, x.approval_id, u.name AS decided_by
     FROM risk_acceptances x JOIN approvals a ON a.id = x.approval_id LEFT JOIN users u ON u.id = a.decided_by
     WHERE x.risk_id = $1 ORDER BY x.created_at DESC`,
    [id],
  );
  return { ...risk, acceptances };
}

export interface RegisterRiskInput {
  title: string;
  description?: string;
  category: string;
  likelihood: number;
  impact: number;
  mitigationPlan?: string;
  owner?: string;
  reviewDate?: string;
}

/**
 * Add a risk to the register. Idempotent on title + category while a matching risk is not
 * closed: the existing risk is returned with `duplicate: true` and nothing is changed.
 */
export async function registerRisk(db: TenantDb, actor: Actor, input: RegisterRiskInput, sourceDepartment = 'risk'): Promise<{ risk: Row; duplicate: boolean }> {
  const category = input.category.trim().toLowerCase();
  const existing = await db.maybeOne("SELECT * FROM risk_risks WHERE lower(title) = lower($1) AND lower(category) = $2 AND status <> 'closed'", [input.title.trim(), category]);
  if (existing) return { risk: existing, duplicate: true };
  const risk = await db.insert('risk_risks', {
    title: input.title.trim(),
    description: input.description || null,
    category,
    likelihood: input.likelihood,
    impact: input.impact,
    mitigation_plan: input.mitigationPlan || null,
    owner: input.owner || null,
    review_date: input.reviewDate ?? null,
    source_department: sourceDepartment,
    created_by: actor.kind === 'user' ? actor.userId : null,
  });
  await audit(db, actor, {
    action: 'risk.risk.created',
    entityType: 'risk_risk',
    entityId: risk.id,
    summary: `Risk registered: ${risk.title} (score ${risk.score}, ${category}${sourceDepartment !== 'risk' ? `, raised by ${sourceDepartment}` : ''})`,
  });
  return { risk, duplicate: false };
}

export async function updateRisk(db: TenantDb, actor: Actor, today: string, id: string, patch: z.infer<typeof riskPatch>): Promise<Row> {
  const current = await getRisk(db, today, id);
  const likelihood = patch.likelihood ?? current.likelihood;
  const impact = patch.impact ?? current.impact;
  const values: Row = {
    title: patch.title,
    description: patch.description,
    category: patch.category,
    likelihood: patch.likelihood,
    impact: patch.impact,
    mitigation_plan: patch.mitigationPlan,
    owner: patch.owner,
    review_date: patch.reviewDate,
    status: patch.status,
  };
  let reopened = false;
  // A risk accepted at a lower rating that is now rated high is no longer covered by that
  // acceptance: it goes back to "open" until the Founder decides on the new rating.
  if (current.status === 'accepted' && !patch.status && likelihood * impact >= HIGH_RISK_SCORE && likelihood * impact !== current.score) {
    values.status = 'open';
    reopened = true;
  }
  const nextStatus = values.status ?? current.status;
  if (nextStatus !== current.status) {
    values.closed_at = nextStatus === 'closed' ? new Date() : null;
    if (current.status === 'accepted') {
      values.accepted_at = null;
      values.acceptance_approval_id = null;
    }
  }
  let row: Row | null;
  try {
    row = await db.savepoint(() => db.update('risk_risks', id, values));
  } catch (err) {
    if (String((err as any).code) === '23505') throw conflict('Another live risk already has this title and category');
    throw err;
  }
  if (!row) throw notFound('Risk');
  await audit(db, actor, {
    action: 'risk.risk.updated',
    entityType: 'risk_risk',
    entityId: id,
    summary: `Risk updated: ${row.title} (score ${row.score}, ${row.status})${reopened ? ' — earlier acceptance no longer applies to the new rating' : ''}`,
    data: { changed: Object.keys(values).filter((k) => values[k] !== undefined) },
  });
  return { ...(await getRisk(db, today, id)), reopened };
}

/** Accept a risk that is below the high threshold (an internal status change). High risks go through the approval engine. */
export async function acceptLowRisk(db: TenantDb, actor: Actor, today: string, id: string, input: { rationale: string; reviewDate?: string }): Promise<Row> {
  const current = await getRisk(db, today, id);
  if (current.score >= HIGH_RISK_SCORE) throw badRequest('High risks can only be accepted by the Founder');
  if (current.status === 'closed' || current.status === 'accepted') throw conflict(`This risk is already ${current.status}`);
  await db.update('risk_risks', id, { status: 'accepted', accepted_at: new Date(), review_date: input.reviewDate ?? current.review_date });
  await audit(db, actor, { action: 'risk.risk.accepted', entityType: 'risk_risk', entityId: id, summary: `Risk accepted (score ${current.score}): ${current.title} — ${input.rationale}` });
  return getRisk(db, today, id);
}

// ------------------------------------------------------------ quality ------------------------------------------------------------

export async function createCheck(db: TenantDb, actor: Extract<Actor, { kind: 'user' }>, today: string, input: z.infer<typeof checkInput>): Promise<Row> {
  const row = await db.insert('risk_quality_checks', {
    subject: input.subject,
    reference: input.reference ?? null,
    check_date: input.checkDate ?? today,
    sample_size: input.sampleSize,
    defects: input.defects,
    result: input.result,
    inspector: input.inspector ?? actor.name ?? null,
    notes: input.notes ?? null,
    created_by: actor.userId,
  });
  await audit(db, actor, { action: 'risk.quality_check.created', entityType: 'risk_quality_check', entityId: row.id, summary: `Quality check: ${row.subject} — ${row.defects}/${row.sample_size} defects, ${row.result}` });
  return row;
}

export async function listChecks(db: TenantDb, filter: { from?: string; to?: string; result?: string } = {}): Promise<Row[]> {
  return db.query(
    `SELECT c.*, round(100.0 * c.defects / c.sample_size, 2) AS defect_rate_pct
     FROM risk_quality_checks c
     WHERE ($1::date IS NULL OR c.check_date >= $1) AND ($2::date IS NULL OR c.check_date <= $2) AND ($3::text IS NULL OR c.result = $3)
     ORDER BY c.check_date DESC, c.created_at DESC LIMIT 500`,
    [filter.from ?? null, filter.to ?? null, filter.result ?? null],
  );
}

export async function deleteCheck(db: TenantDb, actor: Actor, id: string): Promise<void> {
  const row = await db.maybeOne('DELETE FROM risk_quality_checks WHERE id = $1 RETURNING subject, check_date', [id]);
  if (!row) throw notFound('Quality check');
  await audit(db, actor, { action: 'risk.quality_check.deleted', entityType: 'risk_quality_check', entityId: id, summary: `Quality check removed: ${row.subject} (${row.check_date})` });
}

export interface QualityTotals {
  from: string;
  to: string;
  checks: number;
  sample: number;
  defects: number;
  failed: number;
  /** null when nothing was inspected in the period. */
  defectRatePct: number | null;
}

export async function qualityTotals(db: TenantDb, from: string, to: string): Promise<QualityTotals> {
  const r = await db.one<any>(
    `SELECT count(*)::int AS checks, coalesce(sum(sample_size), 0)::int AS sample, coalesce(sum(defects), 0)::int AS defects,
            count(*) FILTER (WHERE result = 'fail')::int AS failed
     FROM risk_quality_checks WHERE check_date BETWEEN $1 AND $2`,
    [from, to],
  );
  return { from, to, checks: r.checks, sample: r.sample, defects: r.defects, failed: r.failed, defectRatePct: r.sample > 0 ? round2((100 * r.defects) / r.sample) : null };
}

/** Defect rate per calendar month, computed from the inspection records (months without checks are not invented). */
export async function defectRateByMonth(db: TenantDb, today: string, months = 6): Promise<Row[]> {
  return db.query(
    `SELECT to_char(date_trunc('month', check_date), 'YYYY-MM') AS period, count(*)::int AS checks, sum(sample_size)::int AS sample_size,
            sum(defects)::int AS defects, count(*) FILTER (WHERE result = 'fail')::int AS failed,
            round(100.0 * sum(defects) / sum(sample_size), 2) AS defect_rate_pct
     FROM risk_quality_checks
     WHERE check_date >= date_trunc('month', $1::date) - make_interval(months => $2::int - 1) AND check_date <= $1::date
     GROUP BY 1 ORDER BY 1`,
    [today, Math.max(1, Math.min(months, 36))],
  );
}

const NCR_SELECT = `
  SELECT n.*, c.subject AS check_subject, c.reference AS check_reference,
         (n.due_date IS NOT NULL AND n.due_date < $1::date AND n.status IN ('open', 'in_progress')) AS overdue
  FROM risk_ncrs n LEFT JOIN risk_quality_checks c ON c.id = n.check_id`;

export async function listNcrs(db: TenantDb, today: string, status?: string): Promise<Row[]> {
  return db.query(`${NCR_SELECT} WHERE ($2::text IS NULL OR n.status = $2) ORDER BY (n.status IN ('verified', 'closed')), n.due_date NULLS LAST, n.created_at DESC LIMIT 500`, [today, status ?? null]);
}

export async function getNcr(db: TenantDb, today: string, id: string): Promise<Row> {
  const row = await db.maybeOne(`${NCR_SELECT} WHERE n.id = $2`, [today, id]);
  if (!row) throw notFound('Non-conformance');
  return row;
}

export async function createNcr(db: TenantDb, actor: Extract<Actor, { kind: 'user' }>, today: string, input: z.infer<typeof ncrInput>): Promise<Row> {
  if (input.checkId && !(await db.maybeOne('SELECT 1 FROM risk_quality_checks WHERE id = $1', [input.checkId]))) throw notFound('Quality check');
  const row = await db.insert('risk_ncrs', {
    title: input.title,
    description: input.description ?? null,
    check_id: input.checkId ?? null,
    severity: input.severity,
    root_cause: input.rootCause ?? null,
    corrective_action: input.correctiveAction ?? null,
    preventive_action: input.preventiveAction ?? null,
    owner: input.owner ?? null,
    due_date: input.dueDate ?? null,
    created_by: actor.userId,
  });
  await audit(db, actor, { action: 'risk.ncr.created', entityType: 'risk_ncr', entityId: row.id, summary: `Non-conformance recorded: ${row.title} (${row.severity})` });
  return getNcr(db, today, row.id);
}

export async function updateNcr(db: TenantDb, actor: Actor, today: string, id: string, patch: z.infer<typeof ncrPatch>): Promise<Row> {
  const current = await getNcr(db, today, id);
  if (patch.status === 'implemented' && !(patch.correctiveAction ?? current.corrective_action)) throw badRequest('Describe the corrective action before marking it implemented');
  await db.update('risk_ncrs', id, {
    title: patch.title,
    description: patch.description,
    severity: patch.severity,
    root_cause: patch.rootCause,
    corrective_action: patch.correctiveAction,
    preventive_action: patch.preventiveAction,
    owner: patch.owner,
    due_date: patch.dueDate,
    status: patch.status,
    // Re-opening the work invalidates an earlier verification.
    ...(patch.status && patch.status !== current.status && ['open', 'in_progress', 'implemented'].includes(patch.status) ? { verified_by: null, verified_on: null } : {}),
  });
  await audit(db, actor, { action: 'risk.ncr.updated', entityType: 'risk_ncr', entityId: id, summary: `Non-conformance updated: ${patch.title ?? current.title}${patch.status ? ` → ${patch.status}` : ''}` });
  return getNcr(db, today, id);
}

/** Record the effectiveness check of an implemented corrective action. Not effective → back to in progress. */
export async function verifyNcr(db: TenantDb, actor: Extract<Actor, { kind: 'user' }>, today: string, id: string, input: z.infer<typeof ncrVerifyInput>): Promise<Row> {
  const current = await getNcr(db, today, id);
  if (current.status !== 'implemented') throw conflict('Only an implemented corrective action can be verified (current status: ' + current.status + ')');
  await db.update('risk_ncrs', id, {
    status: input.effective ? 'verified' : 'in_progress',
    verified_by: input.effective ? (input.verifiedBy ?? actor.name ?? null) : null,
    verified_on: input.effective ? (input.verifiedOn ?? today) : null,
    verification_note: input.note,
  });
  await audit(db, actor, { action: 'risk.ncr.verified', entityType: 'risk_ncr', entityId: id, summary: `Corrective action ${input.effective ? 'verified effective' : 'found not effective'}: ${current.title} — ${input.note}` });
  return getNcr(db, today, id);
}

// ------------------------------------------------------------ business development ------------------------------------------------------------

const OPP_SELECT = `
  SELECT o.*,
         (o.stage IN ('identified', 'contacted', 'in_discussion', 'proposal')) AS is_open,
         (o.stage IN ('identified', 'contacted', 'in_discussion', 'proposal') AND coalesce(btrim(o.next_step), '') = '') AS needs_next_step,
         (o.stage IN ('identified', 'contacted', 'in_discussion', 'proposal') AND o.last_activity_at < now() - interval '${STALE_OPPORTUNITY_DAYS} days') AS stale,
         EXISTS (SELECT 1 FROM approvals a WHERE a.related_type = 'risk_opportunity' AND a.related_id = o.id::text
                   AND a.action_type = 'risk.send_partner_outreach' AND a.status = 'pending') AS outreach_pending
  FROM risk_opportunities o`;

export async function listOpportunities(db: TenantDb, filter: { stage?: string; open?: boolean } = {}): Promise<Row[]> {
  return db.query(
    `${OPP_SELECT}
     WHERE ($1::text IS NULL OR o.stage = $1) AND ($2::boolean IS NOT TRUE OR o.stage IN ('identified', 'contacted', 'in_discussion', 'proposal'))
     ORDER BY (o.stage IN ('won', 'lost', 'on_hold')), o.next_step_date NULLS LAST, o.created_at DESC LIMIT 500`,
    [filter.stage ?? null, filter.open ?? null],
  );
}

export async function getOpportunity(db: TenantDb, id: string): Promise<Row> {
  const row = await db.maybeOne(`${OPP_SELECT} WHERE o.id = $1`, [id]);
  if (!row) throw notFound('Opportunity');
  return row;
}

export async function getOpportunityDetail(db: TenantDb, id: string): Promise<Row> {
  const opp = await getOpportunity(db, id);
  const outreach = await db.query(
    `SELECT x.id, x.channel, x.to_address, x.to_name, x.subject, x.body, x.created_at, x.approval_id, m.status AS delivery_status
     FROM risk_outreach x LEFT JOIN outbound_messages m ON m.id = x.message_id WHERE x.opportunity_id = $1 ORDER BY x.created_at DESC`,
    [id],
  );
  return { ...opp, outreach };
}

export async function createOpportunity(db: TenantDb, actor: Extract<Actor, { kind: 'user' }>, input: z.infer<typeof opportunityInput>): Promise<Row> {
  const row = await db.insert('risk_opportunities', {
    organisation: input.organisation,
    opp_type: input.oppType,
    stage: input.stage,
    estimated_value: input.estimatedValue ?? null,
    contact_name: input.contactName ?? null,
    contact_email: input.contactEmail ?? null,
    contact_phone: input.contactPhone ?? null,
    next_step: input.nextStep ?? null,
    next_step_date: input.nextStepDate ?? null,
    owner: input.owner ?? null,
    notes: input.notes ?? null,
    created_by: actor.userId,
  });
  await audit(db, actor, { action: 'risk.opportunity.created', entityType: 'risk_opportunity', entityId: row.id, summary: `Opportunity added: ${row.organisation} (${row.opp_type}, ${row.stage})` });
  return getOpportunity(db, row.id);
}

export async function updateOpportunity(db: TenantDb, actor: Actor, id: string, patch: z.infer<typeof opportunityPatch>): Promise<Row> {
  const current = await getOpportunity(db, id);
  await db.update('risk_opportunities', id, {
    organisation: patch.organisation,
    opp_type: patch.oppType,
    stage: patch.stage,
    estimated_value: patch.estimatedValue,
    contact_name: patch.contactName,
    contact_email: patch.contactEmail,
    contact_phone: patch.contactPhone,
    next_step: patch.nextStep,
    next_step_date: patch.nextStepDate,
    owner: patch.owner,
    notes: patch.notes,
    last_activity_at: new Date(),
  });
  await audit(db, actor, { action: 'risk.opportunity.updated', entityType: 'risk_opportunity', entityId: id, summary: `Opportunity updated: ${patch.organisation ?? current.organisation}${patch.stage && patch.stage !== current.stage ? ` (${current.stage} → ${patch.stage})` : ''}` });
  return getOpportunity(db, id);
}

export async function listOutreach(db: TenantDb): Promise<Row[]> {
  return db.query(
    `SELECT x.id, x.opportunity_id, o.organisation, x.channel, x.to_address, x.to_name, x.subject, x.created_at, x.approval_id, m.status AS delivery_status
     FROM risk_outreach x JOIN risk_opportunities o ON o.id = x.opportunity_id LEFT JOIN outbound_messages m ON m.id = x.message_id
     ORDER BY x.created_at DESC LIMIT 200`,
  );
}

// ------------------------------------------------------------ overview ------------------------------------------------------------

export interface RiskOverview {
  liveRisks: number;
  highOpen: number;
  highUnmitigated: number;
  reviewsOverdue: number;
  acceptedHigh: number;
  quality30d: QualityTotals;
  openNcrs: number;
  capaOverdue: number;
  openOpportunities: number;
  pipelineValue: number;
  opportunitiesNeedingAttention: number;
}

export async function overview(db: TenantDb, today: string): Promise<RiskOverview> {
  const r = await db.one<any>(
    `SELECT
       (SELECT count(*)::int FROM risk_risks WHERE status <> 'closed') AS live_risks,
       (SELECT count(*)::int FROM risk_risks WHERE status IN ('open', 'mitigating') AND score >= ${HIGH_RISK_SCORE}) AS high_open,
       (SELECT count(*)::int FROM risk_risks WHERE status IN ('open', 'mitigating') AND score >= ${HIGH_RISK_SCORE} AND coalesce(btrim(mitigation_plan), '') = '') AS high_unmitigated,
       (SELECT count(*)::int FROM risk_risks WHERE status <> 'closed' AND review_date < $1::date) AS reviews_overdue,
       (SELECT count(*)::int FROM risk_risks WHERE status = 'accepted' AND score >= ${HIGH_RISK_SCORE}) AS accepted_high,
       (SELECT count(*)::int FROM risk_ncrs WHERE status IN ('open', 'in_progress', 'implemented')) AS open_ncrs,
       (SELECT count(*)::int FROM risk_ncrs WHERE status IN ('open', 'in_progress') AND due_date < $1::date) AS capa_overdue,
       (SELECT count(*)::int FROM risk_opportunities WHERE stage IN ('identified', 'contacted', 'in_discussion', 'proposal')) AS open_opps,
       (SELECT coalesce(sum(estimated_value), 0) FROM risk_opportunities WHERE stage IN ('identified', 'contacted', 'in_discussion', 'proposal')) AS pipeline_value,
       (SELECT count(*)::int FROM risk_opportunities WHERE stage IN ('identified', 'contacted', 'in_discussion', 'proposal')
          AND (coalesce(btrim(next_step), '') = '' OR last_activity_at < now() - interval '${STALE_OPPORTUNITY_DAYS} days')) AS opps_attention`,
    [today],
  );
  return {
    liveRisks: r.live_risks,
    highOpen: r.high_open,
    highUnmitigated: r.high_unmitigated,
    reviewsOverdue: r.reviews_overdue,
    acceptedHigh: r.accepted_high,
    quality30d: await qualityTotals(db, addDays(today, -29), today),
    openNcrs: r.open_ncrs,
    capaOverdue: r.capa_overdue,
    openOpportunities: r.open_opps,
    pipelineValue: r.pipeline_value,
    opportunitiesNeedingAttention: r.opps_attention,
  };
}
