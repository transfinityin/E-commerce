import { addDays, badRequest, conflict, notFound, type Actor } from '@transfinity/shared';
import { audit, type TenantDb } from '@transfinity/database';
import { getProfile } from '@transfinity/company-memory';
import type { z } from 'zod';
import type { decisionInput, goalDraftPatch, goalInput, initiativeInput, initiativePatch, noteInput, notePatch, progressInput, swotInput, swotPatch } from './schemas';

type Row = Record<string, any>;
type UserActor = Extract<Actor, { kind: 'user' }>;

/** A goal is "behind" when its progress is more than this many points below the share of time already used. */
export const BEHIND_MARGIN_POINTS = 10;
/** An active goal without a progress update for this many days is flagged. */
export const STALE_UPDATE_DAYS = 14;
/** A goal due within DUE_SOON_DAYS with progress below DUE_SOON_MIN_PROGRESS is flagged. */
export const DUE_SOON_DAYS = 14;
export const DUE_SOON_MIN_PROGRESS = 70;

// ------------------------------------------------------------ goals ------------------------------------------------------------

/**
 * Goals with figures computed in SQL from the recorded values:
 *   progress_pct = (current - baseline) / (target - baseline)   (works for "reduce" goals too)
 *   elapsed_pct  = share of the start → due period that has passed
 */
const GOAL_SELECT = `
  WITH g AS (
    SELECT g.*,
      CASE WHEN g.target IS NULL OR g.current IS NULL OR g.target = coalesce(g.baseline, 0) THEN NULL
           ELSE round(100.0 * (g.current - coalesce(g.baseline, 0)) / (g.target - coalesce(g.baseline, 0)), 1) END AS progress_pct,
      CASE WHEN g.due_date IS NULL OR g.start_date IS NULL OR g.due_date <= g.start_date THEN NULL
           ELSE round(least(100, greatest(0, 100.0 * ($1::date - g.start_date) / (g.due_date - g.start_date))), 1) END AS elapsed_pct,
      (g.due_date - $1::date) AS days_left,
      floor(extract(epoch FROM (now() - coalesce(g.last_progress_at, g.adopted_at))) / 86400)::int AS days_since_update,
      EXISTS (SELECT 1 FROM approvals a WHERE a.related_type = 'strat_goal' AND a.related_id = g.id::text
                AND a.action_type IN ('strategy.adopt_goal', 'strategy.change_goal') AND a.status = 'pending') AS decision_pending
    FROM strat_goals g
  )
  SELECT g.*,
    CASE WHEN g.status <> 'active' THEN NULL
         WHEN g.progress_pct IS NULL THEN 'not_measured'
         WHEN g.elapsed_pct IS NOT NULL AND g.progress_pct < g.elapsed_pct - ${BEHIND_MARGIN_POINTS} THEN 'behind'
         ELSE 'on_track' END AS health
  FROM g`;

export async function listGoals(db: TenantDb, today: string, status?: string): Promise<Row[]> {
  return db.query(
    `${GOAL_SELECT} WHERE ($2::text IS NULL OR g.status = $2)
     ORDER BY array_position(ARRAY['active', 'proposed', 'achieved', 'missed', 'dropped'], g.status), g.due_date NULLS LAST, g.created_at`,
    [today, status ?? null],
  );
}

export async function getGoal(db: TenantDb, today: string, id: string): Promise<Row> {
  const goal = await db.maybeOne(`${GOAL_SELECT} WHERE g.id = $2`, [today, id]);
  if (!goal) throw notFound('Goal');
  return goal;
}

