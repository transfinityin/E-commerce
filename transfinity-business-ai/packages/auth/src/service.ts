import { randomBytes } from 'node:crypto';
import { AppError, DEPARTMENT_IDS, badRequest, conflict, sha256Hex, slugify, unauthorized, type Role } from '@transfinity/shared';
import { audit, withSystem, withTenant, type Db, type TenantDb } from '@transfinity/database';
import { assertPasswordStrength, hashPassword, verifyPassword } from './password';
import { decryptString, encryptString } from './crypto';
import { generateTotpSecret, totpUri, verifyTotp } from './totp';

export interface AuthUser {
  id: string;
  companyId: string | null;
  email: string;
  name: string;
  role: Role;
  isPlatformAdmin: boolean;
  mfaEnabled: boolean;
}

export interface SessionInfo {
  sessionId: string;
  user: AuthUser;
  kind: 'web' | 'device';
  mfaPending: boolean;
}

const SESSION_DAYS = Number(process.env.SESSION_DAYS ?? 14);
const DEVICE_SESSION_DAYS = 90;
const MAX_FAILED_LOGINS = 8;
const LOCK_MINUTES = 15;

function toAuthUser(r: any): AuthUser {
  return {
    id: r.id,
    companyId: r.company_id,
    email: r.email,
    name: r.name,
    role: r.role,
    isPlatformAdmin: r.is_platform_admin,
    mfaEnabled: r.mfa_enabled,
  };
}

async function createSession(
  db: Db,
  user: { id: string; company_id: string | null },
  opts: { kind?: 'web' | 'device'; deviceName?: string; mfaPending?: boolean; ip?: string; userAgent?: string },
): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const days = opts.kind === 'device' ? DEVICE_SESSION_DAYS : SESSION_DAYS;
  await db.exec(
    `INSERT INTO sessions (user_id, company_id, token_hash, kind, device_name, mfa_pending, ip, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + ($9 || ' days')::interval)`,
    [user.id, user.company_id, sha256Hex(token), opts.kind ?? 'web', opts.deviceName ?? null, opts.mfaPending ?? false, opts.ip ?? null, (opts.userAgent ?? '').slice(0, 300), String(days)],
  );
  return token;
}

export interface RegisterInput {
  companyName: string;
  founderName: string;
  email: string;
  password: string;
  industry?: string;
  country?: string;
  currency?: string;
  timezone?: string;
  language?: string;
}

