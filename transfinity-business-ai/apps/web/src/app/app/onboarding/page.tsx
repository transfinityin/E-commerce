'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { ArrowRight, Check, CheckCircle2, CornerDownLeft, FileUp, Lock } from 'lucide-react';
import { api, ApiError, errorMessage } from '@/lib/api';
import { cx } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { useSession } from '@/lib/session';
import type { OnboardingQuestion, OnboardingState } from '@/lib/types';
import { BrandMark } from '@/components/brand';
import { Button, ErrorState, Notice, SkeletonRows, buttonClass } from '@/components/ui';

function Bubble({ role, children, note }: { role: 'assistant' | 'user'; children: React.ReactNode; note?: string }) {
  const mine = role === 'user';
  return (
    <li className={cx('flex gap-3', mine ? 'justify-end' : 'justify-start')}>
      {mine ? null : <BrandMark className="mt-0.5 size-8 shrink-0" />}
      <div className={cx('max-w-[85%] rounded-2xl px-4 py-3 text-[0.9375rem] leading-relaxed', mine ? 'rounded-br-md bg-ink text-bg' : 'rounded-bl-md border border-line bg-surface text-ink')}>
        <span className="sr-only">{mine ? 'You: ' : 'AI CEO: '}</span>
        <div className="prose-answer">{children}</div>
        {note ? <p className={cx('mt-1 text-xs', mine ? 'opacity-70' : 'text-ink-3')}>{note}</p> : null}
      </div>
    </li>
  );
}

function AnswerControl({ q, value, setValue, disabled, inputRef }: { q: OnboardingQuestion; value: unknown; setValue: (v: unknown) => void; disabled: boolean; inputRef: React.RefObject<HTMLElement | null> }) {
  const { t } = useI18n();
  const label = t('onboarding.answer');
  if (q.type === 'choice' && q.options?.length) {
    return (
      <div role="radiogroup" aria-label={q.text} className="flex flex-wrap gap-2">
        {q.options.map((o, i) => {
          const checked = value === o.value;
          return (
            <button
              key={o.value}
              ref={i === 0 ? (inputRef as React.RefObject<HTMLButtonElement>) : undefined}
              type="button"
              role="radio"
              aria-checked={checked}
              disabled={disabled}
              data-option={o.value}
              onClick={() => setValue(o.value)}
              className={cx(
                'inline-flex min-h-10 items-center gap-2 rounded-full border px-4 text-sm font-semibold transition-colors',
                checked ? 'border-ink bg-ink text-bg' : 'border-line-strong bg-surface text-ink hover:border-ink-3',
              )}
            >
              {checked ? <Check aria-hidden className="size-4 text-accent" /> : null}
              {o.label}
            </button>
          );
        })}
      </div>
    );
  }
  if (q.type === 'multi' && q.options?.length) {
    const selected = Array.isArray(value) ? (value as string[]) : [];
    return (
      <div role="group" aria-label={q.text} className="flex flex-wrap gap-2">
        {q.options.map((o, i) => {
          const checked = selected.includes(o.value);
          return (
            <button
              key={o.value}
              ref={i === 0 ? (inputRef as React.RefObject<HTMLButtonElement>) : undefined}
              type="button"
              role="checkbox"
              aria-checked={checked}
              disabled={disabled}
              data-option={o.value}
              onClick={() => setValue(checked ? selected.filter((v) => v !== o.value) : [...selected, o.value])}
              className={cx(
                'inline-flex min-h-10 items-center gap-2 rounded-full border px-4 text-sm font-semibold transition-colors',
                checked ? 'border-ink bg-ink text-bg' : 'border-line-strong bg-surface text-ink hover:border-ink-3',
              )}
            >
              <span aria-hidden className={cx('flex size-4 items-center justify-center rounded border', checked ? 'border-accent bg-accent text-on-accent' : 'border-line-strong')}>
                {checked ? <Check className="size-3" /> : null}
              </span>
              {o.label}
            </button>
          );
        })}
      </div>
    );
  }
  const text = typeof value === 'string' ? value : '';
  if (q.type === 'longtext' || q.type === 'list') {
    return (
      <textarea
        ref={inputRef as React.RefObject<HTMLTextAreaElement>}
        id="onboarding-answer"
        aria-label={label}
        rows={q.type === 'list' ? 3 : 4}
        disabled={disabled}
        className="field resize-y"
        placeholder={q.type === 'list' ? 'One per line, or separated by commas' : undefined}
        value={text}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) (e.currentTarget.form as HTMLFormElement | null)?.requestSubmit();
        }}
      />
    );
  }
  return (
    <input
      ref={inputRef as React.RefObject<HTMLInputElement>}
      id="onboarding-answer"
      aria-label={label}
      disabled={disabled}
      className="field"
      inputMode={q.type === 'number' ? 'decimal' : undefined}
      placeholder={q.type === 'money' ? 'For example 250000 or "2.5 lakh"' : q.type === 'number' ? 'A number' : undefined}
      value={text}
      onChange={(e) => setValue(e.target.value)}
      autoComplete="off"
    />
  );
}

