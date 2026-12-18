import { ApprovalRequiredError, type Approval } from '@transfinity/shared';
import { enqueueJob, type TenantDb } from '@transfinity/database';

export interface OutboundMessageInput {
  channel: 'email' | 'whatsapp' | 'sms';
  to: string;
  toName?: string;
  subject?: string;
  body: string;
  relatedType?: string;
  relatedId?: string;
}

/**
 * Queue an external message. Callable only from inside an action handler: the database
 * trigger on outbound_messages rejects the insert unless `approval` is currently executing.
 * Delivery happens in the `message.send` job through the configured channel adapter.
 */
export async function queueOutboundMessage(db: TenantDb, approval: Approval, msg: OutboundMessageInput): Promise<{ messageId: string }> {
  if (!approval?.id) throw new ApprovalRequiredError('External messages can only be sent under a Founder approval');
  const row = await db.one<{ id: string }>(
    `INSERT INTO outbound_messages (company_id, approval_id, channel, to_address, to_name, subject, body, related_type, related_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [db.companyId, approval.id, msg.channel, msg.to, msg.toName ?? null, msg.subject ?? null, msg.body, msg.relatedType ?? null, msg.relatedId ?? null],
  );
  await enqueueJob(db, 'message.send', { messageId: row.id });
  return { messageId: row.id };
}

/** Verification helper for message-sending actions: every message queued under the approval exists and none failed. */
export async function verifyOutboundMessages(db: TenantDb, approvalId: string, expected: number): Promise<{ verified: boolean; details: string }> {
  const rows = await db.query<{ status: string }>('SELECT status FROM outbound_messages WHERE approval_id = $1', [approvalId]);
  const failed = rows.filter((r) => r.status === 'failed').length;
  if (rows.length !== expected) return { verified: false, details: `Expected ${expected} message(s) but found ${rows.length}.` };
  if (failed > 0) return { verified: false, details: `${failed} message(s) failed to send.` };
  return { verified: true, details: `${rows.length} message(s) recorded in the outbox; delivery status is tracked per message.` };
}
