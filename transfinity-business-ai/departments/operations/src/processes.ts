import { badRequest, conflict, notFound, type Actor } from '@transfinity/shared';
import { audit, type TenantDb } from '@transfinity/database';

/** SOP / checklist templates and runs, the operational issues log, and manual shipment tracking. */

type UserActor = Extract<Actor, { kind: 'user' }>;

export function parseSteps(input: string[] | string): { title: string }[] {
  const list = (Array.isArray(input) ? input : input.split(/\r?\n/)).map((s) => s.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim()).filter(Boolean);
  if (list.length === 0) throw badRequest('A checklist needs at least one step');
  if (list.length > 60) throw badRequest('A checklist can have at most 60 steps');
  return list.map((title) => ({ title: title.slice(0, 300) }));
}

export async function listChecklists(db: TenantDb, today: string): Promise<any[]> {
  return db.query(
    `SELECT c.id, c.name, c.description, c.frequency, c.is_active, jsonb_array_length(c.steps) AS step_count, c.created_at,
            r.id AS today_run_id, COALESCE(r.status, 'not_started') AS today_status,
            (SELECT count(*)::int FROM ops_checklist_run_steps s WHERE s.run_id = r.id AND s.done) AS today_done
     FROM ops_checklists c LEFT JOIN ops_checklist_runs r ON r.checklist_id = c.id AND r.run_date = $1::date
     ORDER BY c.is_active DESC, c.name`,
    [today],
  );
}

export async function createChecklist(db: TenantDb, actor: UserActor, input: { name: string; description?: string; frequency?: string; steps: string[] | string }): Promise<any> {
  const row = await db.insert('ops_checklists', { name: input.name.trim(), description: input.description ?? '', frequency: input.frequency ?? 'daily', steps: parseSteps(input.steps), created_by: actor.userId });
  await audit(db, actor, { action: 'operations.checklist.created', entityType: 'ops_checklist', entityId: row.id, summary: `Checklist "${row.name}" created with ${row.steps.length} step(s)` });
  return row;
}

export async function updateChecklist(db: TenantDb, actor: Actor, id: string, patch: { name?: string; description?: string; frequency?: string; steps?: string[] | string; isActive?: boolean }): Promise<any> {
  const row = await db.update('ops_checklists', id, { name: patch.name?.trim(), description: patch.description, frequency: patch.frequency, steps: patch.steps === undefined ? undefined : parseSteps(patch.steps), is_active: patch.isActive });
  if (!row) throw notFound('Checklist');
  await audit(db, actor, { action: 'operations.checklist.updated', entityType: 'ops_checklist', entityId: id, summary: `Checklist "${row.name}" updated (applies to future runs)`, data: { fields: Object.keys(patch) } });
  return row;
}

/** Start (or return) the run of a checklist for one date. The steps are copied so later template edits do not rewrite history. */
export async function startRun(db: TenantDb, actor: Actor | null, checklistId: string, date: string): Promise<any> {
  const c = await db.maybeOne<any>('SELECT * FROM ops_checklists WHERE id = $1', [checklistId]);
  if (!c) throw notFound('Checklist');
  if (!c.is_active) throw conflict('This checklist is switched off');
  const run = await db.maybeOne<any>(
    `INSERT INTO ops_checklist_runs (company_id, checklist_id, checklist_name, run_date, started_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (company_id, checklist_id, run_date) DO NOTHING RETURNING *`,
    [db.companyId, c.id, c.name, date, actor?.kind === 'user' ? actor.userId : null],
  );
  if (run) {
    await db.exec(
      `INSERT INTO ops_checklist_run_steps (company_id, run_id, position, title)
       SELECT $1, $2, ord::int, step->>'title' FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS t(step, ord)`,
      [db.companyId, run.id, JSON.stringify(c.steps)],
    );
    if (actor) await audit(db, actor, { action: 'operations.checklist_run.started', entityType: 'ops_checklist_run', entityId: run.id, summary: `Checklist "${c.name}" started for ${date}` });
  }
  const existing = run ?? (await db.one<any>('SELECT * FROM ops_checklist_runs WHERE checklist_id = $1 AND run_date = $2', [c.id, date]));
  return getRun(db, existing.id);
}

export async function getRun(db: TenantDb, id: string): Promise<any> {
  const run = await db.maybeOne<any>('SELECT * FROM ops_checklist_runs WHERE id = $1', [id]);
  if (!run) throw notFound('Checklist run');
  const steps = await db.query('SELECT id, position, title, done, done_by_name, done_at, note FROM ops_checklist_run_steps WHERE run_id = $1 ORDER BY position', [id]);
  return { ...run, steps };
}

