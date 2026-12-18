import { z } from 'zod';
import { AppError, DEPARTMENTS, ROLE_SETS, ROLES, forbidden, isDepartmentId, notFound, type DepartmentId } from '@transfinity/shared';
import { createTeamUser, verifyPassword } from '@transfinity/auth';
import { audit, notify, publishEvent, verifyAuditChain, withSystem } from '@transfinity/database';
import { getProfile, updateProfile } from '@transfinity/company-memory';
import { getDepartment, idParams, installedDepartments, type RouteKit } from '@transfinity/department-kit';
import { exportCompanyData } from '@transfinity/platform';

export function companyRoutes(kit: RouteKit): void {
  kit.route({
    method: 'GET',
    path: '/company',
    roles: ROLE_SETS.everyone,
    async handler({ db, user }) {
      const company = await db.one('SELECT * FROM companies WHERE id = $1', [db.companyId]);
      // Profile holds confidential Founder answers (budget, revenue): managers and above only.
      const profile = ROLE_SETS.managers.includes(user.role) ? await getProfile(db) : {};
      return { company, profile };
    },
  });

  kit.route({
    method: 'PATCH',
    path: '/company',
    roles: ROLE_SETS.admins,
    body: z.object({
      name: z.string().min(2).max(120).optional(),
      uiMode: z.enum(['simple', 'advanced']).optional(),
      language: z.enum(['en', 'ta']).optional(),
      timezone: z.string().max(60).optional(),
      currency: z.string().length(3).optional(),
      aiProvider: z.enum(['rules', 'server']).optional(),
      aiModel: z.string().max(80).nullable().optional(),
      careersEnabled: z.boolean().optional(),
    }),
    async handler({ db, body, actor }) {
      if (body.timezone) {
        try {
          new Intl.DateTimeFormat('en', { timeZone: body.timezone });
        } catch {
          throw new AppError('bad_request', 'Unknown timezone', 400);
        }
      }
      const row = await db.update('companies', db.companyId, {
        name: body.name,
        ui_mode: body.uiMode,
        language: body.language,
        timezone: body.timezone,
        currency: body.currency?.toUpperCase(),
        ai_provider: body.aiProvider === undefined ? undefined : body.aiProvider === 'rules' ? 'rules' : null,
        ai_model: body.aiModel,
        careers_enabled: body.careersEnabled,
      });
      await audit(db, actor, { action: 'company.settings_changed', entityType: 'company', entityId: db.companyId, summary: 'Company settings updated', data: body });
      return row;
    },
  });

  kit.route({
    method: 'PATCH',
    path: '/company/profile',
    roles: ROLE_SETS.admins,
    body: z.record(z.string().regex(/^[a-z0-9_]{1,60}$/), z.any()),
    async handler({ db, body, actor }) {
      const profile = await updateProfile(db, body);
      await audit(db, actor, { action: 'company.profile_changed', entityType: 'company', entityId: db.companyId, summary: `Profile fields updated: ${Object.keys(body).join(', ')}` });
      return profile;
    },
  });

  // ---- Emergency Stop: any founder/admin can pull it; only the Founder can release it ----
  kit.route({
    method: 'POST',
    path: '/company/emergency-stop',
    roles: ROLE_SETS.admins,
    body: z.object({ active: z.boolean(), reason: z.string().max(500).optional() }),
    async handler({ db, body, actor, user }) {
      if (!body.active && user.role !== 'founder') throw forbidden('Only the Founder can release the Emergency Stop');
      const row = await db.one(
        `UPDATE companies SET emergency_stop = $2, emergency_stop_at = CASE WHEN $2 THEN now() ELSE NULL END,
           emergency_stop_by = CASE WHEN $2 THEN $3::uuid ELSE NULL END, emergency_stop_reason = CASE WHEN $2 THEN $4 ELSE NULL END
         WHERE id = $1 RETURNING emergency_stop, emergency_stop_at, emergency_stop_reason`,
        [db.companyId, body.active, user.id, body.reason ?? null],
      );
      await audit(db, actor, {
        action: body.active ? 'emergency_stop.activated' : 'emergency_stop.released',
        entityType: 'company',
        entityId: db.companyId,
        summary: body.active ? `EMERGENCY STOP activated${body.reason ? `: ${body.reason}` : ''}` : 'Emergency Stop released by the Founder',
      });
      await notify(db, {
        kind: 'emergency_stop',
        severity: body.active ? 'critical' : 'info',
        audience: 'managers',
        title: body.active ? 'Emergency Stop is ACTIVE' : 'Emergency Stop released',
        body: body.active ? 'All AI runs, approved-action execution and outbound messages are halted until the Founder releases it.' : 'AI activity can resume.',
        link: '/app/settings',
      });
      await publishEvent(db, { companyId: db.companyId, type: 'company.updated', data: { emergencyStop: body.active } });
      return row;
    },
  });

  // ---- team ----
  kit.route({
    method: 'GET',
    path: '/company/users',
    roles: ROLE_SETS.admins,
    handler: ({ db }) => db.query('SELECT id, email, name, role, status, mfa_enabled, last_login_at, created_at FROM users ORDER BY created_at'),
  });
  kit.route({
    method: 'POST',
    path: '/company/users',
    roles: ROLE_SETS.admins,
    body: z.object({ email: z.email().max(200), name: z.string().min(2).max(120), role: z.enum(ROLES), password: z.string().min(10).max(200) }),
    handler: ({ db, body, user }) => createTeamUser(db, user, body),
  });
  kit.route({
    method: 'PATCH',
    path: '/company/users/:id',
    roles: ROLE_SETS.admins,
    params: idParams,
    body: z.object({ role: z.enum(ROLES).optional(), status: z.enum(['active', 'disabled']).optional(), name: z.string().min(2).max(120).optional() }),
    async handler({ db, body, params, user, actor }) {
      const target = await db.maybeOne<any>('SELECT id, role, status FROM users WHERE id = $1', [params.id]);
      if (!target) throw notFound('User');
      if ((target.role === 'founder' || body.role === 'founder') && user.role !== 'founder') throw forbidden('Only a Founder can change Founder accounts');
      if (target.role === 'founder' && (body.status === 'disabled' || (body.role && body.role !== 'founder'))) {
        const founders = await db.one<{ n: number }>("SELECT count(*)::int AS n FROM users WHERE role = 'founder' AND status = 'active'");
        if (founders.n <= 1) throw new AppError('conflict', 'A company must keep at least one active Founder', 409);
      }
      const row = await db.update('users', params.id, { role: body.role, status: body.status, name: body.name });
      if (body.status === 'disabled') await withSystem((sdb) => sdb.exec('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [params.id]));
      await audit(db, actor, { action: 'user.updated', entityType: 'user', entityId: params.id, summary: `User updated: ${JSON.stringify(body)}` });
      return { id: row!.id, role: row!.role, status: row!.status, name: row!.name };
    },
  });

  // ---- departments ----
  kit.route({
    method: 'GET',
    path: '/departments',
    roles: ROLE_SETS.everyone,
    async handler({ db }) {
      const rows = await db.query<{ department_id: string; enabled: boolean }>('SELECT department_id, enabled FROM company_departments');
      const enabled = new Map(rows.map((r) => [r.department_id, r.enabled]));
      return DEPARTMENTS.map((d) => {
        const mod = getDepartment(d.id);
        return { ...d, installed: Boolean(mod), enabled: enabled.get(d.id) ?? true, description: mod?.description ?? '', features: mod?.features ?? [], hasUi: Boolean(mod?.ui?.resources.length) };
      });
    },
  });
  kit.route({
    method: 'PATCH',
    path: '/departments/:id',
    roles: ROLE_SETS.admins,
    params: z.object({ id: z.string() }),
    body: z.object({ enabled: z.boolean() }),
    async handler({ db, params, body, actor }) {
      if (!isDepartmentId(params.id)) throw notFound('Department');
      if (params.id === 'ceo' && !body.enabled) throw new AppError('bad_request', 'The AI CEO cannot be switched off (use Emergency Stop to halt all AI activity)', 400);
      await db.exec(
        'INSERT INTO company_departments (company_id, department_id, enabled) VALUES ($1, $2, $3) ON CONFLICT (company_id, department_id) DO UPDATE SET enabled = EXCLUDED.enabled',
        [db.companyId, params.id, body.enabled],
      );
      await audit(db, actor, { action: 'department.toggled', entityType: 'department', entityId: params.id, summary: `${params.id} department ${body.enabled ? 'enabled' : 'disabled'}` });
      return { id: params.id, enabled: body.enabled };
    },
  });
  kit.route({
    method: 'GET',
    path: '/departments/:id/dashboard',
    params: z.object({ id: z.string() }),
    async handler({ db, params, company }) {
      const mod = isDepartmentId(params.id) ? getDepartment(params.id as DepartmentId) : undefined;
      if (!mod) throw notFound('Department');
      const row = await db.maybeOne<{ enabled: boolean }>('SELECT enabled FROM company_departments WHERE department_id = $1', [params.id]);
      if (row && !row.enabled) throw new AppError('department_disabled', 'This department is switched off for your company', 403);
      return { ...(await mod.dashboard(db, company)), features: mod.features, name: mod.name, description: mod.description };
    },
  });
  kit.route({
    method: 'GET',
    path: '/departments/:id/ui',
    roles: ROLE_SETS.everyone,
    params: z.object({ id: z.string() }),
    async handler({ params }) {
      const mod = isDepartmentId(params.id) ? getDepartment(params.id as DepartmentId) : undefined;
      if (!mod) throw notFound('Department');
      return { id: mod.id, name: mod.name, description: mod.description, features: mod.features, ui: mod.ui ?? { resources: [] } };
    },
  });
  kit.route({
    method: 'GET',
    path: '/platform/features',
    roles: ROLE_SETS.everyone,
    handler: async () => installedDepartments().map((d) => ({ id: d.id, name: d.name, features: d.features })),
  });

  // ---- audit trail ----
  kit.route({
    method: 'GET',
    path: '/audit',
    roles: ROLE_SETS.admins,
    query: z.object({ entityType: z.string().optional(), entityId: z.string().optional(), action: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).optional(), before: z.coerce.number().int().optional() }),
    handler: ({ db, query }) =>
      db.query(
        `SELECT id, at, actor_type, actor_id, action, entity_type, entity_id, summary, data, hash FROM audit_logs
         WHERE ($1::text IS NULL OR entity_type = $1) AND ($2::text IS NULL OR entity_id = $2) AND ($3::text IS NULL OR action LIKE $3 || '%')
           AND ($4::bigint IS NULL OR id < $4)
         ORDER BY id DESC LIMIT $5`,
        [query.entityType ?? null, query.entityId ?? null, query.action ?? null, query.before ?? null, query.limit ?? 100],
      ),
  });
  kit.route({ method: 'GET', path: '/audit/verify', roles: ROLE_SETS.admins, handler: ({ db }) => verifyAuditChain(db) });

  // ---- data export & deletion (Founder only) ----
  kit.route({
    method: 'POST',
    path: '/data/export',
    roles: ROLE_SETS.founder,
    rateLimit: 5,
    async handler({ db, actor, user, reply }) {
      const data = await exportCompanyData(db);
      await db.exec("INSERT INTO data_requests (company_id, kind, status, requested_by, completed_at, detail) VALUES ($1, 'export', 'completed', $2, now(), $3)", [
        db.companyId,
        user.id,
        JSON.stringify({ tables: Object.keys(data.tables).length }),
      ]);
      await audit(db, actor, { action: 'data.exported', entityType: 'company', entityId: db.companyId, summary: `Full company data export generated (${Object.keys(data.tables).length} tables)` });
      reply.header('Content-Disposition', `attachment; filename="transfinity-export-${data.exportedAt.slice(0, 10)}.json"`);
      return data;
    },
  });
  kit.route({
    method: 'POST',
    path: '/data/deletion-request',
    roles: ROLE_SETS.founder,
    rateLimit: 5,
    body: z.object({ confirmCompanyName: z.string(), password: z.string() }),
    async handler({ db, body, actor, user }) {
      const company = await db.one<{ name: string }>('SELECT name FROM companies WHERE id = $1', [db.companyId]);
      if (body.confirmCompanyName.trim() !== company.name) throw new AppError('bad_request', 'Type the exact company name to confirm deletion', 400);
      const row = await db.one<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [user.id]);
      if (!(await verifyPassword(body.password, row.password_hash))) throw new AppError('unauthorized', 'Incorrect password', 401);
      await db.exec('UPDATE companies SET deletion_requested_at = now(), emergency_stop = true, emergency_stop_reason = $2 WHERE id = $1', [db.companyId, 'Company deletion requested']);
      await db.exec("INSERT INTO data_requests (company_id, kind, requested_by) VALUES ($1, 'deletion', $2)", [db.companyId, user.id]);
      await audit(db, actor, { action: 'data.deletion_requested', entityType: 'company', entityId: db.companyId, summary: 'Founder requested permanent deletion of all company data' });
      const days = Number(process.env.DELETION_GRACE_DAYS ?? 7);
      return { scheduled: true, graceDays: days, message: `All company data will be permanently deleted after ${days} day(s). You can cancel until then.` };
    },
  });
  kit.route({
    method: 'POST',
    path: '/data/deletion-cancel',
    roles: ROLE_SETS.founder,
    async handler({ db, actor }) {
      await db.exec('UPDATE companies SET deletion_requested_at = NULL WHERE id = $1', [db.companyId]);
      await db.exec("UPDATE data_requests SET status = 'cancelled', completed_at = now() WHERE kind = 'deletion' AND status = 'requested'");
      await audit(db, actor, { action: 'data.deletion_cancelled', entityType: 'company', entityId: db.companyId, summary: 'Deletion request cancelled. Emergency Stop stays active until released.' });
      return { cancelled: true };
    },
  });
}
