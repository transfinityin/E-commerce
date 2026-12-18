import type { FastifyInstance, FastifyRequest } from 'fastify';
import { forbidden, unauthorized } from '@transfinity/shared';
import { withSystem } from '@transfinity/database';
import { installedDepartments, sessionOf } from '@transfinity/department-kit';
import { INTEGRATIONS, serverIntegrationStatus } from '@transfinity/integrations';
import { configuredProviderId } from '@transfinity/ai-core';

/**
 * Platform administrator dashboard. Operators see tenant METADATA and system health only —
 * never a company's business records, memory, documents or financials.
 */
function requireAdmin(req: FastifyRequest) {
  const session = sessionOf(req);
  if (!session || session.mfaPending) throw unauthorized();
  if (!session.user.isPlatformAdmin) throw forbidden('Platform administrator access required');
  return session.user;
}

export function adminRoutes(app: FastifyInstance): void {
  app.get('/api/v1/admin/overview', async (req) => {
    requireAdmin(req);
    return withSystem(async (db) => {
      const totals = await db.one(
        `SELECT (SELECT count(*)::int FROM companies) AS companies,
                (SELECT count(*)::int FROM companies WHERE onboarding_status = 'completed') AS onboarded,
                (SELECT count(*)::int FROM companies WHERE emergency_stop) AS emergency_stopped,
                (SELECT count(*)::int FROM users) AS users,
                (SELECT count(*)::int FROM sessions WHERE revoked_at IS NULL AND expires_at > now()) AS active_sessions,
                (SELECT count(*)::int FROM agent_runs WHERE started_at > now() - interval '24 hours') AS agent_runs_24h,
                (SELECT count(*)::int FROM approvals WHERE status = 'pending') AS pending_approvals`,
      );
      const jobs = await db.query('SELECT status, count(*)::int AS n FROM jobs GROUP BY status ORDER BY status');
      const deadJobs = await db.query("SELECT id, type, attempts, last_error, created_at FROM jobs WHERE status = 'dead' ORDER BY created_at DESC LIMIT 20");
      const migrations = await db.query('SELECT name, applied_at FROM schema_migrations ORDER BY name');
      return {
        totals,
        jobs,
        deadJobs,
        migrations,
        aiProvider: configuredProviderId(),
        departments: installedDepartments().map((d) => ({ id: d.id, name: d.name, features: d.features })),
        integrations: INTEGRATIONS.map((i) => ({ id: i.id, name: i.name, implementation: i.implementation, active: Boolean(serverIntegrationStatus()[i.id]) })),
      };
    });
  });

  app.get('/api/v1/admin/companies', async (req) => {
    requireAdmin(req);
    return withSystem((db) =>
      db.query(
        `SELECT c.id, c.name, c.slug, c.plan, c.onboarding_status, c.ui_mode, c.emergency_stop, c.deletion_requested_at, c.created_at,
                (SELECT count(*)::int FROM users u WHERE u.company_id = c.id) AS users
         FROM companies c ORDER BY c.created_at DESC LIMIT 500`,
      ),
    );
  });
}