export async function getGoalDetail(db: TenantDb, today: string, id: string): Promise<Row> {
  const goal = await getGoal(db, today, id);
  const updates = await db.query(
    'SELECT u.id, u.recorded_on, u.value, u.note, usr.name AS recorded_by, u.created_at FROM strat_goal_updates u LEFT JOIN users usr ON usr.id = u.created_by WHERE u.goal_id = $1 ORDER BY u.recorded_on, u.created_at',
    [id],
  );
  const initiatives = await db.query('SELECT id, title, owner, status, start_date, end_date FROM strat_initiatives WHERE goal_id = $1 ORDER BY created_at', [id]);
  const decisions = await db.query(
    `SELECT d.id, d.kind, d.reason, d.changes, d.approval_id, d.created_at, u.name AS decided_by
     FROM strat_goal_decisions d JOIN approvals a ON a.id = d.approval_id LEFT JOIN users u ON u.id = a.decided_by
     WHERE d.goal_id = $1 ORDER BY d.created_at`,
    [id],
  );
  return { ...goal, updates, initiatives, decisions };
}

export interface GoalDraft {
  title: string;
  description?: string | null;
  metric?: string | null;
  unit?: string | null;
  baseline?: number | null;
  target?: number | null;
  current?: number | null;
  startDate?: string | null;
  dueDate?: string | null;
  owner?: string | null;
}

/** Create a goal as a proposal. It is not a company goal until the Founder adopts it. */
export async function createGoal(db: TenantDb, actor: Actor, today: string, input: GoalDraft, source: 'manual' | 'profile_draft' | 'agent' = 'manual'): Promise<Row> {
  if (input.startDate && input.dueDate && input.dueDate <= input.startDate) throw badRequest('The due date must be after the start date');
  const row = await db.insert('strat_goals', {
    title: input.title,
    description: input.description ?? null,
    metric: input.metric ?? null,
    unit: input.unit ?? null,
    baseline: input.baseline ?? null,
    target: input.target ?? null,
    current: input.current ?? input.baseline ?? null,
    start_date: input.startDate ?? today,
    due_date: input.dueDate ?? null,
    owner: input.owner ?? null,
    source,
    created_by: actor.kind === 'user' ? actor.userId : null,
  });
  await audit(db, actor, { action: 'strategy.goal.proposed', entityType: 'strat_goal', entityId: row.id, summary: `Goal proposed: ${row.title}` });
  return getGoal(db, today, row.id);
}

export async function updateGoalDraft(db: TenantDb, actor: Actor, today: string, id: string, patch: z.infer<typeof goalDraftPatch>): Promise<Row> {
  const goal = await getGoal(db, today, id);
  if (goal.status !== 'proposed') throw conflict('This goal has been adopted. Changing it is a Founder decision — use "Change goal".');
  if (goal.decision_pending) throw conflict('This goal is waiting for the Founder’s decision and cannot be edited until it is decided.');
  const start = patch.startDate === undefined ? goal.start_date : patch.startDate;
  const due = patch.dueDate === undefined ? goal.due_date : patch.dueDate;
  if (start && due && due <= start) throw badRequest('The due date must be after the start date');
  await db.update('strat_goals', id, {
    title: patch.title,
    description: patch.description,
    metric: patch.metric,
    unit: patch.unit,
    baseline: patch.baseline,
    target: patch.target,
    current: patch.current,
    start_date: patch.startDate,
    due_date: patch.dueDate,
    owner: patch.owner,
  });
  await audit(db, actor, { action: 'strategy.goal.draft_updated', entityType: 'strat_goal', entityId: id, summary: `Proposed goal edited: ${patch.title ?? goal.title}` });
  return getGoal(db, today, id);
}

export async function deleteGoalDraft(db: TenantDb, actor: Actor, today: string, id: string): Promise<void> {
  const goal = await getGoal(db, today, id);
  if (goal.status !== 'proposed') throw conflict('An adopted goal cannot be deleted. Ask the Founder to drop it with "Change goal".');
  if (goal.decision_pending) throw conflict('This goal is waiting for the Founder’s decision.');
  await db.exec('DELETE FROM strat_goals WHERE id = $1', [id]);
  await audit(db, actor, { action: 'strategy.goal.draft_deleted', entityType: 'strat_goal', entityId: id, summary: `Proposed goal removed: ${goal.title}` });
}

