'use client';

import type { ReactNode } from 'react';
import { fmtAny, humanize, isDateLike } from '@/lib/format';
import { StatusBadge } from './ui';

const STATUS_KEYS = /^(status|state|stage|severity|priority|risk_?level|result|outcome)$/i;
const SECRETISH = /(password|secret|token|api_?key|hash)$/i;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function Scalar({ k, v }: { k?: string; v: unknown }) {
  if (v === null || v === undefined || v === '') return <span className="text-ink-3">—</span>;
  if (typeof v === 'boolean') return <span>{v ? 'Yes' : 'No'}</span>;
  if (k && STATUS_KEYS.test(k) && typeof v === 'string' && v.length < 32) return <StatusBadge value={v} />;
  if (typeof v === 'string' && /^https?:\/\//i.test(v)) {
    return (
      <a href={v} target="_blank" rel="noopener noreferrer nofollow" className="break-all font-medium text-accent-ink underline underline-offset-2">
        {v}
      </a>
    );
  }
  if (typeof v === 'number') return <span className="num">{fmtAny(v)}</span>;
  if (isDateLike(v)) return <span className="num">{fmtAny(v)}</span>;
  return <span className="whitespace-pre-wrap break-words">{String(v)}</span>;
}

/**
 * Render any JSON value readably: scalars inline, arrays of scalars as chips, arrays of
 * objects as a small table, objects as nested key/value rows. Nothing is dropped silently.
 */
export function ValueView({ value, name, depth = 0 }: { value: unknown; name?: string; depth?: number }): ReactNode {
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-ink-3">None</span>;
    if (value.every((x) => !isPlainObject(x) && !Array.isArray(x))) {
      return (
        <ul className="flex flex-wrap gap-1.5">
          {value.map((x, i) => (
            <li key={i} className="rounded-md border border-line bg-surface-2 px-2 py-0.5 text-sm">
              <Scalar v={x} />
            </li>
          ))}
        </ul>
      );
    }
    if (value.every(isPlainObject) && depth < 2) {
      const cols = Array.from(new Set(value.flatMap((r) => Object.keys(r as object)))).slice(0, 8);
      return (
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full min-w-max text-left text-sm">
            <thead className="bg-surface-2 text-xs text-ink-3">
              <tr>
                {cols.map((c) => (
                  <th key={c} scope="col" className="px-3 py-2 font-semibold">
                    {humanize(c)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {(value as Record<string, unknown>[]).slice(0, 100).map((row, i) => (
                <tr key={i}>
                  {cols.map((c) => (
                    <td key={c} className="max-w-64 px-3 py-2 align-top">
                      {isPlainObject(row[c]) || Array.isArray(row[c]) ? <ValueView value={row[c]} name={c} depth={depth + 2} /> : <Scalar k={c} v={row[c]} />}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {value.length > 100 ? <p className="border-t border-line px-3 py-1.5 text-xs text-ink-3">Showing the first 100 of {value.length} rows.</p> : null}
        </div>
      );
    }
    return (
      <ol className="space-y-2">
        {value.map((x, i) => (
          <li key={i} className="rounded-lg border border-line p-2">
            <ValueView value={x} depth={depth + 1} />
          </li>
        ))}
      </ol>
    );
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value).filter(([k]) => !SECRETISH.test(k) || k === 'payloadHash');
    if (entries.length === 0) return <span className="text-ink-3">—</span>;
    if (depth >= 3) return <code className="break-all font-mono text-xs text-ink-2">{JSON.stringify(value)}</code>;
    return (
      <dl className={depth === 0 ? 'divide-y divide-line text-sm' : 'space-y-1.5 border-l-2 border-line pl-3 text-sm'}>
        {entries.map(([k, v]) => (
          <div key={k} className={depth === 0 ? 'grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-[11rem_1fr] sm:gap-4' : 'grid grid-cols-1 gap-0.5 sm:grid-cols-[9rem_1fr] sm:gap-3'}>
            <dt className="font-medium text-ink-3">{humanize(k)}</dt>
            <dd className="min-w-0 text-ink">{isPlainObject(v) || Array.isArray(v) ? <ValueView value={v} name={k} depth={depth + 1} /> : <Scalar k={k} v={v} />}</dd>
          </div>
        ))}
      </dl>
    );
  }
  return <Scalar k={name} v={value} />;
}
