import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AppError,
  badRequest,
  forbidden,
  unauthorized,
  type Actor,
  type DashboardSpec,
  type DepartmentUi,
  type DepartmentId,
  type Role,
} from '@transfinity/shared';
import { withSystem, withTenant, type JobHandler, type TenantDb } from '@transfinity/database';
import type { AuthUser, SessionInfo } from '@transfinity/auth';
import { registerAction, type ActionHandler } from '@transfinity/approval-engine';
import {
  loadCompanyContext,
  registerAnalyzer,
  registerIntent,
  registerRequestHandler,
  registerSnapshot,
  registerTool,
  type AgentTool,
  type Analyzer,
  type CompanyContext,
  type RequestHandler,
  type RuleIntent,
  type SnapshotProvider,
} from '@transfinity/ai-core';

/**
 * DEPARTMENT KIT
 * A department is a self-contained workspace package that exports one `DepartmentModule`.
 * Everything the platform needs from it is declared here; nothing in the core imports a
 * department directly except the registry in services/api/src/departments.ts.
 */
export interface FeatureStatus {
  name: string;
  /** working = implemented and covered by tests; partial = works with stated limits; planned = not built yet */
  status: 'working' | 'partial' | 'planned';
  note?: string;
}

export interface DepartmentModule {
  id: DepartmentId;
  name: string;
  description: string;
  features: FeatureStatus[];
  /** Read / draft / propose tools the agents can call. */
  tools?: AgentTool[];
  /** Deterministic question handlers for the built-in rules engine. */
  intents?: RuleIntent[];
  /** Consequential actions — only ever executed by the approval engine after a Founder decision. */
  actions?: ActionHandler[];
  /** Background job handlers keyed by job type (`<department>.<job>`). */
  jobs?: Record<string, JobHandler>;
  /** Requests other departments can send through the AI CEO orchestration layer. */
  requests?: Record<string, RequestHandler>;
  /** Proactive analyzers run daily (and on demand). */
  analyzers?: Analyzer[];
  /** Contribution to the business snapshot / daily briefing. */
  snapshot?: SnapshotProvider;
  /** Generic dashboard rendered by the web app. */
  dashboard: (db: TenantDb, company: CompanyContext) => Promise<DashboardSpec>;
  /** Declarative screens (lists, forms, actions) rendered by the web app for this department. */
  ui?: DepartmentUi;
  /** REST endpoints, mounted under /api/v1/<id>. */
  routes?: (kit: RouteKit) => void;
}

const installed = new Map<DepartmentId, DepartmentModule>();

/** Register a department's tools, intents, actions, handlers and analyzers with the platform. Idempotent. */
export function installDepartment(mod: DepartmentModule): void {
  if (installed.has(mod.id)) return;
  installed.set(mod.id, mod);
  for (const t of mod.tools ?? []) registerTool(t);
  for (const i of mod.intents ?? []) registerIntent(i);
  for (const a of mod.actions ?? []) registerAction(a);
  for (const [type, handler] of Object.entries(mod.requests ?? {})) registerRequestHandler(mod.id, type, handler);
  for (const a of mod.analyzers ?? []) registerAnalyzer(a);
  if (mod.snapshot) registerSnapshot(mod.id, mod.snapshot);
}
export function installedDepartments(): DepartmentModule[] {
  return [...installed.values()];
}
export function getDepartment(id: DepartmentId): DepartmentModule | undefined {
  return installed.get(id);
}
export function allJobHandlers(): Record<string, JobHandler> {
  const out: Record<string, JobHandler> = {};
  for (const mod of installed.values()) Object.assign(out, mod.jobs ?? {});
  return out;
}

// ------------------------------------------------------------------ routes ------------------------------------------------------------------

export interface UploadedFile {
  filename: string;
  mimeType: string;
  data: Buffer;
  fields: Record<string, string>;
}

export interface RouteCtx<B = any, Q = any, P = any> {
  db: TenantDb;
  user: AuthUser;
  /** The signed-in user as an audit/approval actor. */
  actor: Extract<Actor, { kind: 'user' }>;
  company: CompanyContext;
  body: B;
  query: Q;
  params: P;
  file?: UploadedFile;
  req: FastifyRequest;
  reply: FastifyReply;
}

export interface RouteDef<B = any, Q = any, P = any> {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  /** Roles allowed to call the route. Defaults to founders, admins and managers. */
  roles?: Role[];
  body?: z.ZodType<B>;
  query?: z.ZodType<Q>;
  params?: z.ZodType<P>;
  /** Parse a multipart upload into ctx.file (and its text fields into ctx.file.fields). */
  upload?: boolean;
  /** Per-route rate limit (requests per minute per IP). */
  rateLimit?: number;
  handler: (ctx: RouteCtx<B, Q, P>) => Promise<unknown>;
}

export interface PublicRouteDef {
  method: 'GET' | 'POST';
  path: string;
  upload?: boolean;
  rateLimit?: number;
  handler: (ctx: { req: FastifyRequest; reply: FastifyReply; body: any; params: any; query: any; file?: UploadedFile }) => Promise<unknown>;
}

