import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { AppError, sha256Hex } from '@transfinity/shared';

/**
 * Safe fetcher for PUBLIC web pages used by the research and SEO departments.
 *  - http/https only, no credentials in URLs
 *  - blocks private / loopback / link-local addresses (SSRF) unless RESEARCH_ALLOW_PRIVATE_HOSTS=true (tests)
 *  - honours robots.txt for our user agent
 *  - size and time limits, and a per-host politeness delay
 */
export const RESEARCH_USER_AGENT = 'TransfinityBusinessAI-Research/0.1 (+public pages only; respects robots.txt)';
const MAX_BYTES = 1_500_000;
const lastHit = new Map<string, number>();
const robotsCache = new Map<string, { at: number; rules: string[] }>();

function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const lower = ip.toLowerCase();
  return lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80') || lower.startsWith('::ffff:');
}

export async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError('bad_url', 'That is not a valid URL', 400);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new AppError('bad_url', 'Only http and https URLs can be researched', 400);
  if (url.username || url.password) throw new AppError('bad_url', 'URLs containing credentials are not allowed', 400);
  if (process.env.RESEARCH_ALLOW_PRIVATE_HOSTS === 'true') return url;
  const addrs = net.isIP(url.hostname) ? [{ address: url.hostname }] : await lookup(url.hostname, { all: true }).catch(() => []);
  if (addrs.length === 0) throw new AppError('bad_url', `Could not resolve ${url.hostname}`, 400);
  if (addrs.some((a) => isPrivateAddress(a.address))) throw new AppError('blocked_url', 'Private or internal network addresses cannot be researched', 400);
  return url;
}

async function robotsAllows(url: URL): Promise<boolean> {
  const origin = url.origin;
  let entry = robotsCache.get(origin);
  if (!entry || Date.now() - entry.at > 3600_000) {
    const rules: string[] = [];
    try {
      const res = await fetch(`${origin}/robots.txt`, { headers: { 'User-Agent': RESEARCH_USER_AGENT }, signal: AbortSignal.timeout(8000), redirect: 'follow' });
      if (res.ok) {
        const text = (await res.text()).slice(0, 200_000);
        let applies = false;
        for (const line of text.split(/\r?\n/)) {
          const [k, ...rest] = line.split(':');
          const key = k.trim().toLowerCase();
          const value = rest.join(':').split('#')[0].trim();
          if (key === 'user-agent') applies = value === '*' || RESEARCH_USER_AGENT.toLowerCase().includes(value.toLowerCase());
          else if (applies && key === 'disallow' && value) rules.push(value);
        }
      }
    } catch {
      /* no robots.txt reachable → treat as allowed */
    }
    entry = { at: Date.now(), rules };
    robotsCache.set(origin, entry);
  }
  return !entry.rules.some((rule) => url.pathname.startsWith(rule));
}

export interface FetchedPage {
  url: string;
  finalUrl: string;
  status: number;
  fetchedAt: string;
  contentHash: string;
  html: string;
  title: string;
  description: string;
  headings: string[];
  text: string;
  /** Price-like strings found on the page (e.g. "₹499", "Rs. 1,299"). Public pricing only. */
  prices: string[];
  links: number;
  images: number;
  imagesMissingAlt: number;
}

export async function fetchPublicPage(rawUrl: string): Promise<FetchedPage> {
  const url = await assertPublicUrl(rawUrl);
  if (!(await robotsAllows(url))) throw new AppError('robots_disallowed', `robots.txt of ${url.hostname} does not allow fetching this page`, 403);
  const wait = (lastHit.get(url.host) ?? 0) + Number(process.env.RESEARCH_MIN_DELAY_MS ?? 1500) - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastHit.set(url.host, Date.now());

  const res = await fetch(url, {
    headers: { 'User-Agent': RESEARCH_USER_AGENT, Accept: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.5' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15_000),
  });
  if (res.url && res.url !== url.toString()) await assertPublicUrl(res.url);
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok) throw new AppError('fetch_failed', `${url.hostname} answered HTTP ${res.status}`, 502);
  if (!/text\/|xml|json/.test(type)) throw new AppError('unsupported_content', `Unsupported content type: ${type || 'unknown'}`, 415);
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_BYTES) {
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
  }
  const html = Buffer.concat(chunks).toString('utf8');
  return { url: url.toString(), finalUrl: res.url || url.toString(), status: res.status, fetchedAt: new Date().toISOString(), contentHash: sha256Hex(html), html, ...extractPage(html) };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ndash: '–', mdash: '—' };
export function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}
const clean = (s: string) => decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/** Dependency-free extraction of the parts of a page the research/SEO engines use. */
export function extractPage(html: string): Pick<FetchedPage, 'title' | 'description' | 'headings' | 'text' | 'prices' | 'links' | 'images' | 'imagesMissingAlt'> {
  const title = clean(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
  const description = decodeEntities(
    html.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i)?.[1] ?? html.match(/<meta[^>]+content=["']([^"']*)["'][^>]*name=["']description["']/i)?.[1] ?? '',
  ).trim();
  const headings = [...html.matchAll(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi)].map((m) => clean(m[1])).filter(Boolean).slice(0, 60);
  const body = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const text = clean(body).slice(0, 60_000);
  const prices = [...new Set([...text.matchAll(/(?:₹|Rs\.?|INR|\$|€|£)\s?\d[\d,]*(?:\.\d{1,2})?/gi)].map((m) => m[0].replace(/\s+/g, ' ')))].slice(0, 40);
  const imgs = [...html.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
  return {
    title,
    description,
    headings,
    text,
    prices,
    links: (html.match(/<a\b[^>]*href=/gi) ?? []).length,
    images: imgs.length,
    imagesMissingAlt: imgs.filter((t) => !/\balt=["'][^"']+["']/i.test(t)).length,
  };
}
