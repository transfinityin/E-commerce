import { DEPARTMENTS, formatMoney } from '@transfinity/shared/client';

export function deptShort(id: string | null | undefined): string {
  if (!id) return '—';
  return DEPARTMENTS.find((d) => d.id === id)?.short ?? humanize(id);
}
export function deptName(id: string | null | undefined): string {
  if (!id) return '—';
  return DEPARTMENTS.find((d) => d.id === id)?.name ?? humanize(id);
}

/** snake_case / dotted.identifiers → "Readable words". */
export function humanize(s: string): string {
  const t = String(s)
    .replace(/[._-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : '';
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;

export function isDateLike(v: unknown): v is string {
  return typeof v === 'string' && (ISO_DATE.test(v) || ISO_DATETIME.test(v));
}

export function fmtDate(v: unknown, locale = 'en-IN'): string {
  if (v === null || v === undefined || v === '') return '—';
  const s = String(v);
  // Plain dates are calendar days: never shift them through a timezone.
  const d = ISO_DATE.test(s) ? new Date(`${s}T00:00:00`) : new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }).format(d);
}

export function fmtDateTime(v: unknown, locale = 'en-IN'): string {
  if (v === null || v === undefined || v === '') return '—';
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) return String(v);
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(d);
}

export function fmtTime(v: unknown, locale = 'en-IN'): string {
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(d);
}

export function timeAgo(v: unknown): string {
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) return '';
  const s = Math.round((Date.now() - d.getTime()) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 14) return `${Math.round(s / 86400)} d ago`;
  return fmtDate(v);
}

export function fmtNumber(v: unknown, maxFractionDigits = 2): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return String(v);
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: maxFractionDigits }).format(n);
}

export function fmtMoney(v: unknown, currency = 'INR'): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return String(v);
  return formatMoney(n, currency || 'INR');
}

export function fmtPercent(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return String(v);
  return `${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 1 }).format(n)}%`;
}

export function fmtBytes(n: number): string {
  if (!Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Compact axis labels: 1,20,000 → 1.2L is region specific, so keep to K / M which every reader understands. */
export function fmtCompact(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e7) return `${trim(n / 1e7)}Cr`;
  if (a >= 1e5) return `${trim(n / 1e5)}L`;
  if (a >= 1e3) return `${trim(n / 1e3)}K`;
  return trim(n);
}
function trim(n: number): string {
  return String(Math.round(n * 10) / 10);
}

/** Readable rendering of an arbitrary value from the API (used by generic tables and drawers). */
export function fmtAny(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'number') return fmtNumber(v);
  if (typeof v === 'string') {
    if (ISO_DATE.test(v)) return fmtDate(v);
    if (ISO_DATETIME.test(v) && !Number.isNaN(Date.parse(v))) return fmtDateTime(v);
    return v;
  }
  if (Array.isArray(v)) return v.length === 0 ? '—' : v.map((x) => (typeof x === 'object' && x !== null ? JSON.stringify(x) : String(x))).join(', ');
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? (parts[parts.length - 1][0] ?? '') : '')).toUpperCase() || '?';
}

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}
