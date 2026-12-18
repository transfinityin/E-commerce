import { badRequest, conflict, notFound } from '@transfinity/shared';
import { enqueueJob, type TenantDb } from '@transfinity/database';
import { detectChanges, fetchPage, type PageLink, type SnapshotData } from './web';

/**
 * Competitor tracking: watched public pages are snapshotted (hash, title, headings, prices,
 * links, excerpt) and consecutive snapshots are compared. "What did competitors publish or
 * change" is answered only from those detected differences, each with URL and timestamps.
 */
export const MAX_WATCH_PAGES = 15;

function normaliseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw badRequest(`"${raw}" is not a valid URL. Use a full address such as https://example.com/menu`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw badRequest('Only http and https pages can be watched');
  if (u.username || u.password) throw badRequest('URLs containing credentials are not allowed');
  u.hash = '';
  return u.toString();
}

export interface CompetitorInput {
  name: string;
  website?: string | null;
  notes?: string;
  watchUrls?: string[];
}

const COMPETITOR_SELECT = `
  SELECT c.*, (SELECT count(*)::int FROM res_watch_pages w WHERE w.competitor_id = c.id) AS watched_pages,
         (SELECT count(*)::int FROM res_changes ch WHERE ch.competitor_id = c.id AND ch.detected_at > now() - interval '7 days') AS changes_7d,
         (SELECT max(ch.detected_at) FROM res_changes ch WHERE ch.competitor_id = c.id) AS last_change_at
  FROM res_competitors c`;

export const listCompetitors = (db: TenantDb): Promise<any[]> => db.query(`${COMPETITOR_SELECT} ORDER BY c.name LIMIT 200`);

export async function getCompetitorRow(db: TenantDb, id: string): Promise<any> {
  const row = await db.maybeOne(`${COMPETITOR_SELECT} WHERE c.id = $1`, [id]);
  if (!row) throw notFound('Competitor');
  return row;
}

/** Everything recorded about one competitor: watched pages with their latest snapshot, recent changes, findings. */
export async function getCompetitorProfile(db: TenantDb, id: string) {
  const competitor = await getCompetitorRow(db, id);
  const pages = await db.query<any>(
    `SELECT w.id, w.url, w.label, w.last_checked_at, w.last_changed_at, w.last_status, w.last_error,
            s.title, s.headings, s.prices, s.excerpt, s.fetched_at AS snapshot_at, s.injection_flagged, s.final_url
     FROM res_watch_pages w
     LEFT JOIN LATERAL (SELECT * FROM res_snapshots s WHERE s.watch_page_id = w.id AND s.status = 'fetched' ORDER BY s.fetched_at DESC LIMIT 1) s ON true
     WHERE w.competitor_id = $1 ORDER BY w.created_at`,
    [id],
  );
  const changes = await listChanges(db, { competitorId: id, days: 90, limit: 30 });
  const findings = await db.query<any>(
    `SELECT f.id, f.statement, f.finding_type, f.confidence, f.category, f.created_at,
            (SELECT count(*)::int FROM res_finding_sources fs WHERE fs.finding_id = f.id) AS source_count
     FROM res_findings f WHERE f.competitor_id = $1 ORDER BY f.created_at DESC LIMIT 50`,
    [id],
  );
  return { ...competitor, pages, changes, findings };
}

export async function findCompetitorInText(db: TenantDb, text: string): Promise<any | null> {
  return db.maybeOne('SELECT id, name FROM res_competitors WHERE position(lower(name) in lower($1)) > 0 ORDER BY length(name) DESC LIMIT 1', [text]);
}

export async function addWatchPage(db: TenantDb, competitorId: string, input: { url: string; label?: string }): Promise<any> {
  await getCompetitorRow(db, competitorId);
  const url = normaliseUrl(input.url);
  const existing = await db.one<{ n: number; dup: boolean }>('SELECT count(*)::int AS n, COALESCE(bool_or(url = $2), false) AS dup FROM res_watch_pages WHERE competitor_id = $1', [competitorId, url]);
  if (existing.dup) throw conflict('This page is already watched for this competitor');
  if (existing.n >= MAX_WATCH_PAGES) throw badRequest(`At most ${MAX_WATCH_PAGES} pages can be watched per competitor`);
  return db.insert('res_watch_pages', { competitor_id: competitorId, url, label: input.label ?? '' });
}

