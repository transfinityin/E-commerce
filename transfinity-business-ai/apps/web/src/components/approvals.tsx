'use client';

import { useId, useState } from 'react';
import Link from 'next/link';
import { Ban, Bot, Check, Clock, Hourglass, RotateCcw, UserRound, X } from 'lucide-react';
import type { Approval } from '@transfinity/shared/client';
import { api } from '@/lib/api';
import { cx, deptShort, fmtDateTime, fmtMoney, humanize, timeAgo } from '@/lib/format';
import { useAction, useQuery } from '@/lib/hooks';
import { useI18n } from '@/lib/i18n';
import { useSession } from '@/lib/session';
import { useToast } from '@/lib/toast';
import type { ApprovalDetail } from '@/lib/types';
import { EvidenceChips } from './evidence';
import { Badge, Button, Dialog, ErrorState, Field, SkeletonRows, StatusBadge } from './ui';
import { ValueView } from './value-view';

export function requesterLabel(a: Pick<Approval, 'requestedByType' | 'requestedById' | 'origin'>, me: { id: string }, names?: Record<string, string>): string {
  if (a.requestedByType === 'agent') return `AI agent · ${deptShort(a.requestedById)}`;
  if (a.requestedByType === 'system') return `System · ${humanize(a.requestedById)}`;
  if (a.requestedById === me.id) return 'You';
  return names?.[a.requestedById] ?? 'A team member';
}

const ORIGIN_LABEL: Record<string, string> = {
  ai_proposal: 'AI proposal',
  user_request: 'Team request',
  founder_direct: 'Founder acted directly',
  standing_permission: 'Standing permission',
};

function resultSummary(a: Approval): string | null {
  const r = a.executionResult as Record<string, unknown> | null;
  if (r && typeof r === 'object' && typeof r.error === 'string') return r.error;
  const v = a.verification as Record<string, unknown> | null;
  if (v && typeof v === 'object' && typeof v.details === 'string') return v.details;
  return null;
}

/** The Founder's explicit Yes / No, with an optional note. One dialog = one action. */
export function DecisionDialog({ approval, decision, onClose, onDecided }: { approval: Approval; decision: 'approve' | 'reject'; onClose: () => void; onDecided: (a: Approval) => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const { refreshCounts } = useSession();
  const [note, setNote] = useState('');
  const { busy, run } = useAction();
  const noteId = useId();
  const approve = decision === 'approve';

  const confirm = async () => {
    const res = await run(() => api.post<Approval>(`/approvals/${approval.id}/decision`, { decision, note: note.trim() || undefined }));
    if (!res) return;
    refreshCounts();
    if (res.status === 'rejected') toast.success('Rejected — nothing was done', { detail: 'The rejection is recorded in company memory.' });
    else if (res.status === 'executed') toast.success(res.verified ? 'Approved, executed and verified' : 'Approved and executed', { detail: resultSummary(res) ?? undefined });
    else if (res.status === 'failed') toast.error(resultSummary(res) ?? 'The action was approved but could not be executed.', 'Approved, but execution failed');
    else toast.success(`Decision recorded — status: ${humanize(res.status)}`);
    onDecided(res);
    onClose();
  };

  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      testId="decision-dialog"
      title={approve ? 'Approve this action?' : 'Reject this action?'}
      description={approve ? 'It will be executed now, verified, and recorded with your identity.' : 'Nothing will be done. The rejection is recorded so it is not proposed again unchanged.'}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button variant={approve ? 'approve' : 'danger'} busy={busy} onClick={confirm} data-testid="decision-confirm" icon={approve ? <Check aria-hidden className="size-4" /> : <X aria-hidden className="size-4" />}>
            {approve ? t('approvals.approve') : t('approvals.reject')}
          </Button>
        </>
      }
    >
      <div className="rounded-xl border border-line bg-surface-2 p-4">
        <p className="text-xs font-semibold text-ink-3">
          {deptShort(approval.department)} · {humanize(approval.actionType)}
        </p>
        <p className="mt-1 font-semibold text-ink">{approval.title}</p>
        <p className="mt-1 line-clamp-4 whitespace-pre-wrap text-sm text-ink-2">{approval.summary}</p>
        <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-xs text-ink-2">
          <div className="flex gap-1.5">
            <dt className="text-ink-3">Cost</dt>
            <dd className="num font-semibold">{approval.costEstimate === null ? 'None stated' : fmtMoney(approval.costEstimate, approval.currency ?? undefined)}</dd>
          </div>
          <div className="flex gap-1.5">
            <dt className="text-ink-3">Risk</dt>
            <dd className="font-semibold">{humanize(approval.riskLevel)}</dd>
          </div>
          <div className="flex gap-1.5">
            <dt className="text-ink-3">Action ID</dt>
            <dd className="font-mono">{approval.id.slice(0, 8)}</dd>
          </div>
        </dl>
      </div>
      <p className="mt-3 text-xs text-ink-3">This decision covers exactly this action and its recorded scope. It does not authorise anything else.</p>
      <Field label={t('approvals.note')} htmlFor={noteId} className="mt-4" help={approve ? undefined : 'A short reason helps the AI CEO suggest a better plan next time.'}>
        <textarea id={noteId} data-autofocus rows={3} maxLength={2000} className="field resize-y" value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
    </Dialog>
  );
}