/** Record where the goal's measure stands today. A fact about progress, not a change to the goal. */
export async function recordProgress(db: TenantDb, actor: UserActor, today: string, id: string, input: z.infer<typeof progressInput>): Promise<Row> {
  const goal = await getGoal(db, today, id);
  if (goal.status !== 'active') throw conflict(`Progress can only be recorded on an active goal (this one is ${goal.status})`);
  const date = input.date ?? today;
  if (date > today) throw badRequest('The progress date cannot be in the future');
  await db.insert('strat_goal_updates', { goal_id: id, value: input.value, note: input.note ?? null, recorded_on: date, created_by: actor.userId });
  // The goal shows the value of the most recent dated update.
  await db.exec(
    `UPDATE strat_goals SET last_progress_at = now(),
            current = (SELECT value FROM strat_goal_updates WHERE goal_id = $1 ORDER BY recorded_on DESC, created_at DESC LIMIT 1)
     WHERE id = $1`,
    [id],
  );
  await audit(db, actor, { action: 'strategy.goal.progress', entityType: 'strat_goal', entityId: id, summary: `Progress on "${goal.title}": ${input.value}${goal.unit ? ` ${goal.unit}` : ''}${input.note ? ` — ${input.note}` : ''}` });
  return getGoal(db, today, id);
}

/**
 * Draft goals from the Founder's onboarding answers ("goals for the next 12 months").
 * Only the Founder's own words are used: a percentage in the text becomes the target, anything
 * else is left for a person to define. The drafts are proposals, never adopted here.
 */
export async function draftGoalsFromProfile(db: TenantDb, actor: Actor, today: string): Promise<{ created: Row[]; skipped: string[]; profileHasGoals: boolean }> {
  const profile = await getProfile(db);
  const raw = profile.goals_12m;
  const items: string[] = (Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,\n;]/) : []).map((s: unknown) => String(s).trim()).filter((s: string) => s.length >= 3);
  const existing = new Set((await db.query<{ t: string }>('SELECT lower(title) AS t FROM strat_goals')).map((r) => r.t));
  const created: Row[] = [];
  const skipped: string[] = [];
  for (const item of items.slice(0, 12)) {
    const title = item.slice(0, 200);
    if (existing.has(title.toLowerCase())) {
      skipped.push(title);
      continue;
    }
    existing.add(title.toLowerCase());
    const pct = title.match(/(\d+(?:\.\d+)?)\s*(%|percent)/i);
    created.push(
      await createGoal(
        db,
        actor,
        today,
        {
          title,
          description:
            `Drafted from the Founder's onboarding answer "Goals for the next 12 months": "${item}". ` +
            (pct ? 'The percentage was taken from that answer; confirm how it will be measured.' : 'No measure or target was stated; define them before adoption.'),
          metric: pct ? `${title} (change vs. start, %)` : null,
          unit: pct ? '%' : null,
          baseline: pct ? 0 : null,
          target: pct ? Number(pct[1]) : null,
          dueDate: addDays(today, 365),
        },
        'profile_draft',
      ),
    );
  }
  return { created, skipped, profileHasGoals: items.length > 0 };
}

// ------------------------------------------------------------ initiatives ------------------------------------------------------------

const INITIATIVE_SELECT = 'SELECT i.*, g.title AS goal_title FROM strat_initiatives i LEFT JOIN strat_goals g ON g.id = i.goal_id';

async function assertGoal(db: TenantDb, goalId: string | null | undefined): Promise<void> {
  if (goalId && !(await db.maybeOne('SELECT 1 FROM strat_goals WHERE id = $1', [goalId]))) throw notFound('Goal');
}

export async function listInitiatives(db: TenantDb, filter: { status?: string; goalId?: string } = {}): Promise<Row[]> {
  return db.query(
    `${INITIATIVE_SELECT} WHERE ($1::text IS NULL OR i.status = $1) AND ($2::uuid IS NULL OR i.goal_id = $2)
     ORDER BY array_position(ARRAY['in_progress', 'planned', 'on_hold', 'done', 'cancelled'], i.status), i.end_date NULLS LAST, i.created_at`,
    [filter.status ?? null, filter.goalId ?? null],
  );
}