export async function createCompetitor(db: TenantDb, userId: string | null, input: CompetitorInput): Promise<any> {
  const name = input.name.trim();
  if (await db.maybeOne('SELECT 1 FROM res_competitors WHERE lower(name) = lower($1)', [name])) throw conflict(`A competitor named "${name}" is already tracked`);
  const website = input.website ? normaliseUrl(input.website) : null;
  const row = await db.insert('res_competitors', { name, website, notes: input.notes ?? '', created_by: userId });
  const urls = [...new Set([...(input.watchUrls ?? []).map(normaliseUrl), ...(website && !(input.watchUrls ?? []).length ? [website] : [])])];
  for (const url of urls) await addWatchPage(db, row.id, { url });
  // Capture the baseline in the background; "Refresh now" does the same on demand.
  if (urls.length) await enqueueJob(db, 'research.refresh_competitors', { competitorId: row.id }, { dedupeKey: `research.refresh_competitors:${db.companyId}:${row.id}`, maxAttempts: 2 });
  return getCompetitorRow(db, row.id);
}
export async function updateCompetitor(db: TenantDb, id: string, input: Partial<CompetitorInput>): Promise<any> {
  await getCompetitorRow(db, id);
  await db.update('res_competitors', id, { name: input.name?.trim(), website: input.website === undefined ? undefined : input.website ? normaliseUrl(input.website) : null, notes: input.notes });
  return getCompetitorRow(db, id);
}
export async function deleteCompetitor(db: TenantDb, id: string): Promise<any> {
  const row = await getCompetitorRow(db, id);
  await db.exec('DELETE FROM res_competitors WHERE id = $1', [id]);
  return row;
}
export const listWatchPages = (db: TenantDb) =>
  db.query('SELECT w.*, c.name AS competitor_name FROM res_watch_pages w JOIN res_competitors c ON c.id = w.competitor_id ORDER BY c.name, w.created_at LIMIT 1000');
export async function deleteWatchPage(db: TenantDb, id: string): Promise<any> {
  const row = await db.maybeOne('DELETE FROM res_watch_pages WHERE id = $1 RETURNING *', [id]);
  if (!row) throw notFound('Watched page');
  return row;
}

// ------------------------------------------------------------ snapshots & changes ------------------------------------------------------------

export interface PageRefreshResult {
  watchPageId: string;
  url: string;
  status: 'fetched' | 'blocked' | 'failed';
  reason: string | null;
  baseline: boolean;
  changes: number;
}

/** Fetch one watched page, store the snapshot and record differences from the previous successful snapshot. */
async function snapshotPage(db: TenantDb, page: { id: string; competitor_id: string; url: string }): Promise<PageRefreshResult> {
  const out = await fetchPage(page.url);
  if (out.status !== 'fetched') {
    await db.insert('res_snapshots', { competitor_id: page.competitor_id, watch_page_id: page.id, url: page.url, status: out.status, http_status: out.httpStatus, blocked_reason: out.reason });
    await db.exec('UPDATE res_watch_pages SET last_checked_at = now(), last_status = $2, last_error = $3 WHERE id = $1', [page.id, out.status, out.reason]);
    return { watchPageId: page.id, url: page.url, status: out.status, reason: out.reason, baseline: false, changes: 0 };
  }
  const prev = await db.maybeOne<any>("SELECT id, title, headings, prices, links, content_hash, fetched_at FROM res_snapshots WHERE watch_page_id = $1 AND status = 'fetched' ORDER BY fetched_at DESC LIMIT 1", [page.id]);
  const cur: SnapshotData = { title: out.page.title, headings: out.page.headings.slice(0, 60), prices: out.page.prices, links: out.links, contentHash: out.page.contentHash };
  const changes = prev ? detectChanges({ title: prev.title, headings: prev.headings, prices: prev.prices, links: prev.links as PageLink[], contentHash: prev.content_hash }, cur) : [];
  const flagged = out.injection.length > 0;
  const snap = await db.insert('res_snapshots', {
    competitor_id: page.competitor_id,
    watch_page_id: page.id,
    url: page.url,
    final_url: out.page.finalUrl,
    status: 'fetched',
    http_status: out.page.status,
    content_hash: cur.contentHash,
    title: cur.title.slice(0, 500),
    headings: JSON.stringify(cur.headings),
    prices: JSON.stringify(cur.prices),
    links: JSON.stringify(cur.links),
    excerpt: out.page.text.slice(0, 700),
    injection_flagged: flagged,
    changed: changes.length > 0,
    fetched_at: out.page.fetchedAt,
  });
  for (const ch of changes) {
    await db.insert('res_changes', {
      competitor_id: page.competitor_id,
      watch_page_id: page.id,
      snapshot_id: snap.id,
      previous_snapshot_id: prev.id,
      url: page.url,
      change_type: ch.type,
      detail: ch.detail.slice(0, 2000),
      old_value: ch.oldValue?.slice(0, 2000) ?? null,
      new_value: ch.newValue?.slice(0, 2000) ?? null,
      injection_flagged: flagged,
      previous_fetched_at: prev.fetched_at,
      detected_at: out.page.fetchedAt,
    });
  }
  await db.exec('UPDATE res_watch_pages SET last_checked_at = $2, last_status = $3, last_error = NULL, last_hash = $4, last_changed_at = CASE WHEN $5 THEN $2::timestamptz ELSE last_changed_at END WHERE id = $1', [
    page.id,
    out.page.fetchedAt,
    'fetched',
    cur.contentHash,
    changes.length > 0,
  ]);
  return { watchPageId: page.id, url: page.url, status: 'fetched', reason: null, baseline: !prev, changes: changes.length };
}

