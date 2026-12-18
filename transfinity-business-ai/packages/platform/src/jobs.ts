import { rm } from 'node:fs/promises';
import path from 'node:path';
import { todayInTz } from '@transfinity/shared';
import { JobRunner, enqueueJob, enqueueSystemJob, withSystem, withTenant, type JobHandler, type SystemJobHandler } from '@transfinity/database';
import { allJobHandlers } from '@transfinity/department-kit';
import { deliverOutboundMessage } from '@transfinity/integrations';
import { executeApproval } from '@transfinity/approval-engine';
import { storageRoot } from '@transfinity/company-memory';
import { installAllDepartments } from './departments';

/** Jobs owned by the platform itself (departments contribute theirs through their module). */
const coreHandlers: Record<string, JobHandler> = {
  'message.send': ({ db, job }) => deliverOutboundMessage(db, job.payload.messageId),
  /** Retry of an approved-but-failed action, queued by the Founder from the Approval Center. */
  'approval.execute': async ({ db, job }) => {
    const a = await executeApproval(db, job.payload.approvalId);
    return { status: a.status };
  },
};

/** Enqueue the daily cycle for every onboarded company whose local time has passed the briefing hour. */
export async function scheduleDailyCycles(now = new Date()): Promise<number> {
  const hour = Number(process.env.DAILY_BRIEFING_HOUR ?? 7);
  const companies = await withSystem((db) =>
    db.query<{ id: string; timezone: string }>("SELECT id, timezone FROM companies WHERE onboarding_status = 'completed' AND NOT emergency_stop AND deletion_requested_at IS NULL"),
  );
  let n = 0;
  for (const c of companies) {
    const localHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: c.timezone, hour: '2-digit', hour12: false }).format(now));
    if (localHour < hour) continue;
    const today = todayInTz(c.timezone, now);
    const queued = await withTenant(c.id, async (db) => {
      if (await db.maybeOne('SELECT 1 FROM briefings WHERE briefing_date = $1', [today])) return false;
      return Boolean(await enqueueJob(db, 'ceo.daily_cycle', { date: today }, { dedupeKey: `ceo.daily_cycle:${c.id}:${today}` }));
    });
    if (queued) n++;
  }
  return n;
}

/**
 * Permanently delete a company and everything it owns (data-deletion control).
 * Rows go through ON DELETE CASCADE; encrypted files are removed from storage.
 */
export async function purgeCompany(companyId: string): Promise<void> {
  await withSystem(async (db) => {
    await db.exec("SELECT set_config('app.allow_company_purge', 'on', true)");
    await db.exec('DELETE FROM companies WHERE id = $1', [companyId]);
  });
  await rm(path.join(storageRoot(), companyId), { recursive: true, force: true });
}

export async function purgeDueCompanies(): Promise<string[]> {
  const grace = Number(process.env.DELETION_GRACE_DAYS ?? 7);
  const due = await withSystem((db) =>
    db.query<{ id: string }>("SELECT id FROM companies WHERE deletion_requested_at IS NOT NULL AND deletion_requested_at < now() - make_interval(days => $1::int)", [grace]),
  );
  for (const c of due) await purgeCompany(c.id);
  return due.map((c) => c.id);
}

const systemHandlers: Record<string, SystemJobHandler> = {
  'system.tick': async () => {
    const scheduled = await scheduleDailyCycles();
    const purged = await purgeDueCompanies();
    await withSystem((db) => db.exec("DELETE FROM sessions WHERE expires_at < now() - interval '7 days'"));
    await withSystem((db) => db.exec("DELETE FROM jobs WHERE status IN ('succeeded', 'cancelled') AND finished_at < now() - interval '14 days'"));
    return { scheduled, purged: purged.length };
  },
};

export interface PlatformRunner {
  runner: JobRunner;
  start: () => void;
  stop: () => Promise<void>;
}

/** Build the job runner with every department's handlers. Used by services/workers and by the API's embedded worker. */
export async function createJobRunner(opts: { log?: (msg: string, extra?: unknown) => void; pollMs?: number; tickMinutes?: number } = {}): Promise<PlatformRunner> {
  await installAllDepartments();
  const runner = new JobRunner({ handlers: { ...allJobHandlers(), ...coreHandlers }, systemHandlers, log: opts.log, pollMs: opts.pollMs });
  let timer: NodeJS.Timeout | undefined;
  const tick = () =>
    withSystem((db) => enqueueSystemJob(db, 'system.tick', {}, { dedupeKey: 'system.tick', maxAttempts: 1 })).catch((err) => opts.log?.('tick enqueue failed', (err as Error).message));
  return {
    runner,
    start() {
      runner.start();
      void tick();
      timer = setInterval(tick, (opts.tickMinutes ?? 10) * 60_000);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      await runner.stop();
    },
  };
}
