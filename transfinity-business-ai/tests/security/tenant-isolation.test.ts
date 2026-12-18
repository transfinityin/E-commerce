import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSystem, withTenant } from '@transfinity/database';
import { addUser, closeApp, completeOnboarding, createCompany, type Client } from '../helpers/app';

afterAll(closeApp);

/**
 * ACCEPTANCE #15 — company data isolation.
 * Two companies with real data; every check below tries to cross the boundary.
 */
describe('Company data isolation', () => {
  let a: Client;
  let b: Client;
  let aMemoryId: string;
  let aDocId: string;
  let aApprovalId: string;
  let aConversationId: string;

  beforeAll(async () => {
    a = await createCompany('Alpha Textiles');
    b = await createCompany('Beta Bakers');
    await completeOnboarding(a);
    await completeOnboarding(b, 'food');
    aMemoryId = (await a.ok('POST', '/memory', { kind: 'strategy', title: 'Alpha secret pricing plan', content: 'Alpha will undercut competitors by 12 percent in March.' })).id;
    aDocId = (await a.upload('/documents', { filename: 'alpha-contract.txt', contentType: 'text/plain', data: 'Alpha confidential supplier contract: unit price 412 rupees.' })).body.id;
    const manager = await addUser(a, 'manager');
    aApprovalId = (await manager.ok('POST', '/ceo/policies', { title: 'Alpha discount rule', content: 'Max 5% discount', kind: 'rule' })).approval.id;
    aConversationId = (await a.ok('POST', '/ceo/chat', { message: 'What needs my approval?' })).conversationId;
  });

  it('every table that has a company_id column enforces row-level security for the tenant role', async () => {
    const rows = await withSystem((db) =>
      db.query<{ table_name: string; rls: boolean; has_policy: boolean; forced_owner_bypass: boolean }>(
        `SELECT c.relname AS table_name, c.relrowsecurity AS rls,
                EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname AND 'tf_tenant' = ANY (p.roles)) AS has_policy,
                has_table_privilege('tf_tenant', c.oid, 'SELECT') AS forced_owner_bypass
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute at ON at.attrelid = c.oid AND at.attname = 'company_id' AND NOT at.attisdropped
         WHERE n.nspname = 'public' AND c.relkind = 'r'`,
      ),
    );
    expect(rows.length).toBeGreaterThan(20);
    // A table the tenant role can read MUST have RLS + a tenant policy. (Tables it cannot read at all, like sessions, are fine.)
    const exposed = rows.filter((r) => r.forced_owner_bypass && !(r.rls && r.has_policy)).map((r) => r.table_name);
    expect(exposed).toEqual([]);
  });

  it('the tenant role cannot read tables that have no company scope (sessions, schema_migrations)', async () => {
    await expect(a.db((db) => db.query('SELECT * FROM sessions'))).rejects.toThrow(/permission denied/);
    await expect(a.db((db) => db.query('SELECT * FROM schema_migrations'))).rejects.toThrow(/permission denied/);
  });

  it('SQL without any WHERE clause only ever returns the current company', async () => {
    const tables = await withSystem((db) =>
      db.query<{ t: string }>(
        `SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute at ON at.attrelid = c.oid AND at.attname = 'company_id' AND NOT at.attisdropped
         WHERE n.nspname = 'public' AND c.relkind = 'r' AND has_table_privilege('tf_tenant', c.oid, 'SELECT')`,
      ),
    );
    await b.db(async (db) => {
      for (const { t } of tables) {
        const leaked = await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM ${t} WHERE company_id IS DISTINCT FROM $1`, [b.company.id]);
        expect(leaked.n, `table ${t} leaked rows of another company`).toBe(0);
      }
      const companies = await db.query('SELECT id FROM companies');
      expect(companies.map((c) => c.id)).toEqual([b.company.id]);
    });
  });

  it('a tenant cannot write rows into another company, or re-point its own rows there', async () => {
    await expect(
      b.db((db) => db.exec("INSERT INTO memory_items (company_id, kind, title, content) VALUES ($1, 'note', 'planted', 'planted by B')", [a.company.id])),
    ).rejects.toThrow(/row-level security/);
    const moved = await b.db((db) => db.exec('UPDATE memory_items SET company_id = $1', [a.company.id]).catch((e) => String(e.message)));
    expect(String(moved)).toMatch(/row-level security/);
    const touched = await b.db((db) => db.exec("UPDATE memory_items SET content = 'defaced' WHERE id = $1", [aMemoryId]));
    expect(touched).toBe(0);
    const deleted = await b.db((db) => db.exec('DELETE FROM memory_items WHERE id = $1', [aMemoryId]));
    expect(deleted).toBe(0);
  });

  it('a tenant connection is bound to its company, cannot delete companies and rejects malformed tenant ids', async () => {
    const seen = await withTenant(b.company.id, async (db) => (await db.query('SELECT id FROM companies')).map((r) => r.id));
    expect(seen).toEqual([b.company.id]);
    // No DELETE privilege on companies for the tenant role (purge is a guarded system operation).
    await expect(b.db((db) => db.exec('DELETE FROM companies'))).rejects.toThrow(/permission denied/);
    // The tenant id is validated as a UUID before it ever reaches SQL.
    await expect(withTenant("x' OR '1'='1", async () => 1)).rejects.toThrow(/Invalid company id/);
    // An unknown-but-valid id sees nothing at all.
    const none = await withTenant('00000000-0000-4000-8000-000000000000', (db) => db.query('SELECT id FROM companies'));
    expect(none).toEqual([]);
  });

  it("the API returns 404 (not 403) for another company's records, so their existence is not revealed", async () => {
    expect((await b.get(`/approvals/${aApprovalId}`)).status).toBe(404);
    expect((await b.post(`/approvals/${aApprovalId}/decision`, { decision: 'approve' })).status).toBe(404);
    expect((await b.post(`/approvals/${aApprovalId}/cancel`, {})).status).toBe(404);
    expect((await b.get(`/documents/${aDocId}/download`)).status).toBe(404);
    expect((await b.del(`/documents/${aDocId}`)).status).toBe(404);
    expect((await b.del(`/memory/${aMemoryId}`)).status).toBe(404);
    expect((await b.get(`/ceo/conversations/${aConversationId}/messages`)).status).toBe(404);
    // Still pending and intact for A.
    expect((await a.ok('GET', `/approvals/${aApprovalId}`)).approval.status).toBe('pending');
  });

  it("search, chat, lists, exports and the audit trail never contain the other company's data", async () => {
    expect(await b.ok('GET', '/memory?q=Alpha secret pricing undercut')).toEqual([]);
    expect((await b.ok('GET', '/documents')).length).toBe(0);
    const answer = await b.ok('POST', '/ceo/chat', { message: 'What do you know about the Alpha secret pricing plan?' });
    expect(answer.answer).not.toContain('12 percent');
    expect(JSON.stringify(answer)).not.toContain('Alpha will undercut');
    expect((await b.ok('GET', '/approvals')).items.length).toBe(0);
    const exported = JSON.stringify(await b.ok('POST', '/data/export'));
    // (B's own chat question mentions the word "Alpha"; what must never appear is A's content.)
    for (const secret of ['undercut competitors', '12 percent', '412 rupees', 'Alpha Textiles', 'Alpha discount rule']) expect(exported).not.toContain(secret);
    expect(exported).not.toContain(a.company.id);
    const audit = JSON.stringify(await b.ok('GET', '/audit?limit=500'));
    expect(audit).not.toContain('Alpha discount rule');
    expect(audit).not.toContain(a.company.id);
    const notes = JSON.stringify(await b.ok('GET', '/notifications'));
    expect(notes).not.toContain('Alpha discount rule');
  });

  it('documents are encrypted with a per-company key: one company cannot decrypt a file of another company', async () => {
    const { decryptBuffer } = await import('@transfinity/auth');
    const { storageRoot } = await import('@transfinity/company-memory');
    const { readFile } = await import('node:fs/promises');
    const row = await a.db((db) => db.one<any>('SELECT storage_key FROM documents WHERE id = $1', [aDocId]));
    const blob = await readFile(`${storageRoot()}/${row.storage_key}`);
    expect(decryptBuffer(a.company.id, blob).toString()).toContain('412 rupees');
    expect(() => decryptBuffer(b.company.id, blob)).toThrow();
  });

  it('realtime events are delivered only to the owning company', async () => {
    const { listenEvents } = await import('@transfinity/database');
    const seen: any[] = [];
    const stop = await listenEvents((e) => seen.push(e));
    await a.ok('POST', '/memory', { kind: 'note', title: 'event probe', content: 'alpha only' });
    const manager = await addUser(a, 'manager');
    await manager.ok('POST', '/ceo/policies', { title: 'Alpha event rule', content: 'Rule text', kind: 'rule' });
    await new Promise((r) => setTimeout(r, 300));
    await stop();
    expect(seen.length).toBeGreaterThan(0);
    // Every event names exactly one company; the SSE bridge filters on it (see services/api/src/routes/events.ts).
    expect(seen.every((e) => e.companyId === a.company.id)).toBe(true);
  });

  it('the platform admin API exposes tenant metadata only and is closed to company users', async () => {
    expect((await a.get('/api/v1/admin/overview')).status).toBe(403);
    expect((await a.get('/api/v1/admin/companies')).status).toBe(403);
  });
});
