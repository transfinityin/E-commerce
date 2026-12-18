import { afterAll, describe, expect, it } from 'vitest';
import { addUser, closeApp, completeOnboarding, createCompany, drainJobs, PASSWORD, uniq, Client, getApp } from '../helpers/app';
import { totpCode } from '@transfinity/auth';

afterAll(closeApp);

describe('Founder registration and company onboarding (acceptance #1)', () => {
  it('registers a company, signs the founder in and reports the session', async () => {
    const c = await createCompany('Kovai Threads');
    expect(c.user.role).toBe('founder');
    expect(c.company.onboarding_status).toBe('pending');
    const me = await c.ok('GET', '/auth/me');
    expect(me.user.email).toBe(c.user.email);
    expect(me.company.name).toBe('Kovai Threads');
  });

  it('rejects weak passwords and duplicate emails', async () => {
    const c = new Client(await getApp());
    const weak = await c.post('/auth/register', { companyName: 'Weak Co', founderName: 'A B', email: `${uniq()}@example.com`, password: 'short' });
    expect(weak.status).toBe(400);
    const first = await createCompany();
    const dup = await c.post('/auth/register', { companyName: 'Dup Co', founderName: 'A B', email: first.user.email, password: PASSWORD });
    expect(dup.status).toBe(409);
  });

  it('asks questions progressively and branches on the business type', async () => {
    const bakery = await createCompany('Annapoorna Bakery');
    let state = await bakery.ok('GET', '/ceo/onboarding');
    expect(state.question.id).toBe('business_category');
    expect(state.transcript[0].text).toContain('AI CEO');
    await bakery.ok('POST', '/ceo/onboarding/answer', { questionId: 'business_category', answer: 'food' });
    const asked: string[] = [];
    for (let i = 0; i < 60; i++) {
      state = await bakery.ok('GET', '/ceo/onboarding');
      if (!state.question) break;
      asked.push(state.question.id);
      const q = state.question;
      const answer = q.type === 'number' ? 3 : q.type === 'money' ? '1.5 lakh' : q.options ? (q.type === 'multi' ? [q.options[0].value] : q.options[0].value) : 'Sample answer for the bakery';
      await bakery.ok('POST', '/ceo/onboarding/answer', { questionId: q.id, answer });
    }
    expect(asked).toContain('food_wastage');
    expect(asked).not.toContain('mfg_capacity');
    expect(asked).not.toContain('retail_store_count');
    expect(state.status).toBe('completed');
    const company = (await bakery.ok('GET', '/company')).company;
    expect(company.onboarding_status).toBe('completed');
    expect(company.business_type).toBe('food');
    // "1.5 lakh" was understood as 150000 and stored in the private profile.
    const profile = (await bakery.ok('GET', '/company')).profile;
    expect(profile.available_budget).toBe(150000);
  });

  it('refuses to skip required questions and out-of-order answers', async () => {
    const c = await createCompany();
    await c.ok('GET', '/ceo/onboarding');
    expect((await c.post('/ceo/onboarding/answer', { questionId: 'business_category', skip: true })).status).toBe(400);
    expect((await c.post('/ceo/onboarding/answer', { questionId: 'vision', answer: 'x' })).status).toBe(400);
  });
});

describe('Secure company-specific memory (acceptance #2)', () => {
  it('stores onboarding answers, founder notes and uploaded documents in memory and finds them again', async () => {
    const c = await createCompany('Memory Mills');
    await completeOnboarding(c);
    const found = await c.ok('GET', '/memory?q=trusted clothing store');
    expect(found.some((m: any) => m.title === 'Founder vision')).toBe(true);

    await c.ok('POST', '/memory', { kind: 'strategy', title: 'Festival strategy 2026', content: 'Stock 40% more sarees before Deepavali and run an Instagram reel series.' });
    const up = await c.upload('/documents', { filename: 'supplier-policy.txt', contentType: 'text/plain', data: 'Supplier payment terms: always 30 days credit. Never pay advance above 20 percent.' }, { category: 'policy' });
    expect(up.status).toBe(200);
    expect(up.body.textStatus).toBe('extracted');

    const hits = await c.ok('GET', '/memory?q=advance supplier payment');
    expect(hits.some((m: any) => m.kind === 'document' && m.content.includes('30 days credit'))).toBe(true);

    // Stored encrypted on disk, readable only through the API of the owning company.
    const dl = await c.get(`/documents/${up.body.id}/download`);
    expect(dl.status).toBe(200);
    expect(String(dl.body)).toContain('30 days credit');
    const row = await c.db((db) => db.one<any>('SELECT storage_key, encrypted FROM documents WHERE id = $1', [up.body.id]));
    const { readFile } = await import('node:fs/promises');
    const { storageRoot } = await import('@transfinity/company-memory');
    const raw = await readFile(`${storageRoot()}/${row.storage_key}`);
    expect(raw.subarray(0, 3).toString()).toBe('TF1');
    expect(raw.toString('utf8')).not.toContain('30 days credit');
  });

  it('keeps restricted memory (budgets, founder rules) away from managers', async () => {
    const c = await createCompany();
    await completeOnboarding(c);
    const manager = await addUser(c, 'manager');
    const asManager = await manager.ok('GET', '/memory?limit=200');
    expect(asManager.some((m: any) => m.confidentiality === 'restricted')).toBe(false);
    const asFounder = await c.ok('GET', '/memory?limit=200');
    expect(asFounder.some((m: any) => m.confidentiality === 'restricted')).toBe(true);
    const employee = await addUser(c, 'employee');
    expect((await employee.get('/memory')).status).toBe(403);
  });
});

