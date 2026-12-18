import os from 'node:os';
import { sleep } from '@transfinity/shared';
import { withSystem, withTenant, type Db, type TenantDb } from './db';
import { notify } from './notify';

export interface JobRow {
  id: string;
  company_id: string | null;
  type: string;
  payload: Record<string, any>;
  status: string;
  attempts: number;
  max_attempts: number;
}

export interface EnqueueOptions {
  runAt?: Date;
  maxAttempts?: number;
  /** Only one queued/running job may exist per dedupe key. */
  dedupeKey?: string;
}

/** Enqueue a job for this company inside the current transaction (it becomes visible on COMMIT). */
export async function enqueueJob(db: TenantDb, type: string, payload: Record<string, unknown> = {}, opts: EnqueueOptions = {}): Promise<string | null> {
  const row = await db.maybeOne<{ id: string }>(
    `INSERT INTO jobs (company_id, type, payload, run_at, max_attempts, dedupe_key)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running') DO NOTHING
     RETURNING id`,
    [db.companyId, type, JSON.stringify(payload), opts.runAt ?? new Date(), opts.maxAttempts ?? 4, opts.dedupeKey ?? null],
  );
  return row?.id ?? null;
}

export async function enqueueSystemJob(db: Db, type: string, payload: Record<string, unknown> = {}, opts: EnqueueOptions = {}): Promise<string | null> {
  const row = await db.maybeOne<{ id: string }>(
    `INSERT INTO jobs (company_id, type, payload, run_at, max_attempts, dedupe_key)
     VALUES (NULL, $1, $2, $3, $4, $5)
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running') DO NOTHING
     RETURNING id`,
    [type, JSON.stringify(payload), opts.runAt ?? new Date(), opts.maxAttempts ?? 4, opts.dedupeKey ?? null],
  );
  return row?.id ?? null;
}

export type JobHandler = (ctx: { job: JobRow; db: TenantDb }) => Promise<unknown>;
export type SystemJobHandler = (ctx: { job: JobRow }) => Promise<unknown>;

export interface JobRunnerOptions {
  handlers: Record<string, JobHandler>;
  systemHandlers?: Record<string, SystemJobHandler>;
  workerId?: string;
  pollMs?: number;
  log?: (msg: string, extra?: unknown) => void;
}

const BACKOFF_SECONDS = [5, 30, 120, 600];

/**
 * Persistent queue worker. Jobs are claimed with FOR UPDATE SKIP LOCKED, so any number of
 * workers (or the API's embedded worker) can run side by side. Failures retry with backoff;
 * after max_attempts the job is marked dead and the Founder is notified (human escalation).
 */
export class JobRunner {
  private running = false;
  private loop?: Promise<void>;
  readonly workerId: string;

  constructor(private readonly opts: JobRunnerOptions) {
    this.workerId = opts.workerId ?? `${os.hostname()}-${process.pid}`;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }
  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  private async run(): Promise<void> {
    const poll = this.opts.pollMs ?? 1000;
    while (this.running) {
      try {
        const did = await this.runOnce();
        if (!did) await sleep(poll);
      } catch (err) {
        this.opts.log?.('job loop error', (err as Error).message);
        await sleep(poll);
      }
    }
  }

  /** Claim and run a single ready job. Returns false when the queue is empty. */
  async runOnce(onlyJobId?: string): Promise<boolean> {
    const job = await withSystem((db) =>
      db.maybeOne<JobRow>(
        `UPDATE jobs SET status = 'running', locked_by = $1, locked_at = now(), attempts = attempts + 1
         WHERE id = (
           SELECT id FROM jobs
           WHERE status = 'queued' AND run_at <= now() AND ($2::uuid IS NULL OR id = $2)
           ORDER BY run_at FOR UPDATE SKIP LOCKED LIMIT 1
         ) RETURNING *`,
        [this.workerId, onlyJobId ?? null],
      ),
    );
    if (!job) return false;
    await this.execute(job);
    return true;
  }

  /** Drain everything that is ready right now (used by tests and the embedded worker after a request). */
  async drain(max = 200): Promise<number> {
    let n = 0;
    while (n < max && (await this.runOnce())) n++;
    return n;
  }

  private async execute(job: JobRow): Promise<void> {
    try {
      let result: unknown;
      if (job.company_id) {
        const handler = this.opts.handlers[job.type];
        if (!handler) throw new Error(`No handler registered for job type "${job.type}"`);
        result = await withTenant(job.company_id, (db) => handler({ job, db }));
      } else {
        const handler = this.opts.systemHandlers?.[job.type];
        if (!handler) throw new Error(`No system handler registered for job type "${job.type}"`);
        result = await handler({ job });
      }
      await withSystem((db) =>
        db.exec(`UPDATE jobs SET status = 'succeeded', finished_at = now(), result = $2, last_error = NULL WHERE id = $1`, [
          job.id,
          JSON.stringify(result ?? null),
        ]),
      );
    } catch (err) {
      const message = (err as Error).message ?? String(err);
      const dead = job.attempts >= job.max_attempts;
      const delay = BACKOFF_SECONDS[Math.min(job.attempts - 1, BACKOFF_SECONDS.length - 1)];
      this.opts.log?.(`job ${job.type} failed (attempt ${job.attempts}/${job.max_attempts})`, message);
      await withSystem((db) =>
        db.exec(
          `UPDATE jobs SET status = $2, last_error = $3, run_at = now() + ($4 || ' seconds')::interval,
             finished_at = CASE WHEN $2 = 'dead' THEN now() ELSE NULL END WHERE id = $1`,
          [job.id, dead ? 'dead' : 'queued', message.slice(0, 2000), String(delay)],
        ),
      );
      if (dead && job.company_id) {
        await withTenant(job.company_id, (db) =>
          notify(db, {
            kind: 'job.dead',
            severity: 'warning',
            title: `A background task needs your attention: ${job.type}`,
            body: `It failed ${job.attempts} times and was stopped. Last error: ${message.slice(0, 300)}`,
            data: { jobId: job.id, type: job.type },
          }),
        ).catch(() => undefined);
      }
    }
  }
}