/** Yes / No for the Founder; everyone else sees that the request is waiting. */
export function DecisionControls({ approval, onDecided, size = 'md' }: { approval: Approval; onDecided: (a: Approval) => void; size?: 'sm' | 'md' }) {
  const { t } = useI18n();
  const { isFounder } = useSession();
  const [decision, setDecision] = useState<'approve' | 'reject' | null>(null);
  if (approval.status !== 'pending') return null;
  if (!isFounder) {
    return (
      <Badge tone="warn" className="!px-3 !py-1">
        <Hourglass aria-hidden className="size-3.5" />
        <span data-testid="waiting-founder">{t('approvals.waiting')}</span>
      </Badge>
    );
  }
  return (
    <>
      <div className="flex gap-2" role="group" aria-label={`Decision for: ${approval.title}`}>
        <Button variant="approve" size={size} onClick={() => setDecision('approve')} data-testid="approve-yes" aria-label={`${t('approvals.yes')} — approve: ${approval.title}`} icon={<Check aria-hidden className="size-4" />} className="min-w-20">
          {t('approvals.yes')}
        </Button>
        <Button variant="danger-outline" size={size} onClick={() => setDecision('reject')} data-testid="approve-no" aria-label={`${t('approvals.no')} — reject: ${approval.title}`} icon={<X aria-hidden className="size-4" />} className="min-w-20">
          {t('approvals.no')}
        </Button>
      </div>
      {decision ? <DecisionDialog approval={approval} decision={decision} onClose={() => setDecision(null)} onDecided={onDecided} /> : null}
    </>
  );
}