export async function createInitiative(db: TenantDb, actor: UserActor, input: z.infer<typeof initiativeInput>): Promise<Row> {
  await assertGoal(db, input.goalId);
  if (input.startDate && input.endDate && input.endDate < input.startDate) throw badRequest('The end date cannot be before the start date');
  const row = await db.insert('strat_initiatives', {
    title: input.title, description: input.description ?? null, goal_id: input.goalId ?? null, owner: input.owner ?? null, status: input.status,
    start_date: input.startDate ?? null, end_date: input.endDate ?? null, created_by: actor.userId,
  });
  await audit(db, actor, { action: 'strategy.initiative.created', entityType: 'strat_initiative', entityId: row.id, summary: `Initiative added: ${row.title}` });
  return db.one(`${INITIATIVE_SELECT} WHERE i.id = $1`, [row.id]);
}

export async function updateInitiative(db: TenantDb, actor: Actor, id: string, patch: z.infer<typeof initiativePatch>): Promise<Row> {
  await assertGoal(db, patch.goalId);
  const row = await db.update('strat_initiatives', id, {
    title: patch.title, description: patch.description, goal_id: patch.goalId, owner: patch.owner, status: patch.status, start_date: patch.startDate, end_date: patch.endDate,
  });
  if (!row) throw notFound('Initiative');
  await audit(db, actor, { action: 'strategy.initiative.updated', entityType: 'strat_initiative', entityId: id, summary: `Initiative updated: ${row.title} (${row.status})` });
  return db.one(`${INITIATIVE_SELECT} WHERE i.id = $1`, [id]);
}

// ------------------------------------------------------------ SWOT, decisions, notes ------------------------------------------------------------

export async function listSwot(db: TenantDb, quadrant?: string): Promise<Row[]> {
  return db.query(
    `SELECT * FROM strat_swot WHERE ($1::text IS NULL OR quadrant = $1)
     ORDER BY array_position(ARRAY['strength', 'weakness', 'opportunity', 'threat'], quadrant), created_at`,
    [quadrant ?? null],
  );
}
export async function createSwot(db: TenantDb, actor: UserActor, input: z.infer<typeof swotInput>): Promise<Row> {
  const row = await db.insert('strat_swot', { quadrant: input.quadrant, content: input.content, basis: input.basis ?? null, created_by: actor.userId });
  await audit(db, actor, { action: 'strategy.swot.created', entityType: 'strat_swot', entityId: row.id, summary: `SWOT ${row.quadrant}: ${row.content.slice(0, 120)}` });
  return row;
}
export async function updateSwot(db: TenantDb, actor: Actor, id: string, patch: z.infer<typeof swotPatch>): Promise<Row> {
  const row = await db.update('strat_swot', id, { quadrant: patch.quadrant, content: patch.content, basis: patch.basis });
  if (!row) throw notFound('SWOT entry');
  await audit(db, actor, { action: 'strategy.swot.updated', entityType: 'strat_swot', entityId: id, summary: `SWOT ${row.quadrant} updated` });
  return row;
}

export async function listDecisions(db: TenantDb, limit = 200): Promise<Row[]> {
  return db.query(
    `SELECT d.*, g.title AS goal_title, a.title AS approval_title, a.status AS approval_status
     FROM strat_decisions d LEFT JOIN strat_goals g ON g.id = d.goal_id LEFT JOIN approvals a ON a.id = d.approval_id
     ORDER BY d.decided_on DESC, d.created_at DESC LIMIT $1`,
    [Math.min(limit, 500)],
  );
}
/** Log a strategic decision a person has made. The log is append-only. */
export async function logDecision(db: TenantDb, actor: UserActor, today: string, input: z.infer<typeof decisionInput>): Promise<Row> {
  if (input.approvalId && !(await db.maybeOne('SELECT 1 FROM approvals WHERE id = $1', [input.approvalId]))) throw notFound('Approval');
  await assertGoal(db, input.goalId);
  if (input.decidedOn && input.decidedOn > today) throw badRequest('The decision date cannot be in the future');
  const row = await db.insert('strat_decisions', {
    decision: input.decision, rationale: input.rationale ?? null, decided_on: input.decidedOn ?? today, decided_by: input.decidedBy ?? actor.name ?? null,
    approval_id: input.approvalId ?? null, goal_id: input.goalId ?? null, created_by: actor.userId,
  });
  await audit(db, actor, { action: 'strategy.decision.logged', entityType: 'strat_decision', entityId: row.id, summary: `Decision logged: ${row.decision.slice(0, 160)}` });
  return row;
}