export interface RefreshResult {
  competitors: number;
  pages: number;
  fetched: number;
  blocked: number;
  failed: number;
  baselines: number;
  changes: number;
  results: PageRefreshResult[];
}

/** Refresh the watched pages of one competitor, or of all of them. Never throws for an unreachable page. */
export async function refreshCompetitors(db: TenantDb, competitorId?: string | null): Promise<RefreshResult> {
  if (competitorId) await getCompetitorRow(db, competitorId);
  const pages = await db.query<{ id: string; competitor_id: string; url: string }>('SELECT id, competitor_id, url FROM res_watch_pages WHERE ($1::uuid IS NULL OR competitor_id = $1) ORDER BY competitor_id, created_at', [competitorId ?? null]);
  const results: PageRefreshResult[] = [];
  for (const p of pages) results.push(await snapshotPage(db, p));
  const ids = [...new Set(pages.map((p) => p.competitor_id))];
  if (ids.length) await db.exec('UPDATE res_competitors SET last_refreshed_at = now() WHERE id = ANY($1::uuid[])', [ids]);
  const count = (s: string) => results.filter((r) => r.status === s).length;
  return { competitors: ids.length, pages: pages.length, fetched: count('fetched'), blocked: count('blocked'), failed: count('failed'), baselines: results.filter((r) => r.baseline).length, changes: results.reduce((n, r) => n + r.changes, 0), results };
}

export async function listChanges(db: TenantDb, f: { competitorId?: string | null; days?: number; type?: string; limit?: number } = {}): Promise<any[]> {
  return db.query(
    `SELECT ch.id, ch.competitor_id, c.name AS competitor_name, ch.url, ch.change_type, ch.detail, ch.old_value, ch.new_value, ch.injection_flagged,
            ch.previous_fetched_at, ch.detected_at
     FROM res_changes ch JOIN res_competitors c ON c.id = ch.competitor_id
     WHERE ($1::uuid IS NULL OR ch.competitor_id = $1) AND ch.detected_at > now() - make_interval(days => $2::int) AND ($3::text IS NULL OR ch.change_type = $3)
     ORDER BY ch.detected_at DESC, ch.change_type LIMIT $4`,
    [f.competitorId ?? null, f.days ?? 7, f.type ?? null, Math.min(f.limit ?? 100, 500)],
  );
}

/** Tracking status used to answer honestly when nothing is tracked or nothing was refreshed yet. */
export async function trackingStatus(db: TenantDb) {
  return db.one<{ competitors: number; watched_pages: number; pages_checked: number; last_refreshed_at: Date | null }>(
    `SELECT (SELECT count(*)::int FROM res_competitors) AS competitors,
            (SELECT count(*)::int FROM res_watch_pages) AS watched_pages,
            (SELECT count(*)::int FROM res_watch_pages WHERE last_status = 'fetched') AS pages_checked,
            (SELECT max(last_checked_at) FROM res_watch_pages) AS last_refreshed_at`,
  );
}

/** Same-site links seen on the competitor's latest snapshots that are not watched yet (discovery without a search engine). */
export async function discoverPages(db: TenantDb, competitorId: string): Promise<PageLink[]> {
  await getCompetitorRow(db, competitorId);
  return db.query<PageLink>(
    `SELECT DISTINCT l->>'url' AS url, l->>'text' AS text
     FROM res_watch_pages w
     JOIN LATERAL (SELECT links FROM res_snapshots s WHERE s.watch_page_id = w.id AND s.status = 'fetched' ORDER BY s.fetched_at DESC LIMIT 1) s ON true
     CROSS JOIN LATERAL jsonb_array_elements(s.links) l
     WHERE w.competitor_id = $1 AND NOT EXISTS (SELECT 1 FROM res_watch_pages x WHERE x.competitor_id = $1 AND x.url = l->>'url')
     ORDER BY 1 LIMIT 100`,
    [competitorId],
  );
}