export interface RouteKit {
  route: <B = any, Q = any, P = any>(def: RouteDef<B, Q, P>) => void;
  /** Unauthenticated endpoint (e.g. public careers page). The handler must resolve and scope the tenant itself. */
  publicRoute: (def: PublicRouteDef) => void;
}

export const idParams = z.object({ id: z.uuid() });
const DEFAULT_ROLES: Role[] = ['founder', 'admin', 'manager'];

function parse<T>(schema: z.ZodType<T> | undefined, value: unknown, what: string): T {
  if (!schema) return (value ?? {}) as T;
  const res = schema.safeParse(value ?? {});
  if (!res.success) throw badRequest(`Invalid ${what}: ${z.prettifyError(res.error)}`, z.treeifyError(res.error));
  return res.data;
}

async function readUpload(req: FastifyRequest): Promise<UploadedFile | undefined> {
  const anyReq = req as any;
  if (typeof anyReq.isMultipart !== 'function' || !anyReq.isMultipart()) return undefined;
  const fields: Record<string, string> = {};
  let file: UploadedFile | undefined;
  for await (const part of anyReq.parts()) {
    if (part.type === 'file') {
      const data = await part.toBuffer();
      if (!file && part.filename) file = { filename: part.filename, mimeType: part.mimetype, data, fields };
    } else fields[part.fieldname] = String(part.value ?? '');
  }
  if (file) file.fields = fields;
  else if (Object.keys(fields).length) return { filename: '', mimeType: '', data: Buffer.alloc(0), fields };
  return file;
}

/** Session attached to the request by the API auth plugin. */
export function sessionOf(req: FastifyRequest): SessionInfo | null {
  return ((req as any).auth as SessionInfo | null) ?? null;
}

export function requireUser(req: FastifyRequest): AuthUser & { companyId: string } {
  const session = sessionOf(req);
  if (!session) throw unauthorized();
  if (session.mfaPending) throw new AppError('mfa_required', 'Enter your verification code to continue', 401);
  if (!session.user.companyId) throw forbidden('This account is not attached to a company');
  return session.user as AuthUser & { companyId: string };
}

export function createRouteKit(app: FastifyInstance, prefix: string, department?: DepartmentId): RouteKit {
  return {
    route(def) {
      app.route({
        method: def.method,
        url: `${prefix}${def.path}`,
        config: def.rateLimit ? { rateLimit: { max: def.rateLimit, timeWindow: '1 minute' } } : undefined,
        handler: async (req, reply) => {
          const user = requireUser(req);
          const roles = def.roles ?? DEFAULT_ROLES;
          if (!roles.includes(user.role)) throw forbidden();
          const file = def.upload ? await readUpload(req) : undefined;
          const body = parse(def.body, def.upload ? (file?.fields ?? {}) : req.body, 'request body');
          const query = parse(def.query, req.query, 'query');
          const params = parse(def.params, req.params, 'URL parameters');
          const result = await withTenant(user.companyId, async (db) => {
            if (department) {
              const row = await db.maybeOne<{ enabled: boolean }>('SELECT enabled FROM company_departments WHERE company_id = $1 AND department_id = $2', [db.companyId, department]);
              if (row && !row.enabled) throw new AppError('department_disabled', 'This department is switched off for your company (Settings → Departments)', 403);
            }
            const company = await loadCompanyContext(db);
            return def.handler({ db, user, actor: { kind: 'user', userId: user.id, role: user.role, name: user.name }, company, body, query, params, file, req, reply });
          });
          if (reply.sent) return reply;
          return result ?? { ok: true };
        },
      });
    },
    publicRoute(def) {
      app.route({
        method: def.method,
        url: `${prefix}${def.path}`,
        config: { rateLimit: { max: def.rateLimit ?? 30, timeWindow: '1 minute' } },
        handler: async (req, reply) => {
          const file = def.upload ? await readUpload(req) : undefined;
          const result = await def.handler({ req, reply, body: def.upload ? (file?.fields ?? {}) : req.body, params: req.params, query: req.query, file });
          if (reply.sent) return reply;
          return result ?? { ok: true };
        },
      });
    },
  };
}

/** Resolve a public company slug to its id (system lookup — returns only the id and public fields). */
export async function resolveCompanyBySlug(slug: string): Promise<{ id: string; name: string; careersEnabled: boolean } | null> {
  if (!/^[a-z0-9-]{1,64}$/.test(slug)) return null;
  const row = await withSystem((db) => db.maybeOne<any>('SELECT id, name, careers_enabled FROM companies WHERE slug = $1 AND deletion_requested_at IS NULL', [slug]));
  return row ? { id: row.id, name: row.name, careersEnabled: row.careers_enabled } : null;
}

/** Small helper for building dashboards. */
export function emptyDashboard(department: DepartmentId): DashboardSpec {
  return { department, generatedAt: new Date().toISOString(), kpis: [], charts: [], tables: [], notices: [] };
}

export { z };
export type { TenantDb, CompanyContext, AgentTool, RuleIntent, Analyzer, RequestHandler, SnapshotProvider, ActionHandler, JobHandler, AuthUser };