describe('Founder Yes/No approval enforcement (acceptance #12)', () => {
  it('a manager request waits for the founder; approval executes it, verifies it and reports back', async () => {
    const c = await createCompany('Approval Traders');
    const manager = await addUser(c, 'manager');
    const req = await manager.ok('POST', '/ceo/policies', { title: 'Discount ceiling', content: 'Never offer more than 10% discount without asking the Founder.', kind: 'rule' });
    expect(req.executed).toBe(false);
    expect(req.approval.status).toBe('pending');

    // Not in memory yet: nothing happened.
    expect((await c.ok('GET', '/memory?q=Discount ceiling&kind=rule')).length).toBe(0);
    // The manager cannot approve their own request.
    expect((await manager.post(`/approvals/${req.approval.id}/decision`, { decision: 'approve' })).status).toBe(403);

    const decided = await c.ok('POST', `/approvals/${req.approval.id}/decision`, { decision: 'approve', note: 'Agreed' });
    expect(decided.status).toBe('executed');
    expect(decided.verified).toBe(true);
    expect(decided.decidedBy).toBe(c.user.id);
    expect((await c.ok('GET', '/memory?q=Discount ceiling&kind=rule')).length).toBe(1);

    const detail = await c.ok('GET', `/approvals/${req.approval.id}`);
    expect(detail.events.map((e: any) => e.event)).toEqual(['proposed', 'approved', 'executing', 'executed']);
    expect(detail.decider.role).toBe('founder');
    const audit = await c.ok('GET', `/audit?entityType=approval&entityId=${req.approval.id}`);
    expect(audit.map((a: any) => a.action)).toEqual(expect.arrayContaining(['approval.proposed', 'approval.approved', 'approval.executed']));
    // A decision cannot be made twice.
    expect((await c.post(`/approvals/${req.approval.id}/decision`, { decision: 'reject' })).status).toBe(409);
  });

  it('a rejection stops the action and is remembered', async () => {
    const c = await createCompany();
    const manager = await addUser(c, 'manager');
    const req = await manager.ok('POST', '/ceo/policies', { title: 'Open on Sundays', content: 'Open the shop every Sunday.', kind: 'policy' });
    const decided = await c.ok('POST', `/approvals/${req.approval.id}/decision`, { decision: 'reject', note: 'Staff need a weekly holiday' });
    expect(decided.status).toBe('rejected');
    expect((await c.ok('GET', '/memory?q=Open on Sundays&kind=policy')).length).toBe(0);
    const remembered = await c.ok('GET', '/memory?q=REJECTED Open on Sundays&kind=decision');
    expect(remembered[0].content).toContain('Staff need a weekly holiday');
    expect((await c.post(`/approvals/${req.approval.id}/retry`)).status).toBe(409);
  });

  it('the founder acting directly is recorded as an explicit approval with their identity', async () => {
    const c = await createCompany();
    const res = await c.ok('POST', '/ceo/policies', { title: 'No calls after 7pm', content: 'Never call customers after 7 pm.', kind: 'rule' });
    expect(res.executed).toBe(true);
    expect(res.approval.origin).toBe('founder_direct');
    expect(res.approval.decidedBy).toBe(c.user.id);
  });
});

describe('AI CEO conversation on the rules engine', () => {
  it('answers from recorded data, lists what is pending and labels the engine honestly', async () => {
    const c = await createCompany('Chat Traders');
    await completeOnboarding(c);
    const manager = await addUser(c, 'manager');
    await manager.ok('POST', '/ceo/policies', { title: 'Weekly stock count', content: 'Count stock every Monday.', kind: 'policy' });

    const res = await c.ok('POST', '/ceo/chat', { message: 'What needs my approval?' });
    expect(res.engine).toBe('rules');
    expect(res.engineNotice).toContain('rules engine');
    expect(res.answer).toContain('Weekly stock count');
    expect(res.evidence.length).toBeGreaterThan(0);

    const trace = await c.ok('GET', `/ceo/runs/${res.runId}`);
    expect(trace.steps.map((s: any) => s.kind)).toEqual(expect.arrayContaining(['plan', 'tool_call', 'tool_result', 'answer']));

    const tamil = await c.ok('POST', '/ceo/chat', { message: 'என் அனுமதிக்காக என்ன காத்திருக்கிறது?', conversationId: res.conversationId });
    expect(tamil.language).toBe('ta');
    expect(tamil.answer).toContain('Weekly stock count');
    const history = await c.ok('GET', `/ceo/conversations/${res.conversationId}/messages`);
    expect(history.length).toBe(4);

    const memory = await c.ok('POST', '/ceo/chat', { message: 'What do you know about our vision?' });
    expect(memory.answer).toContain('trusted clothing store');
  });

  it('refuses to guess when nothing is recorded', async () => {
    const c = await createCompany();
    const res = await c.ok('POST', '/ceo/chat', { message: 'What did we decide about franchise expansion in Dubai?' });
    expect(res.answer).toMatch(/nothing recorded|will not guess/i);
  });
});

