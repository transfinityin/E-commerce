import { actorId, type Actor } from '@transfinity/shared';
import type { TenantDb } from './db';

export interface AuditInput {
  action: string;
  entityType?: string;
  entityId?: string;
  summary?: string;
  data?: Record<string, unknown>;
  ip?: string;
}

/** Append an audit record. The hash chain is maintained by a database trigger. */
export async function audit(db: TenantDb, actor: Actor, input: AuditInput): Promise<void> {
  await db.exec(
    `INSERT INTO audit_logs (company_id, actor_type, actor_id, action, entity_type, entity_id, summary, data, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      db.companyId,
      actor.kind,
      actorId(actor),
      input.action,
      input.entityType ?? null,
      input.entityId ?? null,
      input.summary ?? '',
      JSON.stringify(input.data ?? {}),
      input.ip ?? null,
    ],
  );
}

export async function verifyAuditChain(db: TenantDb): Promise<{ intact: boolean; brokenAt: number | null }> {
  const row = await db.one<{ broken: number | null }>('SELECT app.verify_audit_chain($1) AS broken', [db.companyId]);
  return { intact: row.broken === null, brokenAt: row.broken };
}