/** Founder registration: creates the company (tenant), its founder, profile and department toggles. */
export async function registerCompany(input: RegisterInput, meta: { ip?: string; userAgent?: string } = {}): Promise<{ token: string; user: AuthUser; companyId: string }> {
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('Enter a valid email address');
  if (input.companyName.trim().length < 2) throw badRequest('Company name is required');
  if (input.founderName.trim().length < 2) throw badRequest('Your name is required');
  assertPasswordStrength(input.password);
  const passwordHash = await hashPassword(input.password);

  const created = await withSystem(async (db) => {
    const existing = await db.maybeOne('SELECT id FROM users WHERE lower(email) = $1', [email]);
    if (existing) throw conflict('An account with this email already exists');
    let slug = slugify(input.companyName);
    if (await db.maybeOne('SELECT 1 FROM companies WHERE slug = $1', [slug])) slug = `${slug}-${randomBytes(3).toString('hex')}`;
    const company = await db.one<{ id: string }>(
      `INSERT INTO companies (name, slug, industry, country, currency, timezone, language)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [input.companyName.trim(), slug, input.industry ?? null, input.country ?? 'IN', input.currency ?? 'INR', input.timezone ?? 'Asia/Kolkata', input.language ?? 'en'],
    );
    const user = await db.one(
      `INSERT INTO users (company_id, email, name, password_hash, role) VALUES ($1, $2, $3, $4, 'founder') RETURNING *`,
      [company.id, email, input.founderName.trim(), passwordHash],
    );
    await db.exec('INSERT INTO company_profiles (company_id, data) VALUES ($1, $2)', [company.id, JSON.stringify({ companyName: input.companyName.trim(), industry: input.industry ?? null })]);
    for (const dept of DEPARTMENT_IDS) {
      await db.exec('INSERT INTO company_departments (company_id, department_id) VALUES ($1, $2)', [company.id, dept]);
    }
    const token = await createSession(db, user as any, meta);
    return { token, user: toAuthUser(user), companyId: company.id };
  });

  await withTenant(created.companyId, (db) =>
    audit(db, { kind: 'user', userId: created.user.id, role: 'founder' }, {
      action: 'company.registered',
      entityType: 'company',
      entityId: created.companyId,
      summary: `Company "${input.companyName.trim()}" registered by founder ${created.user.name}`,
      ip: meta.ip,
    }),
  );
  return created;
}

export interface LoginResult {
  token: string;
  user: AuthUser;
  mfaRequired: boolean;
}

export async function login(
  emailRaw: string,
  password: string,
  meta: { ip?: string; userAgent?: string; kind?: 'web' | 'device'; deviceName?: string } = {},
): Promise<LoginResult> {
  const email = emailRaw.trim().toLowerCase();
  const generic = unauthorized('Incorrect email or password');
  const result = await withSystem(async (db) => {
    const user = await db.maybeOne<any>('SELECT * FROM users WHERE lower(email) = $1', [email]);
    if (!user) {
      await hashPassword(password); // equalise timing for unknown accounts
      return { error: generic };
    }
    if (user.status !== 'active') return { error: new AppError('account_disabled', 'This account is disabled', 403) };
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      return { error: new AppError('account_locked', 'Too many failed attempts. Try again in a few minutes.', 429) };
    }
    if (!(await verifyPassword(password, user.password_hash))) {
      const failed = user.failed_logins + 1;
      await db.exec(
        `UPDATE users SET failed_logins = $2::int, locked_until = CASE WHEN $2::int >= $3::int THEN now() + make_interval(mins => $4::int) ELSE locked_until END WHERE id = $1`,
        [user.id, failed, MAX_FAILED_LOGINS, LOCK_MINUTES],
      );
      return { error: generic, failedUser: user };
    }
    await db.exec('UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = $1', [user.id]);
    const token = await createSession(db, user, { ...meta, mfaPending: user.mfa_enabled });
    return { ok: { token, user: toAuthUser(user), mfaRequired: user.mfa_enabled as boolean } };
  });
  // The failed-login counter must persist, so the error is thrown only after the transaction commits.
  if (result.error) {
    if (result.failedUser?.company_id) {
      await withTenant(result.failedUser.company_id, (db) =>
        audit(db, { kind: 'system', name: 'auth' }, { action: 'auth.login_failed', entityType: 'user', entityId: result.failedUser.id, summary: 'Failed login attempt', ip: meta.ip }),
      ).catch(() => undefined);
    }
    throw result.error;
  }
  const ok = result.ok!;
  if (ok.user.companyId) {
    await withTenant(ok.user.companyId, (db) =>
      audit(db, { kind: 'user', userId: ok.user.id, role: ok.user.role }, { action: 'auth.login', entityType: 'user', entityId: ok.user.id, summary: `${ok.user.name} signed in (${meta.kind ?? 'web'})`, ip: meta.ip }),
    );
  }
  return ok;
}

/** Resolve a session token (cookie or bearer). Returns null for unknown/expired/revoked sessions. */
export async function getSession(token: string | undefined): Promise<SessionInfo | null> {
  if (!token || token.length < 20) return null;
  return withSystem(async (db) => {
    const row = await db.maybeOne<any>(
      `SELECT s.id AS session_id, s.kind, s.mfa_pending, s.last_seen_at, u.*
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.status = 'active'`,
      [sha256Hex(token)],
    );
    if (!row) return null;
    if (Date.now() - new Date(row.last_seen_at).getTime() > 5 * 60_000) {
      await db.exec('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [row.session_id]);
    }
    return { sessionId: row.session_id, user: toAuthUser(row), kind: row.kind, mfaPending: row.mfa_pending };
  });
}

export async function logout(token: string | undefined): Promise<void> {
  if (!token) return;
  await withSystem((db) => db.exec('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1', [sha256Hex(token)]));
}

export async function revokeAllSessions(userId: string, exceptSessionId?: string): Promise<void> {
  await withSystem((db) =>
    db.exec('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2)', [userId, exceptSessionId ?? null]),
  );
}

// ------------------------------- MFA (TOTP) -------------------------------

/** Step 1: generate a secret (stored encrypted, not yet enabled) and return the otpauth URI. */
export async function beginMfaEnrollment(db: TenantDb, user: AuthUser): Promise<{ secret: string; uri: string }> {
  const secret = generateTotpSecret();
  await db.exec('UPDATE users SET mfa_secret_enc = $2, mfa_enabled = false WHERE id = $1', [user.id, encryptString(db.companyId, secret)]);
  return { secret, uri: totpUri(secret, user.email) };
}

/** Step 2: confirm with a code from the authenticator app; returns one-time recovery codes. */
export async function confirmMfaEnrollment(db: TenantDb, user: AuthUser, code: string): Promise<{ recoveryCodes: string[] }> {
  const row = await db.one<{ mfa_secret_enc: string | null }>('SELECT mfa_secret_enc FROM users WHERE id = $1', [user.id]);
  if (!row.mfa_secret_enc) throw badRequest('Start MFA enrollment first');
  if (!verifyTotp(decryptString(db.companyId, row.mfa_secret_enc), code)) throw badRequest('That code is not correct. Check your authenticator app and try again.');
  const recoveryCodes = Array.from({ length: 8 }, () => randomBytes(5).toString('hex'));
  await db.exec('UPDATE users SET mfa_enabled = true, mfa_recovery_hashes = $2 WHERE id = $1', [user.id, recoveryCodes.map((c) => sha256Hex(c))]);
  await audit(db, { kind: 'user', userId: user.id, role: user.role }, { action: 'auth.mfa_enabled', entityType: 'user', entityId: user.id, summary: 'Two-step verification enabled' });
  return { recoveryCodes };
}

export async function disableMfa(db: TenantDb, user: AuthUser, password: string): Promise<void> {
  const row = await db.one<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [user.id]);
  if (!(await verifyPassword(password, row.password_hash))) throw unauthorized('Incorrect password');
  await db.exec("UPDATE users SET mfa_enabled = false, mfa_secret_enc = NULL, mfa_recovery_hashes = '{}' WHERE id = $1", [user.id]);
  await audit(db, { kind: 'user', userId: user.id, role: user.role }, { action: 'auth.mfa_disabled', entityType: 'user', entityId: user.id, summary: 'Two-step verification disabled' });
}

/** Complete a login that is waiting for the second factor. */
export async function verifyMfaForSession(session: SessionInfo, code: string): Promise<void> {
  if (!session.mfaPending) return;
  const companyId = session.user.companyId;
  if (!companyId) throw badRequest('MFA is not available for this account');
  const ok = await withTenant(companyId, async (db) => {
    const row = await db.one<{ mfa_secret_enc: string | null; mfa_recovery_hashes: string[] }>('SELECT mfa_secret_enc, mfa_recovery_hashes FROM users WHERE id = $1', [session.user.id]);
    if (row.mfa_secret_enc && verifyTotp(decryptString(companyId, row.mfa_secret_enc), code)) return true;
    const h = sha256Hex(code.trim().toLowerCase());
    if (row.mfa_recovery_hashes.includes(h)) {
      await db.exec('UPDATE users SET mfa_recovery_hashes = array_remove(mfa_recovery_hashes, $2) WHERE id = $1', [session.user.id, h]);
      await audit(db, { kind: 'user', userId: session.user.id, role: session.user.role }, { action: 'auth.mfa_recovery_used', entityType: 'user', entityId: session.user.id, summary: 'A recovery code was used to sign in' });
      return true;
    }
    return false;
  });
  if (!ok) throw unauthorized('Incorrect verification code');
  await withSystem((db) => db.exec('UPDATE sessions SET mfa_pending = false WHERE id = $1', [session.sessionId]));
}

// ------------------------------- team members -------------------------------

export async function createTeamUser(
  db: TenantDb,
  actor: AuthUser,
  input: { email: string; name: string; role: Role; password: string },
): Promise<{ id: string }> {
  if (input.role === 'founder' && actor.role !== 'founder') throw new AppError('forbidden', 'Only a founder can add another founder', 403);
  assertPasswordStrength(input.password);
  const email = input.email.trim().toLowerCase();
  // The uniqueness check must see every tenant, which a tenant connection cannot — rely on the unique index.
  try {
    const row = await db.savepoint(() =>
      db.one<{ id: string }>(
        'INSERT INTO users (company_id, email, name, password_hash, role) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [db.companyId, email, input.name.trim(), '', input.role],
      ),
    );
    await db.exec('UPDATE users SET password_hash = $2 WHERE id = $1', [row.id, await hashPassword(input.password)]);
    await audit(db, { kind: 'user', userId: actor.id, role: actor.role }, { action: 'user.created', entityType: 'user', entityId: row.id, summary: `Added ${input.name} (${input.role})` });
    return row;
  } catch (err: any) {
    if (err?.code === '23505') throw conflict('An account with this email already exists');
    throw err;
  }
}
