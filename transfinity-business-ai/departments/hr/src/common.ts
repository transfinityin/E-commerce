import { randomBytes } from 'node:crypto';
import { actorId, type Actor, type Approval } from '@transfinity/shared';
import type { TenantDb } from '@transfinity/database';
import { executeApproval, proposeAction, type ProposalInput } from '@transfinity/approval-engine';

/** Stages in which an application is still being considered. */
export const ACTIVE_STAGES = ['applied', 'screening', 'assessment', 'interview', 'shortlisted'] as const;
/** Stages a person may set directly. Offered / hired / rejected only happen through an approved action. */
export const MANUAL_STAGES = ['applied', 'screening', 'assessment', 'interview', 'shortlisted', 'withdrawn'] as const;
export const ALL_STAGES = ['applied', 'screening', 'assessment', 'interview', 'shortlisted', 'offered', 'hired', 'rejected', 'withdrawn'] as const;
export const OPEN_TASK_STATUSES = ['open', 'in_progress', 'blocked'] as const;

export const SYSTEM_ACTOR: Actor = { kind: 'system', name: 'approval-engine' };
export const CAREERS_ACTOR: Actor = { kind: 'system', name: 'careers-page' };
export const HR_AGENT: Actor = { kind: 'agent', agentId: 'hr' };

export function actorLabel(actor: Actor): string {
  if (actor.kind === 'user') return actor.name ?? 'Team member';
  if (actor.kind === 'agent') return `AI ${actor.agentId.toUpperCase()} agent`;
  return actor.name === 'careers-page' ? 'Careers page' : actor.name === 'approval-engine' ? 'Approved action' : actor.name;
}

/** Append one line to an application's timeline (who / when / why). */
export async function addApplicationEvent(
  db: TenantDb,
  actor: Actor,
  applicationId: string,
  e: { event: string; fromStage?: string | null; toStage?: string | null; reason?: string | null; approvalId?: string | null; actorName?: string },
): Promise<void> {
  await db.exec(
    `INSERT INTO hr_application_events (company_id, application_id, event, from_stage, to_stage, actor_type, actor_id, actor_name, reason, approval_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [db.companyId, applicationId, e.event, e.fromStage ?? null, e.toStage ?? null, actor.kind, actorId(actor), e.actorName ?? actorLabel(actor), e.reason ?? null, e.approvalId ?? null],
  );
}

export async function addTaskUpdate(
  db: TenantDb,
  actor: Actor,
  taskId: string,
  u: { kind: 'assigned' | 'progress' | 'status' | 'comment' | 'change' | 'escalation'; progress?: number | null; status?: string | null; note?: string | null; approvalId?: string | null; actorName?: string },
): Promise<void> {
  await db.exec(
    `INSERT INTO hr_task_updates (company_id, task_id, kind, actor_type, actor_id, actor_name, progress, status, note, approval_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [db.companyId, taskId, u.kind, actor.kind, actorId(actor), u.actorName ?? actorLabel(actor), u.progress ?? null, u.status ?? null, u.note ?? null, u.approvalId ?? null],
  );
}

/** Name of the Founder who decided an approval (used in timelines so "who" is a person, not an id). */
export async function deciderName(db: TenantDb, approval: Approval): Promise<string> {
  if (!approval.decidedBy) return 'Founder';
  const u = await db.maybeOne<{ name: string }>('SELECT name FROM users WHERE id = $1', [approval.decidedBy]);
  return u ? `${u.name} (Founder)` : 'Founder';
}

/**
 * Put a request in front of the Founder WITHOUT executing it, whoever asks (used for
 * recommendations and escalation options, where the point is that the Founder reviews first).
 * An explicitly limited standing permission, if one covers the action, still applies.
 */
export async function proposePending(db: TenantDb, actor: Actor, input: ProposalInput): Promise<Approval> {
  const approval = await proposeAction(db, actor, input);
  return approval.status === 'approved' ? executeApproval(db, approval.id) : approval;
}

const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function newReference(): string {
  const bytes = randomBytes(8);
  let out = '';
  for (const b of bytes) out += REF_ALPHABET[b % REF_ALPHABET.length];
  return `APP-${out}`;
}

export interface HrSettings {
  leaveAllowances: Record<string, number>;
  onboardingTemplate: string[];
}
export async function getSettings(db: TenantDb): Promise<HrSettings> {
  const row = await db.maybeOne<any>('SELECT leave_allowances, onboarding_template FROM hr_settings WHERE company_id = $1', [db.companyId]);
  return { leaveAllowances: row?.leave_allowances ?? {}, onboardingTemplate: row?.onboarding_template ?? [] };
}

export const money = (n: number | null | undefined, currency: string): string =>
  n === null || n === undefined ? '' : `${currency} ${new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', { maximumFractionDigits: 2 }).format(n)}`;
