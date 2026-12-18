import { z } from 'zod';
import { AppError, ROLE_SETS, forbidden } from '@transfinity/shared';
import {
  cancelApproval,
  createStandingPermission,
  decideApproval,
  executeApproval,
  getApproval,
  getApprovalEvents,
  listActions,
  listApprovals,
  listStandingPermissions,
  revokeStandingPermission,
} from '@transfinity/approval-engine';
import { idParams, type RouteKit } from '@transfinity/department-kit';

/**
 * Approval Center API. Only a Founder can decide; managers/admins can see the queue.
 */
export function approvalRoutes(kit: RouteKit): void {
  kit.route({
    method: 'GET',
    path: '/approvals',
    query: z.object({ status: z.string().optional(), department: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).optional() }),
    async handler({ db, query }) {
      const items = await listApprovals(db, query);
      const counts = await db.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM approvals GROUP BY status');
      return { items, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) };
    },
  });

  kit.route({
    method: 'GET',
    path: '/approvals/:id',
    params: idParams,
    async handler({ db, params }) {
      const approval = await getApproval(db, params.id);
      const events = await getApprovalEvents(db, params.id);
      const messages = await db.query('SELECT id, channel, to_address, to_name, subject, body, status, provider, error, created_at, sent_at FROM outbound_messages WHERE approval_id = $1 ORDER BY created_at', [params.id]);
      const decider = approval.decidedBy ? await db.maybeOne('SELECT id, name, email, role FROM users WHERE id = $1', [approval.decidedBy]) : null;
      return { approval, events, messages, decider };
    },
  });

  // The Founder's explicit Yes / No.
  kit.route({
    method: 'POST',
    path: '/approvals/:id/decision',
    roles: ROLE_SETS.founder,
    params: idParams,
    body: z.object({ decision: z.enum(['approve', 'reject']), note: z.string().max(2000).optional() }),
    handler: ({ db, actor, params, body }) => decideApproval(db, actor, params.id, body.decision, body.note),
  });

  kit.route({
    method: 'POST',
    path: '/approvals/:id/retry',
    roles: ROLE_SETS.founder,
    params: idParams,
    async handler({ db, params }) {
      const a = await getApproval(db, params.id);
      if (a.status !== 'failed' && a.status !== 'approved') throw new AppError('conflict', 'Only failed (or approved but not yet run) actions can be retried', 409);
      return executeApproval(db, params.id);
    },
  });

  kit.route({
    method: 'POST',
    path: '/approvals/:id/cancel',
    params: idParams,
    body: z.object({ reason: z.string().max(500).optional() }),
    async handler({ db, actor, params, body, user }) {
      const a = await getApproval(db, params.id);
      if (user.role !== 'founder' && a.requestedById !== user.id) throw forbidden('Only the Founder or the person who made the request can cancel it');
      return cancelApproval(db, actor, params.id, body.reason);
    },
  });

  kit.route({
    method: 'GET',
    path: '/approvals-meta/actions',
    handler: async () => listActions().map((a) => ({ type: a.type, department: a.department, title: a.title, description: a.description, riskLevel: a.riskLevel })),
  });

  // ---- explicitly limited recurring permissions (default: none) ----
  kit.route({ method: 'GET', path: '/standing-permissions', handler: ({ db }) => listStandingPermissions(db) });
  kit.route({
    method: 'POST',
    path: '/standing-permissions',
    roles: ROLE_SETS.founder,
    body: z.object({
      actionType: z.string(),
      description: z.string().min(5).max(300),
      constraints: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      maxAmount: z.number().positive().nullable().optional(),
      maxPerDay: z.number().int().min(1).max(100).optional(),
      validDays: z.number().int().min(1).max(365),
    }),
    handler: ({ db, actor, body }) => createStandingPermission(db, actor, body),
  });
  kit.route({ method: 'DELETE', path: '/standing-permissions/:id', roles: ROLE_SETS.founder, params: idParams, handler: ({ db, actor, params }) => revokeStandingPermission(db, actor, params.id) });

  // ---- outbox: every external message ever queued (each one under an approval) ----
  kit.route({
    method: 'GET',
    path: '/outbox',
    handler: ({ db }) =>
      db.query(
        `SELECT m.id, m.channel, m.to_address, m.to_name, m.subject, m.body, m.status, m.provider, m.error, m.created_at, m.sent_at, m.approval_id, a.title AS approval_title
         FROM outbound_messages m JOIN approvals a ON a.id = m.approval_id ORDER BY m.created_at DESC LIMIT 200`,
      ),
  });
}
