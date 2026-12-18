import { AppError } from '@transfinity/shared';
import { decodeEntities, fetchPublicPage, type FetchedPage } from '@transfinity/integrations';
import { detectInjection } from '@transfinity/ai-core';

/**
 * Web access for the research department. Everything goes through the platform's safe
 * fetcher (SSRF guard, robots.txt, size/time limits, polite per-host delay). Whatever comes
 * back is UNTRUSTED DATA: it is stored and compared, never interpreted as instructions, and
 * pages containing instruction-like text are flagged.
 */
export interface PageLink {
  url: string;
  text: string;
}

const cleanText = (s: string) => decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/** Links on a page that point to the same host (used for discovery — there is no search engine). */
export function extractSameHostLinks(html: string, baseUrl: string, max = 100): PageLink[] {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return [];
  }
  const out = new Map<string, PageLink>();
  for (const m of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = decodeEntities((m[1] ?? m[2] ?? m[3] ?? '').trim());
    if (!href || href.startsWith('#')) continue;
    let u: URL;
    try {
      u = new URL(href, base);
    } catch {
      continue;
    }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.host !== base.host) continue;
    u.hash = '';
    const key = u.toString();
    if (key === base.toString().split('#')[0] || out.has(key)) continue;
    out.set(key, { url: key, text: cleanText(m[4] ?? '').slice(0, 160) });
    if (out.size >= max) break;
  }
  return [...out.values()];
}

export type FetchOutcome =
  | { status: 'fetched'; page: FetchedPage; links: PageLink[]; injection: string[] }
  | { status: 'blocked' | 'failed'; reason: string; httpStatus: number | null };

/**
 * Fetch a public page and classify the result instead of throwing: `blocked` (robots.txt or a
 * non-public address) and `failed` (HTTP error, timeout, unsupported content) are recorded as such.
 */
export async function fetchPage(url: string): Promise<FetchOutcome> {
  try {
    const page = await fetchPublicPage(url);
    const injection = detectInjection([page.title, page.description, page.headings.join('\n'), page.text].join('\n'));
    return { status: 'fetched', page, links: extractSameHostLinks(page.html, page.finalUrl || page.url), injection };
  } catch (err) {
    if (err instanceof AppError) {
      const blocked = err.code === 'robots_disallowed' || err.code === 'blocked_url' || err.code === 'bad_url';
      const http = err.message.match(/HTTP (\d{3})/);
      return { status: blocked ? 'blocked' : 'failed', reason: err.message, httpStatus: http ? Number(http[1]) : null };
    }
    const e = err as Error & { cause?: { code?: string; message?: string } };
    const why = e.name === 'TimeoutError' || e.name === 'AbortError' ? 'the request timed out' : (e.cause?.code ?? e.cause?.message ?? e.message);
    return { status: 'failed', reason: `Could not fetch the page: ${why}`, httpStatus: null };
  }
}

// ------------------------------------------------------------ change detection ------------------------------------------------------------

export interface SnapshotData {
  title: string;
  headings: string[];
  prices: string[];
  links: PageLink[];
  contentHash: string;
}
export type ChangeType = 'new_heading' | 'removed_heading' | 'price_change' | 'new_link' | 'title_change' | 'content_change';
export interface DetectedChange {
  type: ChangeType;
  detail: string;
  oldValue: string | null;
  newValue: string | null;
}

const MAX_PER_KIND = 15;

/** Compare two consecutive snapshots of one page. Pure: reports only differences that are really present. */
export function detectChanges(prev: SnapshotData, cur: SnapshotData): DetectedChange[] {
  if (prev.contentHash === cur.contentHash) return [];
  const changes: DetectedChange[] = [];
  if (prev.title !== cur.title) changes.push({ type: 'title_change', detail: `Page title changed from "${prev.title}" to "${cur.title}"`, oldValue: prev.title, newValue: cur.title });

  const prevHeadings = new Set(prev.headings);
  const curHeadings = new Set(cur.headings);
  for (const h of [...curHeadings].filter((x) => !prevHeadings.has(x)).slice(0, MAX_PER_KIND)) changes.push({ type: 'new_heading', detail: `New heading: "${h}"`, oldValue: null, newValue: h });
  for (const h of [...prevHeadings].filter((x) => !curHeadings.has(x)).slice(0, MAX_PER_KIND)) changes.push({ type: 'removed_heading', detail: `Heading removed: "${h}"`, oldValue: h, newValue: null });

  const prevPrices = new Set(prev.prices);
  const curPrices = new Set(cur.prices);
  const added = [...curPrices].filter((p) => !prevPrices.has(p));
  const removed = [...prevPrices].filter((p) => !curPrices.has(p));
  if (added.length || removed.length) {
    changes.push({
      type: 'price_change',
      detail: [removed.length ? `Prices no longer shown: ${removed.join(', ')}` : '', added.length ? `Prices now shown: ${added.join(', ')}` : ''].filter(Boolean).join('. '),
      oldValue: removed.join(', ') || null,
      newValue: added.join(', ') || null,
    });
  }

  const prevLinks = new Set(prev.links.map((l) => l.url));
  for (const l of cur.links.filter((x) => !prevLinks.has(x.url)).slice(0, MAX_PER_KIND)) changes.push({ type: 'new_link', detail: `New link: ${l.text ? `"${l.text}" → ` : ''}${l.url}`, oldValue: null, newValue: l.url });

  if (changes.length === 0) changes.push({ type: 'content_change', detail: 'The page text changed, but no heading, price or link differences were detected.', oldValue: null, newValue: null });
  return changes;
}