export async function listRuns(db: TenantDb, filter: { date?: string } = {}): Promise<any[]> {
  return db.query(
    `SELECT r.id, r.checklist_id, r.checklist_name, r.run_date, r.status, r.completed_at, r.created_at,
            count(s.*)::int AS step_count, count(s.*) FILTER (WHERE s.done)::int AS done_count
     FROM ops_checklist_runs r LEFT JOIN ops_checklist_run_steps s ON s.run_id = r.id
     WHERE ($1::date IS NULL OR r.run_date = $1::date) GROUP BY r.id ORDER BY r.run_date DESC, r.checklist_name LIMIT 300`,
    [filter.date ?? null],
  );
}

/** The steps of one day, one row per step. Daily checklists get their run for that day opened automatically. */
export async function listSteps(db: TenantDb, date: string, autoStartDaily: boolean): Promise<any[]> {
  if (autoStartDaily) {
    const missing = await db.query<{ id: string }>(
      `SELECT c.id FROM ops_checklists c WHERE c.is_active AND c.frequency = 'daily'
         AND NOT EXISTS (SELECT 1 FROM ops_checklist_runs r WHERE r.checklist_id = c.id AND r.run_date = $1::date)`,
      [date],
    );
    for (const m of missing) await startRun(db, null, m.id, date);
  }
  return db.query(
    `SELECT s.id, r.id AS run_id, r.checklist_name, r.run_date, s.position, s.title, s.done, s.done_by_name, s.done_at, s.note
     FROM ops_checklist_run_steps s JOIN ops_checklist_runs r ON r.id = s.run_id
     WHERE r.run_date = $1::date ORDER BY r.checklist_name, s.position`,
    [date],
  );
}

export async function completeStep(db: TenantDb, actor: UserActor, stepId: string, note?: string): Promise<any> {
  const step = await db.maybeOne<any>(
    `UPDATE ops_checklist_run_steps SET done = true, done_by = $2, done_by_name = $3, done_at = now(), note = COALESCE($4, note)
     WHERE id = $1 AND NOT done RETURNING *`,
    [stepId, actor.userId, actor.name ?? null, note ?? null],
  );
  if (!step) {
    if (!(await db.maybeOne('SELECT 1 FROM ops_checklist_run_steps WHERE id = $1', [stepId]))) throw notFound('Checklist step');
    throw conflict('This step is already completed');
  }
  const open = await db.one<{ n: number }>('SELECT count(*)::int AS n FROM ops_checklist_run_steps WHERE run_id = $1 AND NOT done', [step.run_id]);
  if (open.n === 0) await db.exec("UPDATE ops_checklist_runs SET status = 'completed', completed_at = now() WHERE id = $1", [step.run_id]);
  await audit(db, actor, { action: 'operations.checklist_step.completed', entityType: 'ops_checklist_run', entityId: step.run_id, summary: `Step "${step.title}" completed${open.n === 0 ? ' — checklist finished' : ''}` });
  return { ...step, run_completed: open.n === 0 };
}

/** Daily checklists and how far their run for `date` got. */
export async function dailyChecklistStatus(db: TenantDb, date: string): Promise<{ name: string; steps: number; done: number; started: boolean }[]> {
  return db.query<any>(
    `SELECT c.name, jsonb_array_length(c.steps) AS steps, (r.id IS NOT NULL) AS started,
            COALESCE((SELECT count(*)::int FROM ops_checklist_run_steps s WHERE s.run_id = r.id AND s.done), 0) AS done
     FROM ops_checklists c LEFT JOIN ops_checklist_runs r ON r.checklist_id = c.id AND r.run_date = $1::date
     WHERE c.is_active AND c.frequency = 'daily' ORDER BY c.name`,
    [date],
  );
}

// ------------------------------------------------------------------ issues

export interface IssueInput {
  title: string;
  description?: string;
  category?: string;
  severity?: 'low' | 'medium' | 'high' | 'critical';
  relatedSku?: string | null;
}

export async function createIssue(db: TenantDb, actor: Actor, input: IssueInput): Promise<any> {
  const row = await db.insert('ops_issues', {
    title: input.title.trim(),
    description: input.description ?? '',
    category: input.category?.trim() || 'general',
    severity: input.severity ?? 'medium',
    related_sku: input.relatedSku ?? null,
    reported_by_type: actor.kind,
    reported_by: actor.kind === 'user' ? actor.userId : null,
    reported_by_name: actor.kind === 'user' ? (actor.name ?? null) : actor.kind === 'agent' ? `${actor.agentId} agent` : actor.name,
  });
  await audit(db, actor, { action: 'operations.issue.logged', entityType: 'ops_issue', entityId: row.id, summary: `Operational issue logged (${row.severity}): ${row.title}` });
  return row;
}

