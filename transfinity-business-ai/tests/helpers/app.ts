import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { buildApp } from '@transfinity/api';
import { closePool, withTenant, type TenantDb } from '@transfinity/database';
import { createJobRunner, type PlatformRunner } from '@transfinity/platform';

/**
 * In-process test harness: the real Fastify app + real PostgreSQL, no network port.
 * Every test file creates its own companies, so files never depend on each other's data.
 */
let app: (FastifyInstance & { platformRunner?: PlatformRunner }) | undefined;
let runner: PlatformRunner | undefined;

export async function getApp(): Promise<FastifyInstance> {
  if (!app) {
    app = await buildApp({ logger: false, embeddedWorker: false, rateLimit: false });
    await app.ready();
  }
  return app;
}

export async function closeApp(): Promise<void> {
  await app?.close();
  app = undefined;
  await closePool();
}

/** Run every queued job now (the same handlers the worker service uses). */
export async function drainJobs(): Promise<number> {
  runner ??= await createJobRunner();
  return runner.runner.drain();
}

export interface ApiResponse<T = any> {
  status: number;
  body: T;
  headers: Record<string, any>;
}

export class Client {
  cookie = '';
  bearer = '';
  user: any;
  company: any;
  constructor(private readonly app: FastifyInstance) {}

  async request<T = any>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<ApiResponse<T>> {
    const headers: Record<string, string> = { ...extraHeaders };
    if (this.bearer) headers.authorization = `Bearer ${this.bearer}`;
    else if (this.cookie) headers.cookie = this.cookie;
    if (method !== 'GET' && !('x-tf-csrf' in headers)) headers['x-tf-csrf'] = '1';
    const res = await this.app.inject({ method, url: url.startsWith('/api') || url === '/health' ? url : `/api/v1${url}`, payload: body as any, headers });
    const setCookie = res.headers['set-cookie'];
    if (setCookie) {
      const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
      const pair = raw.split(';')[0];
      this.cookie = pair.endsWith('=') ? '' : pair;
    }
    let parsed: any = res.body;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      /* non-JSON response */
    }
    return { status: res.statusCode, body: parsed, headers: res.headers as any };
  }
  get<T = any>(url: string) {
    return this.request<T>('GET', url);
  }
  post<T = any>(url: string, body: unknown = {}) {
    return this.request<T>('POST', url, body);
  }
  patch<T = any>(url: string, body: unknown = {}) {
    return this.request<T>('PATCH', url, body);
  }
  del<T = any>(url: string) {
    return this.request<T>('DELETE', url);
  }
  /** Expect 2xx and return the body; otherwise throw with the server's message. */
  async ok<T = any>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, body?: unknown): Promise<T> {
    const res = await this.request<T>(method, url, body);
    if (res.status >= 300) throw new Error(`${method} ${url} → ${res.status}: ${JSON.stringify(res.body)}`);
    return res.body;
  }
  /** multipart/form-data upload */
  async upload<T = any>(url: string, file: { filename: string; contentType: string; data: Buffer | string }, fields: Record<string, string> = {}): Promise<ApiResponse<T>> {
    const boundary = `----tf${randomBytes(8).toString('hex')}`;
    const parts: Buffer[] = [];
    for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`));
    parts.push(Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data));
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
    return this.request<T>('POST', url, Buffer.concat(parts), { 'content-type': `multipart/form-data; boundary=${boundary}` });
  }
  db<T>(fn: (db: TenantDb) => Promise<T>): Promise<T> {
    return withTenant(this.company.id, fn);
  }
}

export const PASSWORD = 'Founder-Pass-12345';
export const uniq = (p = 'x') => `${p}${randomBytes(4).toString('hex')}`;

/** Register a brand-new company and return its signed-in Founder. */
export async function createCompany(name = `Test Co ${uniq()}`, extra: Record<string, unknown> = {}): Promise<Client> {
  const client = new Client(await getApp());
  const res = await client.post('/auth/register', { companyName: name, founderName: 'Test Founder', email: `${uniq('founder')}@example.com`, password: PASSWORD, ...extra });
  if (res.status !== 200) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
  client.user = res.body.user;
  client.company = res.body.company;
  return client;
}

/** Add a team member with the given role and return a signed-in client for them. */
export async function addUser(founder: Client, role: 'founder' | 'admin' | 'manager' | 'employee' | 'viewer', name = `${role} user`): Promise<Client> {
  const email = `${uniq(role)}@example.com`;
  const created = await founder.ok('POST', '/company/users', { email, name, role, password: PASSWORD });
  const client = new Client(await getApp());
  const res = await client.post('/auth/login', { email, password: PASSWORD });
  if (res.status !== 200) throw new Error(`login failed: ${JSON.stringify(res.body)}`);
  client.user = { ...res.body.user, id: created.id };
  client.company = founder.company;
  return client;
}

/** Answer every onboarding question with sensible values for the given business type. */
export async function completeOnboarding(client: Client, category = 'retail'): Promise<void> {
  const sample: Record<string, unknown> = {
    business_category: category,
    industry: category === 'food' ? 'Neighbourhood bakery' : 'Clothing boutique',
    location: 'Coimbatore, Tamil Nadu',
    operating_region: 'Coimbatore city',
    products_services: 'Shirts, Sarees, Kids wear',
    target_customers: 'Families within 5 km looking for affordable festive clothing',
    sales_channels: ['physical_store', 'social'],
    retail_store_count: 1,
    mfg_capacity: '500 units per day, 60% used',
    ecom_platforms: 'Own site and Amazon',
    svc_billing_model: 'retainer',
    logi_fleet: '4 own vans covering the city',
    vision: 'Become the most trusted clothing store in the city',
    goals_12m: 'Increase monthly sales by 30%, Open online store',
    available_budget: '50000',
    profit_status: 'profit',
    employee_count: 6,
    operational_problems: 'Stock runs out during festivals and follow-ups are missed',
  };
  for (let i = 0; i < 60; i++) {
    const state = await client.ok('GET', '/ceo/onboarding');
    if (state.status === 'completed' || !state.question) return;
    const q = state.question;
    if (q.id in sample) await client.ok('POST', '/ceo/onboarding/answer', { questionId: q.id, answer: sample[q.id] });
    else if (q.optional) await client.ok('POST', '/ceo/onboarding/answer', { questionId: q.id, skip: true });
    else await client.ok('POST', '/ceo/onboarding/answer', { questionId: q.id, answer: q.type === 'number' || q.type === 'money' ? 1 : q.options ? q.options[0].value : 'Not specified yet' });
  }
  throw new Error('onboarding did not complete');
}