describe('Authentication hardening', () => {
  it('supports optional TOTP MFA end to end', async () => {
    const c = await createCompany();
    const enroll = await c.ok('POST', '/auth/mfa/enroll');
    const confirmed = await c.ok('POST', '/auth/mfa/confirm', { code: totpCode(enroll.secret) });
    expect(confirmed.recoveryCodes.length).toBe(8);

    const fresh = new Client(await getApp());
    const login = await fresh.post('/auth/login', { email: c.user.email, password: PASSWORD });
    expect(login.body.mfaRequired).toBe(true);
    expect((await fresh.get('/company')).status).toBe(401); // half-authenticated sessions get nothing
    expect((await fresh.post('/auth/mfa/verify', { code: '000000' })).status).toBe(401);
    expect((await fresh.post('/auth/mfa/verify', { code: totpCode(enroll.secret) })).status).toBe(200);
    expect((await fresh.get('/company')).status).toBe(200);
  });

  it('locks an account after repeated wrong passwords and signs out on logout', async () => {
    const c = await createCompany();
    const attacker = new Client(await getApp());
    let last = 0;
    for (let i = 0; i < 9; i++) last = (await attacker.post('/auth/login', { email: c.user.email, password: 'wrong-password-1' })).status;
    expect(last).toBe(429);
    await c.ok('POST', '/auth/logout');
    expect((await c.get('/auth/me')).status).toBe(401);
  });

  it('requires the CSRF header on cookie-authenticated writes', async () => {
    const c = await createCompany();
    const res = await c.request('POST', '/memory', { kind: 'note', title: 'x', content: 'y' }, { 'x-tf-csrf': '0' });
    expect(res.status).toBe(403);
  });
});

describe('Emergency Stop and data controls', () => {
  it('halts AI runs and execution until the founder releases it', async () => {
    const c = await createCompany();
    const admin = await addUser(c, 'admin');
    const manager = await addUser(c, 'manager');
    const pending = await manager.ok('POST', '/ceo/policies', { title: 'Rule before stop', content: 'Some rule text', kind: 'rule' });

    await admin.ok('POST', '/company/emergency-stop', { active: true, reason: 'Suspicious activity' });
    expect((await c.post('/ceo/chat', { message: 'How is the business doing?' })).status).toBe(423);
    expect((await c.post(`/approvals/${pending.approval.id}/decision`, { decision: 'approve' })).status).toBe(423);
    expect((await c.post('/ceo/policies', { title: 'Direct rule', content: 'Founder direct', kind: 'rule' })).status).toBe(423);
    // The decision was rolled back with the failed execution: still pending, nothing executed.
    expect((await c.ok('GET', `/approvals/${pending.approval.id}`)).approval.status).toBe('pending');

    expect((await admin.post('/company/emergency-stop', { active: false })).status).toBe(403);
    await c.ok('POST', '/company/emergency-stop', { active: false });
    expect((await c.ok('POST', `/approvals/${pending.approval.id}/decision`, { decision: 'approve' })).status).toBe('executed');
  });

  it('exports all company data and supports deletion with a grace period', async () => {
    const c = await createCompany('Export Me Pvt Ltd');
    await completeOnboarding(c);
    const data = await c.ok('POST', '/data/export');
    expect(data.tables.companies[0].name).toBe('Export Me Pvt Ltd');
    expect(data.tables.memory_items.length).toBeGreaterThan(5);
    expect(JSON.stringify(data.tables.users)).not.toContain('password_hash');

    expect((await c.post('/data/deletion-request', { confirmCompanyName: 'wrong', password: PASSWORD })).status).toBe(400);
    await c.ok('POST', '/data/deletion-request', { confirmCompanyName: 'Export Me Pvt Ltd', password: PASSWORD });
    const { purgeDueCompanies } = await import('@transfinity/platform');
    const purged = await purgeDueCompanies();
    expect(purged).toContain(c.company.id);
    expect((await c.get('/auth/me')).status).toBe(401);
  });

  it('keeps a tamper-evident audit chain', async () => {
    const c = await createCompany();
    await completeOnboarding(c);
    expect(await c.ok('GET', '/audit/verify')).toEqual({ intact: true, brokenAt: null });
    await expect(c.db((db) => db.exec("UPDATE audit_logs SET summary = 'tampered'"))).rejects.toThrow(/permission denied|append-only/);
  });

  it('runs the daily cycle job and produces a briefing', async () => {
    const c = await createCompany();
    await completeOnboarding(c);
    await drainJobs();
    const briefings = await c.ok('GET', '/ceo/briefings');
    expect(briefings.length).toBe(1);
    const notes = await c.ok('GET', '/notifications');
    expect(notes.items.some((n: any) => n.kind === 'briefing.ready')).toBe(true);
  });
});
