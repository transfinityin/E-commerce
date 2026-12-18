import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { AppError } from '@transfinity/shared';
import { getSession } from '@transfinity/auth';
import { withSystem } from '@transfinity/database';
import { createRouteKit } from '@transfinity/department-kit';
import { assertRuntimeConfig, createJobRunner, installAllDepartments, loadEnv, type PlatformRunner } from '@transfinity/platform';
import { authRoutes } from './routes/auth';
import { companyRoutes } from './routes/company';
import { approvalRoutes } from './routes/approvals';
import { memoryRoutes } from './routes/memory';
import { miscRoutes } from './routes/misc';
import { adminRoutes } from './routes/admin';
import { eventRoutes, startEventBridge } from './routes/events';

export const SESSION_COOKIE = 'tf_session';
export const API_PREFIX = '/api/v1';

export interface BuildOptions {
  /** Run the job queue inside the API process (default in development so one process is enough). */
  embeddedWorker?: boolean;
  logger?: boolean;
  /** Disable rate limiting (performance tests). */
  rateLimit?: boolean;
}

function allowedOrigins(): string[] {
  return (process.env.WEB_ORIGIN ?? 'http://localhost:3000,http://127.0.0.1:3000').split(',').map((s) => s.trim()).filter(Boolean);
}

function tokenFrom(req: FastifyRequest): { token?: string; via: 'cookie' | 'bearer' | 'none' } {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return { token: header.slice(7).trim(), via: 'bearer' };
  const c = (req as any).cookies?.[SESSION_COOKIE];
  return c ? { token: c, via: 'cookie' } : { via: 'none' };
}

export async function buildApp(opts: BuildOptions = {}): Promise<FastifyInstance & { platformRunner?: PlatformRunner }> {
  loadEnv();
  assertRuntimeConfig();
  const departments = await installAllDepartments();

  const app = Fastify({
    logger: opts.logger === false ? false : { level: process.env.LOG_LEVEL ?? 'info', redact: ['req.headers.authorization', 'req.headers.cookie'] },
    trustProxy: process.env.TRUST_PROXY === 'true',
    bodyLimit: 2 * 1024 * 1024,
  }) as FastifyInstance & { platformRunner?: PlatformRunner };

  await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'same-site' } });
  await app.register(cors, { origin: allowedOrigins(), credentials: true });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: Number(process.env.MAX_UPLOAD_MB ?? 15) * 1024 * 1024, files: 1, fields: 30 } });
  if (opts.rateLimit !== false && process.env.RATE_LIMIT_DISABLED !== 'true') {
    await app.register(rateLimit, {
      max: Number(process.env.RATE_LIMIT_PER_MINUTE ?? 300),
      timeWindow: '1 minute',
      keyGenerator: (req) => req.ip,
      errorResponseBuilder: (_req, ctx) => ({ statusCode: 429, error: 'rate_limited', message: `Too many requests. Try again in ${Math.ceil(ctx.ttl / 1000)} seconds.` }),
    });
  }

  // ---- authentication: resolve the session once per request ----
  app.addHook('onRequest', async (req) => {
    const { token, via } = tokenFrom(req);
    (req as any).auth = token ? await getSession(token) : null;
    (req as any).authVia = via;
  });

  // ---- CSRF defence for cookie sessions: same-origin check + custom header on state-changing requests ----
  app.addHook('preHandler', async (req) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
    if ((req as any).authVia !== 'cookie') return;
    const origin = req.headers.origin;
    if (origin && !allowedOrigins().includes(origin)) throw new AppError('bad_origin', 'Request origin is not allowed', 403);
    if (req.headers['x-tf-csrf'] !== '1') throw new AppError('csrf', 'Missing CSRF header', 403);
  });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) return reply.status(err.status).send({ error: err.code, message: err.message, details: err.details });
    if (err?.statusCode === 429) return reply.status(429).send({ error: 'rate_limited', message: err.message });
    if (err?.validation || err?.statusCode === 400) return reply.status(400).send({ error: 'bad_request', message: err.message });
    if (err?.statusCode === 413 || err?.code === 'FST_REQ_FILE_TOO_LARGE') return reply.status(413).send({ error: 'too_large', message: 'The upload is too large' });
    if (typeof err?.message === 'string' && /founder approval required|emergency stop is active/i.test(err.message)) {
      return reply.status(403).send({ error: 'approval_required', message: err.message });
    }
    if (err?.code === '23505') return reply.status(409).send({ error: 'conflict', message: 'That record already exists' });
    if (err?.code === '23503') return reply.status(409).send({ error: 'conflict', message: 'This record is referenced by other data and cannot be changed that way' });
    if (err?.code === '22P02' || err?.code === '22007' || err?.code === '23514') return reply.status(400).send({ error: 'bad_request', message: 'One of the values is not valid' });
    req.log.error({ err }, 'unhandled error');
    if (process.env.TF_DEBUG_ERRORS) console.error('[unhandled]', req.method, req.url, err);
    return reply.status(500).send({ error: 'internal', message: 'Something went wrong on the server. The error has been logged.' });
  });

  app.get('/health', async () => {
    await withSystem((db) => db.exec('SELECT 1'));
    return { status: 'ok', time: new Date().toISOString(), departments: departments.length };
  });

  const core = createRouteKit(app, API_PREFIX);
  authRoutes(app);
  companyRoutes(core);
  approvalRoutes(core);
  memoryRoutes(core);
  miscRoutes(core);
  adminRoutes(app);
  eventRoutes(app);
  for (const dept of departments) dept.routes?.(createRouteKit(app, `${API_PREFIX}/${dept.id}`, dept.id));

  const stopEvents = await startEventBridge();
  if (opts.embeddedWorker) {
    app.platformRunner = await createJobRunner({ log: (m, e) => app.log.warn({ extra: e }, m), pollMs: 750 });
    app.platformRunner.start();
  }
  app.addHook('onClose', async () => {
    await stopEvents();
    await app.platformRunner?.stop();
  });
  return app;
}
