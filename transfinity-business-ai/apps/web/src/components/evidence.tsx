'use client';

import { useId, useState } from 'react';
import { BadgeCheck, Calculator, Database, FileText, Gauge, Globe, Library, MessageSquareQuote, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { EvidenceRef } from '@transfinity/shared/client';
import { cx, fmtDateTime, humanize } from '@/lib/format';

const KIND_ICON: Record<string, LucideIcon> = {
  record: Database,
  metric: Gauge,
  document: FileText,
  web: Globe,
  memory: Library,
  calculation: Calculator,
  user_statement: MessageSquareQuote,
};

/**
 * Evidence behind a statement. Verified sources carry a check; estimates are labelled as
 * estimates. Selecting a chip shows the reference, excerpt and when it was fetched.
 */
export function EvidenceChips({ evidence, label = 'Evidence', dense }: { evidence: EvidenceRef[] | null | undefined; label?: string; dense?: boolean }) {
  const [open, setOpen] = useState<number | null>(null);
  const panelId = useId();
  const list = Array.isArray(evidence) ? evidence.filter((e) => e && typeof e === 'object') : [];
  if (list.length === 0) return null;
  const current = open !== null ? list[open] : null;
  return (
    <div data-testid="evidence">
      <p className={cx('eyebrow', dense ? 'mb-1.5' : 'mb-2')}>
        {label} <span className="num">({list.length})</span>
      </p>
      <ul className="flex flex-wrap gap-1.5">
        {list.map((e, i) => {
          const Icon = KIND_ICON[e.kind] ?? Database;
          const active = open === i;
          return (
            <li key={i}>
              <button
                type="button"
                aria-expanded={active}
                aria-controls={panelId}
                onClick={() => setOpen(active ? null : i)}
                className={cx(
                  'inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold transition-colors',
                  active ? 'border-ink bg-ink text-bg' : 'border-line-strong bg-surface text-ink-2 hover:border-ink-3 hover:text-ink',
                )}
              >
                <Icon aria-hidden className="size-3.5 shrink-0" />
                <span className="truncate">{e.label || humanize(e.kind)}</span>
                {e.verified ? (
                  <BadgeCheck aria-label="verified" className={cx('size-3.5 shrink-0', active ? 'text-accent' : 'text-ok')} />
                ) : (
                  <span className={cx('rounded px-1 text-[10px] uppercase tracking-wide', active ? 'bg-bg/20' : 'bg-warn-soft text-warn')}>estimate</span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      <div id={panelId}>
        {current ? (
          <div className="anim-fade mt-2 rounded-xl border border-line bg-surface-2 p-3 text-sm">
            <p className="font-semibold text-ink">{current.label}</p>
            <dl className="mt-1.5 grid gap-x-4 gap-y-1 text-xs text-ink-2 sm:grid-cols-[7rem_1fr]">
              <dt className="text-ink-3">Type</dt>
              <dd>{humanize(current.kind)}</dd>
              <dt className="text-ink-3">Status</dt>
              <dd className={current.verified ? 'text-ok' : 'text-warn'}>
                {current.verified ? (
                  'Verified — computed from recorded data or a fetched source'
                ) : (
                  <span className="inline-flex items-center gap-1">
                    <TriangleAlert aria-hidden className="size-3.5" /> Not verified — an estimate or prediction
                  </span>
                )}
              </dd>
              {current.confidence ? (
                <>
                  <dt className="text-ink-3">Confidence</dt>
                  <dd>{humanize(current.confidence)}</dd>
                </>
              ) : null}
              {current.ref ? (
                <>
                  <dt className="text-ink-3">Reference</dt>
                  <dd className="break-all font-mono">{current.ref}</dd>
                </>
              ) : null}
              {current.url ? (
                <>
                  <dt className="text-ink-3">Source</dt>
                  <dd>
                    <a href={current.url} target="_blank" rel="noopener noreferrer nofollow" className="break-all font-medium text-accent-ink underline underline-offset-2">
                      {current.url}
                    </a>
                  </dd>
                </>
              ) : null}
              {current.fetchedAt ? (
                <>
                  <dt className="text-ink-3">Fetched</dt>
                  <dd className="num">{fmtDateTime(current.fetchedAt)}</dd>
                </>
              ) : null}
            </dl>
            {current.excerpt ? <blockquote className="mt-2 border-l-2 border-line-strong pl-3 text-sm italic text-ink-2">{current.excerpt}</blockquote> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