export async function listNotes(db: TenantDb, q?: string): Promise<Row[]> {
  return db.query(
    `SELECT * FROM strat_notes WHERE ($1::text IS NULL OR title ILIKE '%' || $1 || '%' OR content ILIKE '%' || $1 || '%' OR $1 = ANY(tags))
     ORDER BY updated_at DESC LIMIT 300`,
    [q?.trim() || null],
  );
}
export async function createNote(db: TenantDb, actor: Actor, input: z.infer<typeof noteInput>): Promise<Row> {
  const row = await db.insert('strat_notes', {
    title: input.title, content: input.content, tags: input.tags ?? [], author: actor.kind === 'user' ? (actor.name ?? null) : 'Strategy agent (working note)',
    created_by: actor.kind === 'user' ? actor.userId : null,
  });
  await audit(db, actor, { action: 'strategy.note.created', entityType: 'strat_note', entityId: row.id, summary: `Strategy note: ${row.title}` });
  return row;
}
export async function updateNote(db: TenantDb, actor: Actor, id: string, patch: z.infer<typeof notePatch>): Promise<Row> {
  const row = await db.update('strat_notes', id, { title: patch.title, content: patch.content, tags: patch.tags });
  if (!row) throw notFound('Note');
  await audit(db, actor, { action: 'strategy.note.updated', entityType: 'strat_note', entityId: id, summary: `Strategy note updated: ${row.title}` });
  return row;
}

/** Delete an internal working record (initiative, SWOT entry or note). */
export async function deleteRecord(db: TenantDb, actor: Actor, table: 'strat_initiatives' | 'strat_swot' | 'strat_notes', what: string, id: string): Promise<void> {
  const n = await db.exec(`DELETE FROM ${table} WHERE id = $1`, [id]);
  if (!n) throw notFound(what);
  await audit(db, actor, { action: `strategy.${table.replace('strat_', '')}.deleted`, entityType: table, entityId: id, summary: `${what} deleted` });
}

// ------------------------------------------------------------ overview ------------------------------------------------------------

export interface StrategyOverview {
  goals: number;
  active: number;
  proposed: number;
  awaitingFounder: number;
  measured: number;
  avgProgressPct: number | null;
  behind: number;
  onTrack: number;
  initiativesInProgress: number;
  simulations: number;
}

export async function overview(db: TenantDb, today: string): Promise<StrategyOverview> {
  const r = await db.one<any>(
    `WITH x AS (${GOAL_SELECT})
     SELECT count(*)::int AS goals,
            count(*) FILTER (WHERE status = 'active')::int AS active,
            count(*) FILTER (WHERE status = 'proposed')::int AS proposed,
            count(*) FILTER (WHERE decision_pending)::int AS awaiting,
            count(*) FILTER (WHERE status = 'active' AND progress_pct IS NOT NULL)::int AS measured,
            round(avg(progress_pct) FILTER (WHERE status = 'active'), 1) AS avg_progress,
            count(*) FILTER (WHERE health = 'behind')::int AS behind,
            count(*) FILTER (WHERE health = 'on_track')::int AS on_track,
            (SELECT count(*)::int FROM strat_initiatives WHERE status = 'in_progress') AS initiatives,
            (SELECT count(*)::int FROM strat_simulations) AS simulations
     FROM x`,
    [today],
  );
  return {
    goals: r.goals, active: r.active, proposed: r.proposed, awaitingFounder: r.awaiting, measured: r.measured, avgProgressPct: r.avg_progress,
    behind: r.behind, onTrack: r.on_track, initiativesInProgress: r.initiatives, simulations: r.simulations,
  };
}
