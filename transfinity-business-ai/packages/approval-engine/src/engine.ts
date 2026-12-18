import { z } from 'zod';
import {
  AppError,
  ApprovalRequiredError,
  EmergencyStopError,
  actorId,
  badRequest,
  forbidden,
  hashPayload,
  notFound,
  type Actor,
  type Approval,
  type ApprovalOrigin,
  type DepartmentId,
  type EvidenceRef,
} from '@transfinity/shared';
import { audit, json, notify, publishEvent, type TenantDb } from '@transfinity/database';

/**
 * FOUNDER APPROVAL ENGINE
 * -----------------------
 * Every consequential business action is implemented as an ActionHandler and can only
 * run through `executeApproval`, which requires an approval row that a Founder decided.
 *
 *   propose → (Founder Yes/No) → execute only if approved → verify → report
 *
 * Guarantees enforced here AND by database triggers (see 0001_core.sql):
 *   - the approved scope (action type + payload) is immutable and hash-checked at execution;
 *   - one approval authorises exactly one execution (atomic approved → executing transition);
 *   - only an active Founder of the same company can decide;
 *   - pending approvals never execute — silence is not approval, expiry means "not approved";
 *   - Emergency Stop blocks all execution.
 */

export interface ActionContext<P = any> {
  db: TenantDb;
  approval: Approval;
  payload: P;
}

export interface ActionHandler<P = any> {
  /** Stable id, `<department>.<verb>` e.g. `hr.send_offer`. */
  type: string;
  department: DepartmentId;
  title: string;
  description: string;
  riskLevel: 'low' | 'medium' | 'high';
  payload: z.ZodType<P>;
  /** Monetary amount involved, used for standing-permission limits. */
  amountOf?: (payload: P) => number | null;
  /** Performs the action. Runs inside the tenant transaction while the approval is `executing`. */
  execute: (ctx: ActionContext<P>) => Promise<Record<string, unknown>>;
  /** Independently checks that the action really happened. */
  verify?: (ctx: ActionContext<P> & { result: Record<string, unknown> }) => Promise<{ verified: boolean; details: string }>;
  /** Clean-up when the Founder says No (e.g. mark the vacancy proposal rejected). */
  onRejected?: (ctx: ActionContext<P> & { note: string | null }) => Promise<void>;
}

const handlers = new Map<string, ActionHandler>();

export function registerAction<P>(handler: ActionHandler<P>): void {
  if (handlers.has(handler.type) && handlers.get(handler.type) !== handler) {
    throw new Error(`Action handler "${handler.type}" is already registered`);
  }
  handlers.set(handler.type, handler as ActionHandler);
}
export function getAction(type: string): ActionHandler | undefined {
  return handlers.get(type);
}
export function listActions(): ActionHandler[] {
  return [...handlers.values()];
}

export type DecisionHook = (db: TenantDb, approval: Approval, event: 'approved' | 'rejected' | 'executed' | 'failed') => Promise<void>;
const hooks: DecisionHook[] = [];
/** Observers (e.g. company memory) notified after decisions and executions. */
export function onApprovalEvent(hook: DecisionHook): void {
  hooks.push(hook);
}
async function runHooks(db: TenantDb, approval: Approval, event: Parameters<DecisionHook>[2]): Promise<void> {
  for (const h of hooks) {
    await db.savepoint(() => h(db, approval, event)).catch((err) => console.error('[approval hook]', (err as Error).message));
  }
}

