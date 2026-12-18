import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { AppError, badRequest, unauthorized } from '@transfinity/shared';
import {
  assertPasswordStrength,
  beginMfaEnrollment,
  confirmMfaEnrollment,
  disableMfa,
  hashPassword,
  login,
  logout,
  registerCompany,
  revokeAllSessions,
  verifyMfaForSession,
  verifyPassword,
} from '@transfinity/auth';
import { audit, withSystem, withTenant } from '@transfinity/database';
import { requireUser, sessionOf } from '@transfinity/department-kit';

const COOKIE = 'tf_session';
const P = '/api/v1/auth';
const tight = { config: { rateLimit: { max: Number(process.env.AUTH_RATE_LIMIT_PER_MINUTE ?? 12), timeWindow: '1 minute' } } };

function setCookie(reply: FastifyReply, token: string): void {
  reply.setCookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.COOKIE_SECURE === 'true',
    path: '/',
    maxAge: Number(process.env.SESSION_DAYS ?? 14) * 86400,
  });
}

function body<T>(schema: z.ZodType<T>, value: unknown): T {
  const res = schema.safeParse(value ?? {});
  if (!res.success) throw badRequest(z.prettifyError(res.error));
  return res.data;
}

async function companySummary(companyId: string | null) {
  if (!companyId) return null;
  return withTenant(companyId, (db) =>
    db.one(
      'SELECT id, name, slug, industry, business_type, currency, timezone, language, ui_mode, onboarding_status, emergency_stop, emergency_stop_reason, careers_enabled, deletion_requested_at FROM companies WHERE id = $1',
      [companyId],
    ),
  );
}

export function authRoutes(app: FastifyInstance): void {
  app.post(`${P}/register`, tight, async (req, reply) => {
    const input = body(
      z.object({
        companyName: z.string().min(2).max(120),
        founderName: z.string().min(2).max(120),
        email: z.string().max(200),
        password: z.string().min(10).max(200),
        industry: z.string().max(120).optional(),
        language: z.enum(['en', 'ta']).optional(),
        currency: z.string().length(3).optional(),
        timezone: z.string().max(60).optional(),
      }),
      req.body,
    );
    const res = await registerCompany(input, { ip: req.ip, userAgent: req.headers['user-agent'] });
    setCookie(reply, res.token);
    return { user: res.user, company: await companySummary(res.companyId) };
  });

  app.post(`${P}/login`, tight, async (req, reply) => {
    const input = body(z.object({ email: z.string().max(200), password: z.string().max(200), device: z.object({ name: z.string().max(80) }).optional() }), req.body);
    const res = await login(input.email, input.password, { ip: req.ip, userAgent: req.headers['user-agent'], kind: input.device ? 'device' : 'web', deviceName: input.device?.name });
    if (input.device) {
      // Desktop companion: bearer token returned once, stored in the OS credential vault by the app.
      return { token: res.token, mfaRequired: res.mfaRequired, user: res.user, company: res.mfaRequired ? null : await companySummary(res.user.companyId) };
    }
    setCookie(reply, res.token);
    return { mfaRequired: res.mfaRequired, user: res.user, company: res.mfaRequired ? null : await companySummary(res.user.companyId) };
  });

  app.post(`${P}/mfa/verify`, tight, async (req) => {
    const session = sessionOf(req);
    if (!session) throw unauthorized();
    const { code } = body(z.object({ code: z.string().min(6).max(12) }), req.body);
    await verifyMfaForSession(session, code);
    return { ok: true, user: session.user, company: await companySummary(session.user.companyId) };
  });

  app.post(`${P}/logout`, async (req, reply) => {
    const token = (req as any).authVia === 'bearer' ? req.headers.authorization?.slice(7) : (req as any).cookies?.[COOKIE];
    await logout(token);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get(`${P}/me`, async (req) => {
    const session = sessionOf(req);
    if (!session) throw unauthorized();
    if (session.mfaPending) return { mfaRequired: true, user: { email: session.user.email, name: session.user.name } };
    return { mfaRequired: false, user: session.user, company: await companySummary(session.user.companyId) };
  });

  app.post(`${P}/mfa/enroll`, async (req) => {
    const user = requireUser(req);
    return withTenant(user.companyId, (db) => beginMfaEnrollment(db, user));
  });
  app.post(`${P}/mfa/confirm`, tight, async (req) => {
    const user = requireUser(req);
    const { code } = body(z.object({ code: z.string().min(6).max(8) }), req.body);
    return withTenant(user.companyId, (db) => confirmMfaEnrollment(db, user, code));
  });
  app.post(`${P}/mfa/disable`, tight, async (req) => {
    const user = requireUser(req);
    const { password } = body(z.object({ password: z.string() }), req.body);
    await withTenant(user.companyId, (db) => disableMfa(db, user, password));
    return { ok: true };
  });

  app.post(`${P}/password`, tight, async (req) => {
    const user = requireUser(req);
    const input = body(z.object({ currentPassword: z.string(), newPassword: z.string().min(10).max(200) }), req.body);
    assertPasswordStrength(input.newPassword);
    const row = await withSystem((db) => db.one<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [user.id]));
    if (!(await verifyPassword(input.currentPassword, row.password_hash))) throw new AppError('unauthorized', 'Current password is incorrect', 401);
    const hash = await hashPassword(input.newPassword);
    await withTenant(user.companyId, async (db) => {
      await db.exec('UPDATE users SET password_hash = $2 WHERE id = $1', [user.id, hash]);
      await audit(db, { kind: 'user', userId: user.id, role: user.role }, { action: 'auth.password_changed', entityType: 'user', entityId: user.id, summary: 'Password changed; other sessions signed out' });
    });
    await revokeAllSessions(user.id, sessionOf(req)!.sessionId);
    return { ok: true };
  });

  app.get(`${P}/sessions`, async (req) => {
    const user = requireUser(req);
    const current = sessionOf(req)!.sessionId;
    const rows = await withSystem((db) =>
      db.query('SELECT id, kind, device_name, ip, user_agent, created_at, last_seen_at FROM sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY last_seen_at DESC', [user.id]),
    );
    return rows.map((r) => ({ ...r, current: r.id === current }));
  });
  app.delete(`${P}/sessions/:id`, async (req) => {
    const user = requireUser(req);
    const { id } = body(z.object({ id: z.uuid() }), req.params);
    await withSystem((db) => db.exec('UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2', [id, user.id]));
    return { ok: true };
  });
}