export default function OnboardingPage() {
  const { lang, t } = useI18n();
  const { isAdmin, refresh } = useSession();
  const [state, setState] = useState<OnboardingState | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [value, setValue] = useState<unknown>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ack, setAck] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLElement | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setState(await api.get<OnboardingState>('/ceo/onboarding', { query: { lang } }));
    } catch (err) {
      setLoadError(err);
    }
  }, [lang]);

  useEffect(() => {
    if (isAdmin) void load();
  }, [isAdmin, load]);

  const qid = state?.question?.id;
  useEffect(() => {
    setValue(state?.question?.type === 'multi' ? [] : '');
    setError(null);
    // Keep the newest message in view and the answer control ready for typing.
    const id = window.setTimeout(() => {
      endRef.current?.scrollIntoView({ block: 'end', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      inputRef.current?.focus({ preventScroll: true });
    }, 60);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qid, state?.status]);

  const send = async (skip: boolean) => {
    if (!state?.question) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api.post<OnboardingState>('/ceo/onboarding/answer', skip ? { questionId: state.question.id, skip: true, lang } : { questionId: state.question.id, answer: value, lang });
      setAck(next.status === 'completed' ? null : (next.acknowledgement ?? null));
      setState(next);
      if (next.status === 'completed') await refresh();
    } catch (err) {
      setError(errorMessage(err));
      if (err instanceof ApiError && /not the current onboarding question/i.test(err.message)) void load();
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void send(false);
  };

  if (!isAdmin) {
    return (
      <Notice tone="info" title="Onboarding is completed by the Founder or an admin">
        Your role cannot answer the company interview. You can use the rest of the workspace.
      </Notice>
    );
  }
  if (loadError) return <ErrorState error={loadError} onRetry={load} />;
  if (!state) return <SkeletonRows rows={6} />;

  const q = state.question;
  const done = state.status === 'completed';
  const pct = state.progress.total ? Math.round((state.progress.answered / state.progress.total) * 100) : 0;
  const hasAnswer = Array.isArray(value) ? value.length > 0 : String(value ?? '').trim().length > 0;

  return (
    <div className="mx-auto flex max-w-3xl flex-col">
      <header className="mb-5">
        <p className="eyebrow mb-2">{t('onboarding.title')}</p>
        <h1 className="display text-3xl text-ink sm:text-4xl">{done ? 'Your AI CEO is briefed.' : 'Let’s get to know your business.'}</h1>
        <div className="mt-5 flex items-center gap-4">
          <div
            role="progressbar"
            aria-label={t('onboarding.progress')}
            aria-valuemin={0}
            aria-valuemax={state.progress.total}
            aria-valuenow={state.progress.answered}
            aria-valuetext={`${state.progress.answered} of ${state.progress.total} questions answered`}
            className="h-2 flex-1 overflow-hidden rounded-full bg-sunken"
          >
            <div className="h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${done ? 100 : pct}%` }} />
          </div>
          <p className="num shrink-0 text-sm font-semibold text-ink-2" data-testid="onboarding-progress">
            {state.progress.answered} / {state.progress.total}
          </p>
        </div>
        <p className="mt-3 flex items-center gap-1.5 text-xs text-ink-3">
          <Lock aria-hidden className="size-3.5" /> Answers are stored only in your company’s private memory. Use the language switch above for English or தமிழ்.
        </p>
      </header>

      <ol aria-label="Onboarding conversation" aria-live="polite" className="space-y-3">
        {state.transcript.map((m, i) => (
          <Bubble key={i} role={m.role}>
            {m.text}
          </Bubble>
        ))}
        {ack && q ? <Bubble role="assistant">{ack}</Bubble> : null}
        {q ? (
          <Bubble role="assistant" note={q.help}>
            <span className="eyebrow mb-1 block">{q.section}</span>
            <span data-testid="onboarding-question" data-question-id={q.id} data-question-type={q.type} data-optional={q.optional ? 'true' : 'false'}>
              {q.text}
            </span>
            {q.optional ? <span className="ml-2 text-xs text-ink-3">(optional)</span> : null}
          </Bubble>
        ) : null}
      </ol>

      {q ? (
        <form onSubmit={submit} className="card sticky bottom-4 mt-5 p-4" aria-label="Answer the current question">
          <AnswerControl q={q} value={value} setValue={setValue} disabled={busy} inputRef={inputRef} />
          {error ? (
            <p role="alert" className="mt-2 text-sm font-medium text-danger" data-testid="onboarding-error">
              {error}
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <p className="hidden text-xs text-ink-3 sm:flex sm:items-center sm:gap-1">
              <CornerDownLeft aria-hidden className="size-3.5" /> Enter to send{q.type === 'longtext' || q.type === 'list' ? ' (Ctrl + Enter in this box)' : ''}
            </p>
            <div className="ml-auto flex gap-2">
              {q.optional ? (
                <Button onClick={() => void send(true)} disabled={busy} data-testid="onboarding-skip">
                  {t('common.skip')}
                </Button>
              ) : null}
              <Button type="submit" variant="primary" busy={busy} disabled={!hasAnswer} data-testid="onboarding-send" icon={<ArrowRight aria-hidden className="size-4" />}>
                {t('common.send')}
              </Button>
            </div>
          </div>
        </form>
      ) : null}

      {done ? (
        <div className="card mt-6 p-6" data-testid="onboarding-complete">
          <p className="flex items-center gap-2 font-semibold text-ok">
            <CheckCircle2 aria-hidden className="size-5" /> Onboarding complete
          </p>
          <p className="mt-1 text-sm text-ink-2">Your first daily briefing is being prepared. Reports are only as good as the records behind them — add real data next.</p>
          <div className="mt-4 flex flex-wrap gap-2">
            <Link href="/app" className={buttonClass('accent')} data-testid="go-dashboard">
              Open the dashboard <ArrowRight aria-hidden className="size-4" />
            </Link>
            <Link href="/app/memory?tab=documents" className={buttonClass('secondary')}>
              <FileUp aria-hidden className="size-4" /> Upload business documents
            </Link>
          </div>
        </div>
      ) : null}
      <div ref={endRef} className="h-4" />
    </div>
  );
}