export function mapApproval(r: any): Approval {
  return {
    id: r.id,
    companyId: r.company_id,
    actionType: r.action_type,
    department: r.department,
    title: r.title,
    summary: r.summary,
    payload: r.payload,
    payloadHash: r.payload_hash,
    evidence: r.evidence ?? [],
    costEstimate: r.cost_estimate,
    currency: r.currency,
    benefits: r.benefits ?? [],
    risks: r.risks ?? [],
    riskLevel: r.risk_level,
    requestedByType: r.requested_by_type,
    requestedById: r.requested_by_id,
    agentRunId: r.agent_run_id,
    origin: r.origin,
    status: r.status,
    decidedBy: r.decided_by,
    decidedAt: r.decided_at ? new Date(r.decided_at).toISOString() : null,
    decisionNote: r.decision_note,
    standingPermissionId: r.standing_permission_id,
    expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
    executionResult: r.execution_result,
    executedAt: r.executed_at ? new Date(r.executed_at).toISOString() : null,
    verification: r.verification,
    verified: r.verified,
    revisionOf: r.revision_of,
    relatedType: r.related_type,
    relatedId: r.related_id,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

async function recordEvent(db: TenantDb, approvalId: string, event: string, actor: Actor, data: Record<string, unknown> = {}): Promise<void> {
  await db.exec('INSERT INTO approval_events (company_id, approval_id, event, actor_type, actor_id, data) VALUES ($1, $2, $3, $4, $5, $6)', [
    db.companyId,
    approvalId,
    event,
    actor.kind,
    actorId(actor),
    JSON.stringify(data),
  ]);
}

export interface ProposalInput {
  actionType: string;
  title: string;
  summary: string;
  payload: Record<string, unknown>;
  evidence?: EvidenceRef[];
  costEstimate?: number | null;
  currency?: string | null;
  benefits?: string[];
  risks?: string[];
  agentRunId?: string | null;
  relatedType?: string;
  relatedId?: string;
  revisionOf?: string;
  expiresInHours?: number;
}

async function insertApproval(
  db: TenantDb,
  actor: Actor,
  handler: ActionHandler,
  input: ProposalInput,
  payload: Record<string, unknown>,
  extra: { origin: ApprovalOrigin; status: 'pending' | 'approved'; decidedBy?: string; note?: string; standingPermissionId?: string },
): Promise<Approval> {
  const row = await db.one(
    `INSERT INTO approvals (company_id, action_type, department, title, summary, payload, payload_hash, evidence, cost_estimate, currency,
        benefits, risks, risk_level, requested_by_type, requested_by_id, agent_run_id, origin, status, decided_by, decided_at, decision_note,
        standing_permission_id, expires_at, revision_of, related_type, related_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
        CASE WHEN $19::uuid IS NULL THEN NULL ELSE now() END, $20, $21,
        CASE WHEN $22::int IS NULL THEN NULL ELSE now() + make_interval(hours => $22::int) END, $23, $24, $25)
     RETURNING *`,
    [
      db.companyId,
      handler.type,
      handler.department,
      input.title.slice(0, 300),
      input.summary,
      JSON.stringify(payload),
      hashPayload(payload),
      json(input.evidence ?? []),
      input.costEstimate ?? handler.amountOf?.(payload) ?? null,
      input.currency ?? null,
      json(input.benefits ?? []),
      json(input.risks ?? []),
      handler.riskLevel,
      actor.kind,
      actorId(actor),
      input.agentRunId ?? (actor.kind === 'agent' ? (actor.runId ?? null) : null),
      extra.origin,
      extra.status,
      extra.decidedBy ?? null,
      extra.note ?? null,
      extra.standingPermissionId ?? null,
      input.expiresInHours ?? null,
      input.revisionOf ?? null,
      input.relatedType ?? null,
      input.relatedId ?? null,
    ],
  );
  return mapApproval(row);
}

function parsePayload(handler: ActionHandler, payload: unknown): Record<string, unknown> {
  const parsed = handler.payload.safeParse(payload);
  if (!parsed.success) throw badRequest(`Invalid scope for action ${handler.type}`, z.treeifyError(parsed.error));
  return parsed.data as Record<string, unknown>;
}

function requireHandler(type: string): ActionHandler {
  const h = handlers.get(type);
  if (!h) throw badRequest(`Unknown action type: ${type}`);
  return h;
}

/**
 * Create a proposal that waits for the Founder. Nothing is executed.
 * If an explicitly limited standing permission covers this exact action, the proposal is
 * created already-approved under that permission (still recorded, still audited).
 */
export async function proposeAction(db: TenantDb, actor: Actor, input: ProposalInput): Promise<Approval> {
  const handler = requireHandler(input.actionType);
  const payload = parsePayload(handler, input.payload);

  const permission = await findStandingPermission(db, handler, payload);
  if (permission) {
    const approval = await insertApproval(db, actor, handler, input, payload, {
      origin: 'standing_permission',
      status: 'approved',
      decidedBy: permission.created_by,
      note: `Pre-authorised by standing permission: ${permission.description}`,
      standingPermissionId: permission.id,
    });
    await recordEvent(db, approval.id, 'approved_by_standing_permission', actor, { standingPermissionId: permission.id });
    await audit(db, actor, {
      action: 'approval.standing_permission_used',
      entityType: 'approval',
      entityId: approval.id,
      summary: `"${approval.title}" authorised by standing permission "${permission.description}"`,
      data: { actionType: handler.type, standingPermissionId: permission.id },
    });
    // Pre-authorised by the Founder within explicit limits: execute now, exactly like an approved request.
    return executeApproval(db, approval.id);
  }

  const approval = await insertApproval(db, actor, handler, input, payload, { origin: actor.kind === 'user' ? 'user_request' : 'ai_proposal', status: 'pending' });
  await recordEvent(db, approval.id, 'proposed', actor);
  await audit(db, actor, {
    action: 'approval.proposed',
    entityType: 'approval',
    entityId: approval.id,
    summary: `Approval requested: ${approval.title}`,
    data: { actionType: handler.type, payloadHash: approval.payloadHash },
  });
  await notify(db, {
    kind: 'approval.requested',
    severity: handler.riskLevel === 'high' ? 'warning' : 'info',
    title: `Approval needed: ${approval.title}`,
    body: approval.summary.slice(0, 400),
    link: `/app/approvals?id=${approval.id}`,
    data: { approvalId: approval.id, actionType: handler.type },
  });
  await publishEvent(db, { companyId: db.companyId, type: 'approval.updated', data: { id: approval.id, status: 'pending' } });
  return approval;
}

export async function getApproval(db: TenantDb, id: string): Promise<Approval> {
  const row = await db.maybeOne('SELECT * FROM approvals WHERE id = $1', [id]);
  if (!row) throw notFound('Approval');
  return mapApproval(row);
}

export async function listApprovals(db: TenantDb, filter: { status?: string; department?: string; limit?: number } = {}): Promise<Approval[]> {
  const rows = await db.query(
    `SELECT * FROM approvals
     WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR department = $2)
     ORDER BY (status = 'pending') DESC, created_at DESC LIMIT $3`,
    [filter.status ?? null, filter.department ?? null, Math.min(filter.limit ?? 100, 500)],
  );
  return rows.map(mapApproval);
}

export async function getApprovalEvents(db: TenantDb, id: string) {
  return db.query('SELECT id, at, event, actor_type, actor_id, data FROM approval_events WHERE approval_id = $1 ORDER BY id', [id]);
}

function assertFounder(actor: Actor): asserts actor is Extract<Actor, { kind: 'user' }> {
  if (actor.kind !== 'user' || actor.role !== 'founder') throw forbidden('Only the Founder can approve or reject actions');
}

/**
 * Record the Founder's explicit Yes/No. On Yes the action is executed immediately
 * (unless `execute:false`), verified, and reported back.
 */
export async function decideApproval(
  db: TenantDb,
  actor: Actor,
  id: string,
  decision: 'approve' | 'reject',
  note?: string | null,
  opts: { execute?: boolean } = {},
): Promise<Approval> {
  assertFounder(actor);
  const current = await getApproval(db, id);
  if (current.status !== 'pending') throw new AppError('conflict', `This request was already ${current.status}`, 409);
  if (current.expiresAt && new Date(current.expiresAt) < new Date()) {
    await db.exec("UPDATE approvals SET status = 'expired' WHERE id = $1 AND status = 'pending'", [id]);
    throw new AppError('expired', 'This approval request has expired. Ask for a fresh proposal.', 409);
  }
  const status = decision === 'approve' ? 'approved' : 'rejected';
  const row = await db.maybeOne(
    `UPDATE approvals SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4
     WHERE id = $1 AND status = 'pending' RETURNING *`,
    [id, status, actor.userId, note ?? null],
  );
  if (!row) throw new AppError('conflict', 'This request was decided by someone else just now', 409);
  let approval = mapApproval(row);
  await recordEvent(db, id, status, actor, { note: note ?? null });
  await audit(db, actor, {
    action: `approval.${status}`,
    entityType: 'approval',
    entityId: id,
    summary: `Founder ${status} "${approval.title}"${note ? ` — ${note}` : ''}`,
    data: { actionType: approval.actionType, payloadHash: approval.payloadHash },
  });
  await runHooks(db, approval, status);
  await publishEvent(db, { companyId: db.companyId, type: 'approval.updated', data: { id, status } });

  if (status === 'rejected') {
    const handler = handlers.get(approval.actionType);
    if (handler?.onRejected) {
      await db.savepoint(() => handler.onRejected!({ db, approval, payload: approval.payload, note: note ?? null })).catch((err) =>
        console.error('[approval onRejected]', (err as Error).message),
      );
    }
    return approval;
  }
  if (opts.execute !== false) approval = await executeApproval(db, id);
  return approval;
}

/**
 * Execute an approved action exactly once. This is the ONLY code path that runs action handlers.
 */
export async function executeApproval(db: TenantDb, id: string): Promise<Approval> {
  const company = await db.one<{ emergency_stop: boolean }>('SELECT emergency_stop FROM companies WHERE id = $1', [db.companyId]);
  if (company.emergency_stop) throw new EmergencyStopError();

  const current = await getApproval(db, id);
  if (current.status === 'pending') throw new ApprovalRequiredError('The Founder has not approved this action yet');
  if (current.status !== 'approved' && current.status !== 'failed') {
    throw new ApprovalRequiredError(`This action cannot be executed because its approval is ${current.status}`);
  }
  if (!current.decidedBy || !current.decidedAt) throw new ApprovalRequiredError('No Founder decision is recorded for this action');
  const handler = handlers.get(current.actionType);
  if (!handler) throw new AppError('no_handler', `No executor is installed for ${current.actionType}`, 500);
  if (hashPayload(current.payload) !== current.payloadHash) {
    throw new ApprovalRequiredError('The approved scope does not match the stored action (integrity check failed)');
  }
  const payload = parsePayload(handler, current.payload);

  // Atomic single-use claim: a second concurrent executor gets no row.
  const claimed = await db.maybeOne("UPDATE approvals SET status = 'executing' WHERE id = $1 AND status IN ('approved', 'failed') RETURNING *", [id]);
  if (!claimed) throw new AppError('conflict', 'This action is already being executed', 409);
  const approval = mapApproval(claimed);
  const system: Actor = { kind: 'system', name: 'approval-engine' };
  await recordEvent(db, id, 'executing', system);

  let result: Record<string, unknown> | undefined;
  let failure: string | undefined;
  try {
    result = await db.savepoint(() => handler.execute({ db, approval, payload }));
  } catch (err) {
    failure = (err as Error).message ?? String(err);
  }

  if (failure !== undefined) {
    const failed = mapApproval(
      await db.one("UPDATE approvals SET status = 'failed', execution_result = $2, executed_at = now() WHERE id = $1 RETURNING *", [id, JSON.stringify({ error: failure })]),
    );
    await recordEvent(db, id, 'failed', system, { error: failure });
    await audit(db, system, { action: 'approval.execution_failed', entityType: 'approval', entityId: id, summary: `Execution failed for "${approval.title}": ${failure}` });
    await notify(db, {
      kind: 'approval.failed',
      severity: 'warning',
      title: `Could not complete: ${approval.title}`,
      body: `Your approval is recorded, but the action failed: ${failure}. Nothing else was done. You can retry from the Approval Center.`,
      link: `/app/approvals?id=${id}`,
      data: { approvalId: id },
    });
    await runHooks(db, failed, 'failed');
    await publishEvent(db, { companyId: db.companyId, type: 'approval.updated', data: { id, status: 'failed' } });
    return failed;
  }

  let verification: { verified: boolean | null; details: string } = { verified: null, details: 'No independent verification is defined for this action type.' };
  if (handler.verify) {
    try {
      verification = await handler.verify({ db, approval, payload, result: result! });
    } catch (err) {
      verification = { verified: false, details: `Verification errored: ${(err as Error).message}` };
    }
  }
  const done = mapApproval(
    await db.one("UPDATE approvals SET status = 'executed', execution_result = $2, executed_at = now(), verification = $3, verified = $4 WHERE id = $1 RETURNING *", [
      id,
      JSON.stringify(result ?? {}),
      JSON.stringify(verification),
      verification.verified,
    ]),
  );
  await recordEvent(db, id, 'executed', system, { result, verification });
  await audit(db, system, {
    action: 'approval.executed',
    entityType: 'approval',
    entityId: id,
    summary: `Executed "${approval.title}" under approval by founder ${approval.decidedBy}`,
    data: { actionType: approval.actionType, verified: verification.verified },
  });
  if (approval.origin !== 'founder_direct') {
    await notify(db, {
      kind: 'approval.executed',
      severity: verification.verified === false ? 'warning' : 'success',
      title: `Done: ${approval.title}`,
      body: verification.verified === false ? `Executed, but verification did not pass: ${verification.details}` : `Executed as approved. ${verification.details}`,
      link: `/app/approvals?id=${id}`,
      data: { approvalId: id },
    });
  }
  await runHooks(db, done, 'executed');
  await publishEvent(db, { companyId: db.companyId, type: 'approval.updated', data: { id, status: 'executed' } });
  return done;
}

/**
 * Entry point for user-initiated consequential actions.
 *  - Founder: their instruction is the explicit authorisation → recorded as a founder_direct approval and executed.
 *  - Anyone else (managers, employees, AI agents): creates a pending proposal for the Founder.
 */
export async function requestAction(db: TenantDb, actor: Actor, input: ProposalInput): Promise<{ approval: Approval; executed: boolean }> {
  if (actor.kind === 'user' && actor.role === 'founder') {
    const company = await db.one<{ emergency_stop: boolean }>('SELECT emergency_stop FROM companies WHERE id = $1', [db.companyId]);
    if (company.emergency_stop) throw new EmergencyStopError();
    const handler = requireHandler(input.actionType);
    const payload = parsePayload(handler, input.payload);
    const approval = await insertApproval(db, actor, handler, input, payload, {
      origin: 'founder_direct',
      status: 'approved',
      decidedBy: actor.userId,
      note: 'Initiated directly by the Founder',
    });
    await recordEvent(db, approval.id, 'founder_direct', actor);
    await audit(db, actor, {
      action: 'approval.founder_direct',
      entityType: 'approval',
      entityId: approval.id,
      summary: `Founder directly authorised: ${approval.title}`,
      data: { actionType: handler.type, payloadHash: approval.payloadHash },
    });
    const done = await executeApproval(db, approval.id);
    return { approval: done, executed: done.status === 'executed' };
  }
  // Pending for the Founder — unless a standing permission covered it, in which case it has already been executed.
  const approval = await proposeAction(db, actor, input);
  return { approval, executed: approval.status === 'executed' };
}

export async function cancelApproval(db: TenantDb, actor: Actor, id: string, reason?: string): Promise<Approval> {
  const row = await db.maybeOne("UPDATE approvals SET status = 'cancelled' WHERE id = $1 AND status IN ('pending', 'approved', 'failed') RETURNING *", [id]);
  if (!row) throw new AppError('conflict', 'Only pending, approved-but-not-run or failed requests can be cancelled', 409);
  await recordEvent(db, id, 'cancelled', actor, { reason: reason ?? null });
  await audit(db, actor, { action: 'approval.cancelled', entityType: 'approval', entityId: id, summary: `Cancelled "${row.title}"${reason ? ` — ${reason}` : ''}` });
  await publishEvent(db, { companyId: db.companyId, type: 'approval.updated', data: { id, status: 'cancelled' } });
  return mapApproval(row);
}

/** Pending requests past their expiry become `expired` (i.e. NOT approved). */
export async function expireApprovals(db: TenantDb): Promise<number> {
  const rows = await db.query<{ id: string; title: string }>(
    "UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < now() RETURNING id, title",
  );
  for (const r of rows) {
    await recordEvent(db, r.id, 'expired', { kind: 'system', name: 'approval-engine' });
    await audit(db, { kind: 'system', name: 'approval-engine' }, { action: 'approval.expired', entityType: 'approval', entityId: r.id, summary: `"${r.title}" expired without a decision — nothing was executed` });
  }
  return rows.length;
}

// ------------------------- standing (recurring, explicitly limited) permissions -------------------------

export interface StandingPermissionInput {
  actionType: string;
  description: string;
  constraints?: Record<string, string | number | boolean>;
  maxAmount?: number | null;
  maxPerDay?: number;
  validDays: number;
}

export async function createStandingPermission(db: TenantDb, actor: Actor, input: StandingPermissionInput) {
  assertFounder(actor);
  requireHandler(input.actionType);
  if (input.validDays < 1 || input.validDays > 365) throw badRequest('A standing permission must be valid for 1 to 365 days');
  const row = await db.one(
    `INSERT INTO standing_permissions (company_id, action_type, description, constraints, max_amount, max_per_day, valid_until, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7::int), $8) RETURNING *`,
    [db.companyId, input.actionType, input.description, JSON.stringify(input.constraints ?? {}), input.maxAmount ?? null, input.maxPerDay ?? 1, input.validDays, actor.userId],
  );
  await audit(db, actor, {
    action: 'standing_permission.created',
    entityType: 'standing_permission',
    entityId: row.id,
    summary: `Founder created standing permission for ${input.actionType}: ${input.description}`,
    data: { constraints: input.constraints ?? {}, maxAmount: input.maxAmount ?? null, maxPerDay: input.maxPerDay ?? 1, validDays: input.validDays },
  });
  return row;
}

export async function revokeStandingPermission(db: TenantDb, actor: Actor, id: string) {
  assertFounder(actor);
  const row = await db.maybeOne("UPDATE standing_permissions SET status = 'revoked', revoked_at = now() WHERE id = $1 AND status = 'active' RETURNING *", [id]);
  if (!row) throw notFound('Standing permission');
  await audit(db, actor, { action: 'standing_permission.revoked', entityType: 'standing_permission', entityId: id, summary: `Founder revoked standing permission: ${row.description}` });
  return row;
}

export async function listStandingPermissions(db: TenantDb) {
  return db.query('SELECT * FROM standing_permissions ORDER BY created_at DESC');
}

async function findStandingPermission(db: TenantDb, handler: ActionHandler, payload: Record<string, unknown>) {
  const candidates = await db.query<any>(
    `SELECT sp.* FROM standing_permissions sp JOIN users u ON u.id = sp.created_by
     WHERE sp.action_type = $1 AND sp.status = 'active' AND sp.valid_from <= now() AND sp.valid_until > now()
       AND u.role = 'founder' AND u.status = 'active'
     ORDER BY sp.created_at`,
    [handler.type],
  );
  for (const p of candidates) {
    if (p.max_amount !== null) {
      const amount = handler.amountOf?.(payload);
      if (amount === null || amount === undefined || amount > p.max_amount) continue;
    }
    const constraints = (p.constraints ?? {}) as Record<string, unknown>;
    if (!Object.entries(constraints).every(([k, v]) => payload[k] === v)) continue;
    const used = await db.one<{ n: number }>(
      "SELECT count(*)::int AS n FROM approvals WHERE standing_permission_id = $1 AND created_at >= date_trunc('day', now())",
      [p.id],
    );
    if (used.n >= p.max_per_day) continue;
    return p;
  }
  return null;
}
