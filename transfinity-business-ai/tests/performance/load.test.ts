import { afterAll, describe, expect, it } from 'vitest';
import { proposeAction } from '@transfinity/approval-engine';
import { createJobRunner } from '@transfinity/platform';
import { closeApp, createCompany, type Client } from '../helpers/app';

afterAll(closeApp);

/**
 * Performance smoke tests. They run in-process against a real PostgreSQL database and use
 * generous thresholds: the goal is to catch regressions (missing indexes, N+1 queries, lock
 * contention, double execution under concurrency), not to benchmark hardware.
 */
const percentile = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];

async function timed(fn: () => Promise<unknown>): Promise<number> {
  const t = performance.now();
  await fn();
  return performance.now() - t;
}

describe('performance smoke', () => {
  it('memory search stays fast with 3,000 items (full-text index is used)', async () => {
    const c = await createCompany('Perf Memory Co');
    await c.db((db) =>
      db.exec(
        `INSERT INTO memory_items (company_id, kind, title, content)
         SELECT $1, 'note', 'Note ' || g, 'Supplier ' || g || ' delivers cotton fabric batch ' || (g % 97) || ' to warehouse ' || (g % 13) || ' every week'
         FROM generate_series(1, 3000) g`,
        [c.company.id],
      ),
    );
    await c.ok('POST', '/memory', { kind: 'strategy', title: 'Diwali pricing', content: 'Offer a festival bundle of saree plus blouse at a combined price.' });
    const times: number[] = [];
    for (let i = 0; i < 40; i++) times.push(await timed(() => c.ok('GET', `/memory?q=${encodeURIComponent(i % 2 ? 'festival bundle saree' : `warehouse ${i % 13} cotton`)}`)));
    const found = await c.ok('GET', '/memory?q=festival bundle saree');
    expect(found[0].title).toBe('Diwali pricing');
    expect(percentile(times, 95)).toBeLessThan(400);
  }, 60_000);

  it('serves 300 mixed requests from 6 companies concurrently without errors or cross-talk', async () => {
    const companies: Client[] = [];
    for (let i = 0; i < 6; i++) {
      const c = await createCompany(`Load Co ${i}`);
      await c.ok('POST', '/memory', { kind: 'note', title: `marker-${c.company.id}`, content: `private marker of company ${i}` });
      companies.push(c);
    }
    const started = performance.now();
    const results = await Promise.all(
      Array.from({ length: 300 }, (_, n) => {
        const c = companies[n % companies.length];
        const path = ['/memory?limit=50', '/approvals', '/notifications', '/company', '/ceo/overview'][n % 5];
        return c.get(path).then((r) => ({ r, c, path }));
      }),
    );
    const elapsed = performance.now() - started;
    expect(results.filter((x) => x.r.status !== 200).map((x) => `${x.path}:${x.r.status}`)).toEqual([]);
    for (const { r, c, path } of results) {
      if (!path.startsWith('/memory')) continue;
      const markers = (r.body as any[]).filter((m) => m.title.startsWith('marker-')).map((m) => m.title);
      expect(markers).toEqual([`marker-${c.company.id}`]);
    }
    expect(elapsed).toBeLessThan(20_000);
  }, 60_000);

  it('ten simultaneous approvals of the same request execute it exactly once', async () => {
    const c = await createCompany('Race Co');
    const a = await c.db((db) =>
      proposeAction(db, { kind: 'agent', agentId: 'ceo' }, { actionType: 'ceo.send_external_message', title: 'Race', summary: 'race', payload: { channel: 'email', to: 'x@example.com', body: 'Only once please' } }),
    );
    const res = await Promise.all(Array.from({ length: 10 }, () => c.post(`/approvals/${a.id}/decision`, { decision: 'approve' })));
    expect(res.filter((r) => r.status === 200).length).toBe(1);
    expect(res.filter((r) => r.status === 409).length).toBe(9);
    const sent = await c.db((db) => db.one<{ n: number }>('SELECT count(*)::int AS n FROM outbound_messages WHERE approval_id = $1', [a.id]));
    expect(sent.n).toBe(1);
  }, 30_000);

  it('two workers draining the same queue never run a job twice', async () => {
    const c = await createCompany('Queue Co');
    for (let i = 0; i < 40; i++) {
      const a = await c.db((db) =>
        proposeAction(db, { kind: 'agent', agentId: 'ceo' }, { actionType: 'ceo.send_external_message', title: `Msg ${i}`, summary: 'bulk', payload: { channel: 'email', to: `c${i}@example.com`, body: `Message ${i}` } }),
      );
      await c.ok('POST', `/approvals/${a.id}/decision`, { decision: 'approve' });
    }
    const [w1, w2] = await Promise.all([createJobRunner(), createJobRunner()]);
    const started = performance.now();
    const [n1, n2] = await Promise.all([w1.runner.drain(), w2.runner.drain()]);
    const elapsed = performance.now() - started;
    const jobs = await c.db((db) => db.query<{ status: string; attempts: number }>("SELECT status, attempts FROM jobs WHERE type = 'message.send'"));
    expect(jobs.length).toBe(40);
    expect(jobs.every((j) => j.status === 'succeeded' && j.attempts === 1)).toBe(true);
    expect(n1 + n2).toBeGreaterThanOrEqual(40);
    const delivered = await c.db((db) => db.one<{ n: number }>("SELECT count(*)::int AS n FROM outbound_messages WHERE status = 'simulated'"));
    expect(delivered.n).toBe(40);
    expect(elapsed).toBeLessThan(15_000);
  }, 60_000);

  it('the audit chain of a busy company verifies quickly', async () => {
    const c = await createCompany('Audit Perf Co');
    for (let i = 0; i < 150; i++) await c.ok('POST', '/memory', { kind: 'note', title: `n${i}`, content: `content ${i}` });
    const ms = await timed(async () => expect(await c.ok('GET', '/audit/verify')).toEqual({ intact: true, brokenAt: null }));
    expect(ms).toBeLessThan(2000);
  }, 60_000);
});