export function ApprovalCard({
  approval: a,
  onChanged,
  names,
  onOpen,
}: {
  approval: Approval;
  onChanged: (a?: Approval) => void;
  names?: Record<string, string>;
  onOpen?: (id: string) => void;
}) {
  const { user, isFounder } = useSession();
  const { busy, run } = useAction();
  const pending = a.status === 'pending';
  const payloadEntries = a.payload && typeof a.payload === 'object' ? Object.keys(a.payload).length : 0;
  const canCancel = pending && (isFounder || a.requestedById === user.id);
  const canRetry = isFounder && (a.status === 'failed' || a.status === 'approved');
  const outcome = resultSummary(a);

  const cancel = async () => {
    const res = await run(() => api.post<Approval>(`/approvals/${a.id}/cancel`, {}), { success: 'Request cancelled' });
    if (res) onChanged(res);
  };
  const retry = async () => {
    const res = await run(() => api.post<Approval>(`/approvals/${a.id}/retry`), { errorTitle: 'Retry failed' });
    if (res) onChanged(res);
  };

  return (
    <article className={cx('card overflow-hidden', pending ? 'border-l-4 border-l-accent' : '')} data-testid="approval-card" data-approval-id={a.id} data-status={a.status} aria-label={a.title}>
      <div className="px-5 pb-4 pt-4">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <Badge tone="neutral">{deptShort(a.department)}</Badge>
          <StatusBadge value={a.status} />
          <Badge tone={a.riskLevel === 'high' ? 'danger' : a.riskLevel === 'medium' ? 'warn' : 'neutral'}>{humanize(a.riskLevel)} risk</Badge>
          <span className="text-ink-3">{ORIGIN_LABEL[a.origin] ?? humanize(a.origin)}</span>
          <span className="num ml-auto text-ink-3" title={fmtDateTime(a.createdAt)}>
            {timeAgo(a.createdAt)}
          </span>
        </div>
        <h3 className="display mt-2.5 text-xl leading-snug text-ink">{a.title}</h3>
        <p className="mt-1.5 whitespace-pre-wrap text-[0.9375rem] text-ink-2">{a.summary}</p>

        <dl className="mt-4 grid gap-3 sm:grid-cols-3">
          <div className="rounded-xl bg-surface-2 px-3.5 py-2.5">
            <dt className="text-xs text-ink-3">Requested by</dt>
            <dd className="mt-0.5 flex items-center gap-1.5 text-sm font-semibold text-ink">
              {a.requestedByType === 'user' ? <UserRound aria-hidden className="size-4 text-ink-3" /> : <Bot aria-hidden className="size-4 text-ink-3" />}
              {requesterLabel(a, user, names)}
            </dd>
          </div>
          <div className="rounded-xl bg-surface-2 px-3.5 py-2.5">
            <dt className="text-xs text-ink-3">Estimated cost</dt>
            <dd className="num mt-0.5 text-sm font-semibold text-ink">{a.costEstimate === null ? 'None stated' : fmtMoney(a.costEstimate, a.currency ?? undefined)}</dd>
          </div>
          <div className="rounded-xl bg-surface-2 px-3.5 py-2.5">
            <dt className="text-xs text-ink-3">{pending ? 'Expires' : a.decidedAt ? 'Decided' : 'Created'}</dt>
            <dd className="num mt-0.5 flex items-center gap-1.5 text-sm font-semibold text-ink">
              <Clock aria-hidden className="size-4 text-ink-3" />
              {pending ? (a.expiresAt ? fmtDateTime(a.expiresAt) : 'No expiry') : fmtDateTime(a.decidedAt ?? a.createdAt)}
            </dd>
          </div>
        </dl>

        {a.benefits?.length || a.risks?.length ? (
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            {a.benefits?.length ? (
              <div>
                <p className="eyebrow mb-1.5">Benefits</p>
                <ul className="space-y-1 text-sm text-ink-2">
                  {a.benefits.map((b, i) => (
                    <li key={i} className="flex gap-2">
                      <span aria-hidden className="mt-2 size-1.5 shrink-0 rounded-full bg-ok-solid" />
                      {b}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {a.risks?.length ? (
              <div>
                <p className="eyebrow mb-1.5">Risks</p>
                <ul className="space-y-1 text-sm text-ink-2">
                  {a.risks.map((r, i) => (
                    <li key={i} className="flex gap-2">
                      <span aria-hidden className="mt-2 size-1.5 shrink-0 rounded-full bg-danger-solid" />
                      {r}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}

        <details className="group mt-4 rounded-xl border border-line" open={pending}>
          <summary className="flex min-h-10 items-center justify-between gap-3 rounded-xl px-3.5 text-sm font-semibold text-ink marker:content-none">
            <span>
              Exact scope <span className="font-normal text-ink-3">· {humanize(a.actionType)} · {payloadEntries} field{payloadEntries === 1 ? '' : 's'}</span>
            </span>
            <span aria-hidden className="text-ink-3 transition-transform group-open:rotate-90">
              ›
            </span>
          </summary>
          <div className="border-t border-line px-3.5 py-1" data-testid="approval-scope">
            <ValueView value={a.payload ?? {}} />
            <p className="border-t border-line py-2 text-xs text-ink-3">
              Scope fingerprint <code className="font-mono text-ink-2">{a.payloadHash?.slice(0, 16)}…</code> — the approval is valid only for exactly this content.
            </p>
          </div>
        </details>

        {a.evidence?.length ? (
          <div className="mt-4">
            <EvidenceChips evidence={a.evidence} dense />
          </div>
        ) : (
          <p className="mt-4 text-xs text-ink-3">No evidence was attached to this request.</p>
        )}

        {!pending && (a.decisionNote || outcome) ? (
          <div className="mt-4 rounded-xl bg-surface-2 px-3.5 py-2.5 text-sm">
            {a.decisionNote ? (
              <p className="text-ink-2">
                <span className="font-semibold text-ink">Founder’s note:</span> {a.decisionNote}
              </p>
            ) : null}
            {outcome ? (
              <p className={cx('text-ink-2', a.decisionNote ? 'mt-1' : '')}>
                <span className="font-semibold text-ink">{a.status === 'failed' ? 'Failure:' : 'Result:'}</span> {outcome}
                {a.verified === true ? <span className="ml-1.5 font-semibold text-ok">Verified</span> : a.verified === false ? <span className="ml-1.5 font-semibold text-danger">Not verified</span> : null}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-surface-2 px-5 py-3">
        <div className="flex flex-wrap items-center gap-2">
          {onOpen ? (
            <Button size="sm" variant="ghost" onClick={() => onOpen(a.id)} data-testid="approval-timeline">
              Timeline &amp; audit
            </Button>
          ) : (
            <Link href={`/app/approvals?open=${a.id}`} className="rounded-md text-sm font-semibold text-accent-ink underline underline-offset-2">
              Open in Approval Center
            </Link>
          )}
          {canCancel ? (
            <Button size="sm" variant="ghost" onClick={cancel} busy={busy} icon={<Ban aria-hidden className="size-4" />} data-testid="approval-cancel">
              Cancel request
            </Button>
          ) : null}
          {canRetry ? (
            <Button size="sm" onClick={retry} busy={busy} icon={<RotateCcw aria-hidden className="size-4" />} data-testid="approval-retry">
              {a.status === 'failed' ? 'Retry execution' : 'Run now'}
            </Button>
          ) : null}
        </div>
        <DecisionControls approval={a} onDecided={(res) => onChanged(res)} />
      </div>
    </article>
  );
}

const EVENT_TONE: Record<string, string> = {
  proposed: 'bg-info',
  approved: 'bg-ok-solid',
  executing: 'bg-info',
  executed: 'bg-ok-solid',
  rejected: 'bg-danger-solid',
  failed: 'bg-danger-solid',
  cancelled: 'bg-ink-3',
  expired: 'bg-ink-3',
};

/** Full record of one approval: status timeline, decider, outbound messages, execution result. */
export function ApprovalDetailDrawer({ id, onClose, names }: { id: string; onClose: () => void; names?: Record<string, string> }) {
  const { user } = useSession();
  const q = useQuery<ApprovalDetail>(`/approvals/${id}`);
  const a = q.data?.approval;
  return (
    <Dialog open onClose={onClose} variant="drawer" size="lg" title={a ? a.title : 'Approval record'} description={a ? `Action ID ${a.id}` : undefined} testId="approval-detail">
      {q.loading ? <SkeletonRows rows={8} /> : null}
      {q.error ? <ErrorState error={q.error} onRetry={q.reload} /> : null}
      {q.data && a ? (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge value={a.status} />
            <Badge>{deptShort(a.department)}</Badge>
            <span className="text-sm text-ink-3">Requested by {requesterLabel(a, user, names)}</span>
          </div>

          <section aria-labelledby="tl-h">
            <h3 id="tl-h" className="eyebrow mb-3">
              Status timeline
            </h3>
            <ol className="relative space-y-4 border-l border-line-strong pl-5" data-testid="approval-events">
              {q.data.events.map((e) => (
                <li key={String(e.id)} className="relative" data-event={e.event}>
                  <span aria-hidden className={cx('absolute -left-[26px] top-1.5 size-2.5 rounded-full ring-4 ring-surface', EVENT_TONE[e.event] ?? 'bg-ink-3')} />
                  <p className="text-sm font-semibold text-ink">{humanize(e.event)}</p>
                  <p className="num text-xs text-ink-3">
                    {fmtDateTime(e.at)} · {e.actor_type === 'user' ? (e.actor_id === user.id ? 'You' : (names?.[e.actor_id] ?? 'User')) : `${humanize(e.actor_type)} ${humanize(e.actor_id)}`}
                  </p>
                  {e.data && Object.keys(e.data).length ? (
                    <div className="mt-1.5 rounded-lg bg-surface-2 px-3 py-1.5">
                      <ValueView value={e.data} depth={1} />
                    </div>
                  ) : null}
                </li>
              ))}
              {q.data.events.length === 0 ? <li className="text-sm text-ink-3">No events recorded.</li> : null}
            </ol>
          </section>

          {q.data.decider ? (
            <section>
              <h3 className="eyebrow mb-2">Decided by</h3>
              <p className="text-sm text-ink">
                <span className="font-semibold">{q.data.decider.name}</span> <span className="text-ink-3">({humanize(q.data.decider.role)} · {q.data.decider.email})</span>
                {a.decidedAt ? <span className="num text-ink-3"> on {fmtDateTime(a.decidedAt)}</span> : null}
              </p>
              {a.decisionNote ? <p className="mt-1 text-sm text-ink-2">Note: {a.decisionNote}</p> : null}
            </section>
          ) : null}

          <section>
            <h3 className="eyebrow mb-2">Exact scope</h3>
            <div className="rounded-xl border border-line px-3.5 py-1">
              <ValueView value={a.payload ?? {}} />
            </div>
            <p className="mt-1.5 break-all text-xs text-ink-3">
              Payload hash <code className="font-mono">{a.payloadHash}</code>
            </p>
          </section>

          {a.executionResult !== null && a.executionResult !== undefined ? (
            <section>
              <h3 className="eyebrow mb-2">Execution result</h3>
              <div className="rounded-xl border border-line px-3.5 py-2">
                <ValueView value={a.executionResult} depth={1} />
              </div>
            </section>
          ) : null}
          {a.verification !== null && a.verification !== undefined ? (
            <section>
              <h3 className="eyebrow mb-2">Independent verification</h3>
              <div className="rounded-xl border border-line px-3.5 py-2">
                <ValueView value={a.verification} depth={1} />
              </div>
            </section>
          ) : null}

          <section>
            <h3 className="eyebrow mb-2">Outbound messages under this approval</h3>
            {q.data.messages.length === 0 ? (
              <p className="text-sm text-ink-3">No external message was queued by this action.</p>
            ) : (
              <ul className="space-y-2">
                {q.data.messages.map((m) => (
                  <li key={m.id} className="rounded-xl border border-line p-3 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge>{humanize(m.channel)}</Badge>
                      <StatusBadge value={m.status} />
                      <span className="text-ink-2">to {m.to_name ? `${m.to_name} · ` : ''}{m.to_address}</span>
                    </div>
                    {m.subject ? <p className="mt-1.5 font-semibold text-ink">{m.subject}</p> : null}
                    <p className="mt-1 whitespace-pre-wrap text-ink-2">{m.body}</p>
                    {m.status === 'simulated' ? <p className="mt-1.5 text-xs text-accent-ink">Simulated: stored in the local outbox, not delivered to anyone.</p> : null}
                    {m.error ? <p className="mt-1.5 text-xs text-danger">{m.error}</p> : null}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <EvidenceChips evidence={a.evidence} />
        </div>
      ) : null}
    </Dialog>
  );
}