export async function listIssues(db: TenantDb, filter: { status?: string } = {}): Promise<any[]> {
  return db.query(
    `SELECT id, title, description, category, severity, status, related_sku, resolution, resolved_at, reported_by_name, created_at, updated_at,
            (CURRENT_DATE - created_at::date) AS age_days
     FROM ops_issues
     WHERE ($1::text IS NULL OR status = $1 OR ($1 = 'unresolved' AND status <> 'resolved'))
     ORDER BY (status = 'resolved'), array_position(ARRAY['critical', 'high', 'medium', 'low'], severity), created_at DESC LIMIT 300`,
    [filter.status ?? null],
  );
}

export async function updateIssue(db: TenantDb, actor: Actor, id: string, patch: Partial<IssueInput> & { status?: 'open' | 'in_progress' | 'resolved'; resolution?: string }): Promise<any> {
  if (patch.status === 'resolved' && !patch.resolution?.trim()) throw badRequest('Say how the issue was resolved');
  const row = await db.update('ops_issues', id, {
    title: patch.title?.trim(),
    description: patch.description,
    category: patch.category?.trim(),
    severity: patch.severity,
    related_sku: patch.relatedSku,
    status: patch.status,
    resolution: patch.resolution,
    resolved_at: patch.status === 'resolved' ? new Date() : patch.status ? null : undefined,
  });
  if (!row) throw notFound('Issue');
  await audit(db, actor, { action: patch.status === 'resolved' ? 'operations.issue.resolved' : 'operations.issue.updated', entityType: 'ops_issue', entityId: id, summary: `Issue "${row.title}" ${patch.status ? `→ ${patch.status}` : 'updated'}` });
  return row;
}

// ------------------------------------------------------------------ shipments

export interface ShipmentInput {
  direction?: 'inbound' | 'outbound';
  reference: string;
  partyName?: string | null;
  carrier?: string | null;
  trackingRef?: string | null;
  status?: 'pending' | 'in_transit' | 'delivered' | 'delayed' | 'returned' | 'cancelled';
  expectedDate?: string | null;
  shippedDate?: string | null;
  deliveredDate?: string | null;
  purchaseOrderId?: string | null;
  notes?: string;
}

const shipmentValues = (i: Partial<ShipmentInput>) => ({
  direction: i.direction,
  reference: i.reference?.trim(),
  party_name: i.partyName,
  carrier: i.carrier,
  tracking_ref: i.trackingRef,
  status: i.status,
  expected_date: i.expectedDate,
  shipped_date: i.shippedDate,
  delivered_date: i.deliveredDate,
  purchase_order_id: i.purchaseOrderId,
  notes: i.notes,
});

export async function listShipments(db: TenantDb, today: string, filter: { status?: string } = {}): Promise<any[]> {
  return db.query(
    `SELECT s.id, s.direction, s.reference, s.party_name, s.carrier, s.tracking_ref, s.status, s.expected_date, s.shipped_date, s.delivered_date, s.notes,
            p.po_number, s.created_at, s.updated_at, (s.status IN ('pending', 'in_transit', 'delayed') AND s.expected_date < $2::date) AS overdue
     FROM ops_shipments s LEFT JOIN ops_purchase_orders p ON p.id = s.purchase_order_id
     WHERE ($1::text IS NULL OR s.status = $1 OR ($1 = 'open' AND s.status IN ('pending', 'in_transit', 'delayed')))
     ORDER BY (s.status IN ('delivered', 'returned', 'cancelled')), s.expected_date NULLS LAST, s.created_at DESC LIMIT 300`,
    [filter.status ?? null, today],
  );
}

export async function createShipment(db: TenantDb, actor: UserActor, input: ShipmentInput): Promise<any> {
  if (input.purchaseOrderId && !(await db.maybeOne('SELECT 1 FROM ops_purchase_orders WHERE id = $1', [input.purchaseOrderId]))) throw notFound('Purchase order');
  const row = await db.insert('ops_shipments', { ...shipmentValues(input), created_by: actor.userId });
  await audit(db, actor, { action: 'operations.shipment.created', entityType: 'ops_shipment', entityId: row.id, summary: `Shipment ${row.reference} (${row.direction}) recorded as ${row.status}` });
  return row;
}

export async function updateShipment(db: TenantDb, actor: Actor, today: string, id: string, patch: Partial<ShipmentInput>): Promise<any> {
  const values = shipmentValues(patch);
  if (patch.status === 'delivered' && patch.deliveredDate === undefined) values.delivered_date = today;
  if (patch.status === 'in_transit' && patch.shippedDate === undefined) {
    const cur = await db.maybeOne<any>('SELECT shipped_date FROM ops_shipments WHERE id = $1', [id]);
    if (cur && !cur.shipped_date) values.shipped_date = today;
  }
  const row = await db.update('ops_shipments', id, values);
  if (!row) throw notFound('Shipment');
  await audit(db, actor, { action: 'operations.shipment.updated', entityType: 'ops_shipment', entityId: id, summary: `Shipment ${row.reference} ${patch.status ? `→ ${patch.status}` : 'updated'}` });
  return row;
}
