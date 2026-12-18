'use strict';
/**
 * Integration-test helpers: talk to a REAL Transfinity API started locally
 * (TF_TEST_API_URL, default http://127.0.0.1:4200). The tests skip themselves when it is not up.
 *
 * Test data is created the same way a browser would: register a company (cookie session + CSRF
 * header), add a manager, let the manager request something so a PENDING approval exists.
 */
const { randomBytes } = require('node:crypto');

const API_URL = process.env.TF_TEST_API_URL || 'http://127.0.0.1:4200';
const PASSWORD = 'Founder-Pass-12345';
const uniq = (p = 'x') => `${p}${randomBytes(4).toString('hex')}`;

async function apiAvailable(url = API_URL) {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Minimal cookie-session client (what the web app does) — used only to prepare data. */
class WebSession {
  constructor(base = API_URL) {
    this.base = base;
    this.cookie = '';
  }
  async call(method, path, body) {
    const headers = { 'x-tf-csrf': '1' };
    if (this.cookie) headers.cookie = this.cookie;
    if (method !== 'GET') headers['content-type'] = 'application/json';
    const res = await fetch(`${this.base}/api/v1${path}`, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    if (set.length) this.cookie = set[0].split(';')[0];
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
    return data;
  }
}

/** Register a company; returns the founder's credentials and a web session. */
async function createCompany(name = `Desktop Test ${uniq()}`, base = API_URL) {
  const web = new WebSession(base);
  const email = `${uniq('founder')}@example.com`;
  const res = await web.call('POST', '/auth/register', { companyName: name, founderName: 'Desktop Founder', email, password: PASSWORD });
  return { web, email, password: PASSWORD, user: res.user, company: res.company, name };
}

async function addUser(founder, role) {
  const email = `${uniq(role)}@example.com`;
  await founder.web.call('POST', '/company/users', { email, name: `${role} user`, role, password: PASSWORD });
  const web = new WebSession(founder.web.base);
  await web.call('POST', '/auth/login', { email, password: PASSWORD });
  return { web, email, password: PASSWORD };
}

/** A manager asks for a policy change → a pending approval for the Founder. */
async function createPendingApproval(manager, title = `Weekly stock count ${uniq()}`) {
  const res = await manager.web.call('POST', '/ceo/policies', { title, content: 'Count stock every Monday before opening.', kind: 'policy' });
  return { id: res.approval.id, title: res.approval.title, status: res.approval.status };
}

async function waitFor(fn, { timeoutMs = 8000, stepMs = 50, what = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

module.exports = { API_URL, PASSWORD, uniq, apiAvailable, WebSession, createCompany, addUser, createPendingApproval, waitFor };
