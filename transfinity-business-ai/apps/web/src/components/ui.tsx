'use client';

import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import { AlertTriangle, CheckCircle2, CircleDashed, Info, Loader2, ShieldAlert, X } from 'lucide-react';
import { ApiError } from '@/lib/api';
import { cx, humanize } from '@/lib/format';
import { useI18n } from '@/lib/i18n';

// ───────────────────────────────────────────── buttons ─────────────────────────────────────────────

type Variant = 'primary' | 'accent' | 'secondary' | 'ghost' | 'danger' | 'danger-outline' | 'approve';
type Size = 'sm' | 'md' | 'lg';

const VARIANT: Record<Variant, string> = {
  primary: 'bg-ink text-bg hover:opacity-90 border border-ink',
  accent: 'bg-accent text-on-accent hover:brightness-110 border border-accent',
  secondary: 'bg-surface text-ink border border-line-strong hover:border-ink-3 hover:bg-surface-2',
  ghost: 'bg-transparent text-ink-2 border border-transparent hover:bg-sunken hover:text-ink',
  danger: 'bg-danger-solid text-white border border-danger-solid hover:brightness-110',
  'danger-outline': 'bg-surface text-danger border border-danger hover:bg-danger-soft',
  approve: 'bg-ok-solid text-white border border-ok-solid hover:brightness-110',
};
const SIZE: Record<Size, string> = {
  sm: 'h-8 px-3 text-sm gap-1.5 rounded-lg',
  md: 'h-10 px-4 text-sm gap-2 rounded-[10px]',
  lg: 'h-12 px-6 text-base gap-2.5 rounded-xl',
};

export function buttonClass(variant: Variant = 'secondary', size: Size = 'md', extra?: string): string {
  return cx(
    'inline-flex shrink-0 items-center justify-center whitespace-nowrap font-semibold transition-[background,border-color,opacity,filter] duration-150 select-none disabled:opacity-50 disabled:pointer-events-none',
    VARIANT[variant],
    SIZE[size],
    extra,
  );
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  busy?: boolean;
  icon?: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ variant = 'secondary', size = 'md', busy, icon, className, children, disabled, type, ...rest }, ref) {
  return (
    <button ref={ref} type={type ?? 'button'} className={buttonClass(variant, size, className)} disabled={disabled || busy} aria-busy={busy || undefined} {...rest}>
      {busy ? <Loader2 aria-hidden className="size-4 animate-spin" /> : icon}
      {children}
    </button>
  );
});

export const IconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { label: string; children: ReactNode }>(function IconButton(
  { label, children, className, type, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type ?? 'button'}
      aria-label={label}
      title={label}
      className={cx('inline-flex size-9 shrink-0 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-sunken hover:text-ink disabled:opacity-50', className)}
      {...rest}
    >
      {children}
    </button>
  );
});

// ───────────────────────────────────────────── badges ─────────────────────────────────────────────

export type Tone = 'neutral' | 'ok' | 'warn' | 'danger' | 'info' | 'accent';
const TONE: Record<Tone, string> = {
  neutral: 'bg-sunken text-ink-2 border-line',
  ok: 'bg-ok-soft text-ok border-transparent',
  warn: 'bg-warn-soft text-warn border-transparent',
  danger: 'bg-danger-soft text-danger border-transparent',
  info: 'bg-info-soft text-info border-transparent',
  accent: 'bg-accent-soft text-accent-ink border-transparent',
};

export function Badge({ tone = 'neutral', children, className, title }: { tone?: Tone; children: ReactNode; className?: string; title?: string }) {
  return (
    <span title={title} className={cx('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-semibold leading-5 whitespace-nowrap', TONE[tone], className)}>
      {children}
    </span>
  );
}

const STATUS_TONES: Record<string, Tone> = {
  // approvals / jobs / generic workflow words
  pending: 'warn',
  pending_approval: 'warn',
  requested: 'warn',
  queued: 'warn',
  in_progress: 'info',
  running: 'info',
  executing: 'info',
  open: 'info',
  new: 'info',
  draft: 'neutral',
  approved: 'ok',
  executed: 'ok',
  completed: 'ok',
  succeeded: 'ok',
  done: 'ok',
  active: 'ok',
  connected: 'ok',
  sent: 'ok',
  delivered: 'ok',
  paid: 'ok',
  won: 'ok',
  hired: 'ok',
  verified: 'ok',
  acknowledged: 'neutral',
  actioned: 'ok',
  simulated: 'accent',
  rejected: 'danger',
  failed: 'danger',
  dead: 'danger',
  lost: 'danger',
  overdue: 'danger',
  disabled: 'neutral',
  revoked: 'neutral',
  cancelled: 'neutral',
  canceled: 'neutral',
  expired: 'neutral',
  dismissed: 'neutral',
  unsupported: 'neutral',
  closed: 'neutral',
  // severities / risk
  critical: 'danger',
  high: 'danger',
  urgent: 'danger',
  warning: 'warn',
  medium: 'warn',
  opportunity: 'accent',
  info: 'info',
  low: 'neutral',
  success: 'ok',
};

/** A status word with a colour that never carries the meaning alone (the word is always shown). */
export function StatusBadge({ value, className }: { value: unknown; className?: string }) {
  const raw = value === null || value === undefined || value === '' ? '—' : String(value);
  const tone = STATUS_TONES[raw.toLowerCase()] ?? 'neutral';
  return (
    <Badge tone={tone} className={className}>
      {humanize(raw)}
    </Badge>
  );
}

/** working / partial / planned — the honest implementation status of a feature. */
export function FeatureBadge({ status }: { status: 'working' | 'partial' | 'planned' | string }) {
  const { t } = useI18n();
  if (status === 'working')
    return (
      <Badge tone="ok">
        <CheckCircle2 aria-hidden className="size-3.5" />
        {t('status.working')}
      </Badge>
    );
  if (status === 'partial')
    return (
      <Badge tone="warn">
        <AlertTriangle aria-hidden className="size-3.5" />
        {t('status.partial')}
      </Badge>
    );
  return (
    <Badge tone="neutral">
      <CircleDashed aria-hidden className="size-3.5" />
      {status === 'planned' ? t('status.planned') : humanize(status)}
    </Badge>
  );
}

// ───────────────────────────────────────────── layout atoms ─────────────────────────────────────────────

export function Card({ children, className, as: Tag = 'section', ...rest }: { children: ReactNode; className?: string; as?: 'section' | 'div' | 'article' | 'li' | 'aside' } & Record<string, unknown>) {
  return (
    <Tag className={cx('card', className)} {...rest}>
      {children}
    </Tag>
  );
}

export function CardHeader({ title, description, actions, eyebrow, id }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; eyebrow?: ReactNode; id?: string }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b border-line px-5 py-4">
      <div className="min-w-0">
        {eyebrow ? <p className="eyebrow mb-1">{eyebrow}</p> : null}
        <h2 id={id} className="text-lg font-semibold tracking-tight text-ink">
          {title}
        </h2>
        {description ? <p className="mt-0.5 text-sm text-ink-2">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export function PageHeader({ eyebrow, title, description, actions }: { eyebrow?: ReactNode; title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-4 sm:mb-8">
      <div className="min-w-0 max-w-3xl">
        {eyebrow ? <p className="eyebrow mb-2">{eyebrow}</p> : null}
        <h1 className="display text-3xl text-ink sm:text-4xl">{title}</h1>
        {description ? <p className="mt-2 text-base text-ink-2">{description}</p> : null}
      </div>
      {actions ? <div className="no-print flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

export function Spinner({ label = 'Loading', className }: { label?: string; className?: string }) {
  return (
    <span role="status" className={cx('inline-flex items-center gap-2 text-sm text-ink-2', className)}>
      <Loader2 aria-hidden className="size-4 animate-spin" />
      <span>{label}…</span>
    </span>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cx('skeleton', className)} />;
}

export function SkeletonRows({ rows = 4 }: { rows?: number }) {
  return (
    <div role="status" aria-label="Loading" className="space-y-3 p-5">
      {Array.from({ length: rows }).map((_, i) => (
        <Skeleton key={i} className={cx('h-4', i % 3 === 0 ? 'w-2/3' : i % 3 === 1 ? 'w-full' : 'w-5/6')} />
      ))}
    </div>
  );
}

export function EmptyState({ title, children, action, icon }: { title: string; children?: ReactNode; action?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-10 text-center">
      {icon ? <div className="mb-3 flex size-11 items-center justify-center rounded-full bg-sunken text-ink-3">{icon}</div> : null}
      <p className="font-semibold text-ink">{title}</p>
      {children ? <div className="mt-1 max-w-md text-sm text-ink-2">{children}</div> : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

/** Error panel that explains what happened in the server's own words and offers a retry. */
export function ErrorState({ error, onRetry, title }: { error: unknown; onRetry?: () => void; title?: string }) {
  const { t } = useI18n();
  const api = error instanceof ApiError ? error : null;
  const forbidden = api?.status === 403;
  const heading = title ?? (forbidden ? 'Not available for your role' : api?.status === 404 ? 'Not found' : api?.isEmergencyStop ? 'Emergency Stop is active' : 'This could not be loaded');
  const message = api?.message ?? (error instanceof Error ? error.message : 'Something went wrong.');
  return (
    <div role="alert" className="flex flex-col items-center px-6 py-10 text-center">
      <div className={cx('mb-3 flex size-11 items-center justify-center rounded-full', forbidden ? 'bg-sunken text-ink-3' : 'bg-danger-soft text-danger')}>
        {forbidden ? <ShieldAlert aria-hidden className="size-5" /> : <AlertTriangle aria-hidden className="size-5" />}
      </div>
      <p className="font-semibold text-ink">{heading}</p>
      <p className="mt-1 max-w-md text-sm text-ink-2">{message}</p>
      {onRetry && !forbidden ? (
        <Button className="mt-4" size="sm" onClick={onRetry}>
          {t('common.retry')}
        </Button>
      ) : null}
    </div>
  );
}

export function Notice({ tone = 'info', title, children, className, action }: { tone?: 'info' | 'warn' | 'danger' | 'ok' | 'neutral'; title?: ReactNode; children?: ReactNode; className?: string; action?: ReactNode }) {
  const styles = {
    info: 'bg-info-soft text-info border-info/25',
    warn: 'bg-warn-soft text-warn border-warn/25',
    danger: 'bg-danger-soft text-danger border-danger/25',
    ok: 'bg-ok-soft text-ok border-ok/25',
    neutral: 'bg-sunken text-ink-2 border-line',
  }[tone];
  const Icon = tone === 'warn' || tone === 'danger' ? AlertTriangle : tone === 'ok' ? CheckCircle2 : Info;
  return (
    <div className={cx('flex items-start gap-3 rounded-xl border px-4 py-3 text-sm', styles, className)}>
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 flex-1">
        {title ? <p className="font-semibold">{title}</p> : null}
        {children ? <div className={cx('text-ink-2', title ? 'mt-0.5' : '')}>{children}</div> : null}
      </div>
      {action}
    </div>
  );
}

/** Honest marker for capabilities the backend does not offer in this build. */
export function NotAvailable({ what, children }: { what: string; children?: ReactNode }) {
  return (
    <Notice tone="neutral" title={`${what} — not available in this build`}>
      {children}
    </Notice>
  );
}

// ───────────────────────────────────────────── form atoms ─────────────────────────────────────────────

export function Field({
  label,
  htmlFor,
  help,
  error,
  required,
  children,
  className,
}: {
  label: ReactNode;
  htmlFor: string;
  help?: ReactNode;
  error?: string | null;
  required?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={className}>
      <label htmlFor={htmlFor} className="mb-1.5 block text-sm font-semibold text-ink">
        {label}
        {required ? (
          <span aria-hidden className="ml-0.5 text-danger">
            *
          </span>
        ) : null}
        {required ? <span className="sr-only"> (required)</span> : null}
      </label>
      {children}
      {help ? (
        <p id={`${htmlFor}-help`} className="mt-1.5 text-xs text-ink-3">
          {help}
        </p>
      ) : null}
      {error ? (
        <p id={`${htmlFor}-error`} role="alert" className="mt-1.5 text-sm font-medium text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function Switch({ checked, onChange, label, disabled, id }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; id?: string }) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50',
        checked ? 'border-ok-solid bg-ok-solid' : 'border-line-strong bg-sunken',
      )}
    >
      <span aria-hidden className={cx('inline-block size-4.5 rounded-full bg-white shadow transition-transform', checked ? 'translate-x-[22px]' : 'translate-x-[3px]')} />
    </button>
  );
}

export function Segmented<T extends string>({ value, onChange, options, label }: { value: T; onChange: (v: T) => void; options: { value: T; label: ReactNode; title?: string }[]; label: string }) {
  return (
    <div role="group" aria-label={label} className="inline-flex rounded-[10px] border border-line-strong bg-sunken p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          title={o.title}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={cx(
            'inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2.5 text-sm font-semibold transition-colors',
            value === o.value ? 'bg-surface text-ink shadow-sm' : 'text-ink-2 hover:text-ink',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ───────────────────────────────────────────── dialog / drawer ─────────────────────────────────────────────

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** `drawer` slides in from the right and is full height. */
  variant?: 'modal' | 'drawer';
  size?: 'sm' | 'md' | 'lg';
  /** Block Escape / backdrop dismissal while a request is running. */
  busy?: boolean;
  testId?: string;
}

/**
 * Built on the native <dialog> element: the browser provides the focus trap, Escape to close,
 * inert background and focus restoration to the element that opened it.
 */
export function Dialog({ open, onClose, title, description, children, footer, variant = 'modal', size = 'md', busy, testId }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descId = useId();
  const { t } = useI18n();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal();
      // React does not emit the `autofocus` attribute, so honour an explicit marker instead.
      el.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    }
    if (!open && el.open) el.close();
  }, [open]);

  if (!open) return null;
  const width = variant === 'drawer' ? (size === 'lg' ? 'sm:w-[46rem]' : 'sm:w-[34rem]') : size === 'sm' ? 'sm:w-[26rem]' : size === 'lg' ? 'sm:w-[46rem]' : 'sm:w-[34rem]';

  return (
    <dialog
      ref={ref}
      data-testid={testId}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onClose={() => onClose()}
      onMouseDown={(e) => {
        if (e.target === ref.current && !busy) onClose();
      }}
      className={cx(
        'm-0 max-h-none max-w-none bg-transparent p-0 text-ink backdrop:bg-black/45 backdrop:backdrop-blur-[2px]',
        variant === 'drawer' ? 'fixed inset-y-0 right-0 left-auto h-dvh w-full' : 'fixed inset-0 m-auto h-fit max-h-[calc(100dvh-2rem)] w-[calc(100vw-1.5rem)]',
        width,
      )}
    >
      <div
        className={cx(
          'flex flex-col border border-line bg-surface shadow-pop',
          variant === 'drawer' ? 'anim-slide h-full border-y-0 border-r-0' : 'anim-pop max-h-[calc(100dvh-2rem)] rounded-2xl',
        )}
      >
        <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-lg font-semibold tracking-tight text-ink">
              {title}
            </h2>
            {description ? (
              <p id={descId} className="mt-1 text-sm text-ink-2">
                {description}
              </p>
            ) : null}
          </div>
          <IconButton label={t('common.close')} onClick={() => !busy && onClose()} className="-mr-2 -mt-1">
            <X aria-hidden className="size-5" />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer ? <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3.5">{footer}</div> : null}
      </div>
    </dialog>
  );
}

export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  children,
  confirmLabel,
  tone = 'primary',
  busy,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  children?: ReactNode;
  confirmLabel: string;
  tone?: 'primary' | 'danger' | 'approve';
  busy?: boolean;
}) {
  const { t } = useI18n();
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      size="sm"
      busy={busy}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button variant={tone} onClick={onConfirm} busy={busy} data-autofocus>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="text-sm text-ink-2">{children}</div>
    </Dialog>
  );
}

// ───────────────────────────────────────────── tabs ─────────────────────────────────────────────

export interface TabDef {
  id: string;
  label: ReactNode;
  count?: number | null;
}

/** WAI-ARIA tabs with roving tabindex: ← → Home End move between tabs. */
export function Tabs({ tabs, value, onChange, label, idBase }: { tabs: TabDef[]; value: string; onChange: (id: string) => void; label: string; idBase: string }) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const onKey = (e: ReactKeyboardEvent) => {
    const i = tabs.findIndex((t) => t.id === value);
    let next = -1;
    if (e.key === 'ArrowRight') next = (i + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    const id = tabs[next].id;
    onChange(id);
    refs.current[id]?.focus();
  };
  return (
    <div role="tablist" aria-label={label} onKeyDown={onKey} className="no-print -mx-1 flex gap-1 overflow-x-auto border-b border-line px-1">
      {tabs.map((t) => {
        const selected = t.id === value;
        return (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[t.id] = el;
            }}
            role="tab"
            type="button"
            id={`${idBase}-tab-${t.id}`}
            aria-selected={selected}
            aria-controls={`${idBase}-panel-${t.id}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(t.id)}
            className={cx(
              'relative -mb-px inline-flex min-h-11 items-center gap-2 whitespace-nowrap border-b-2 px-3 text-sm font-semibold transition-colors',
              selected ? 'border-accent text-ink' : 'border-transparent text-ink-2 hover:text-ink',
            )}
          >
            {t.label}
            {typeof t.count === 'number' ? (
              <span className={cx('num rounded-full px-1.5 text-xs leading-5', selected ? 'bg-accent-soft text-accent-ink' : 'bg-sunken text-ink-2')}>{t.count}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({ idBase, id, active, children, className }: { idBase: string; id: string; active: boolean; children: ReactNode; className?: string }) {
  if (!active) return null;
  return (
    <div role="tabpanel" id={`${idBase}-panel-${id}`} aria-labelledby={`${idBase}-tab-${id}`} tabIndex={-1} className={cx('pt-5 focus:outline-none', className)}>
      {children}
    </div>
  );
}

// ───────────────────────────────────────────── menu ─────────────────────────────────────────────

export interface MenuItem {
  key: string;
  label: ReactNode;
  icon?: ReactNode;
  onSelect?: () => void;
  href?: string;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
}

/** Disclosure menu: Enter/Space/↓ opens, ↑ ↓ Home End move, Escape closes and returns focus. */
export function Menu({ trigger, label, items, align = 'right', header }: { trigger: ReactNode; label: string; items: MenuItem[]; align?: 'left' | 'right'; header?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();

  const close = useCallback((refocus = true) => {
    setOpen(false);
    if (refocus) btn.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    const first = list.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])');
    first?.focus();
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const onKey = (e: ReactKeyboardEvent) => {
    const nodes = Array.from(list.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? []);
    const i = nodes.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      nodes[(i + 1) % nodes.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      nodes[(i - 1 + nodes.length) % nodes.length]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      nodes[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      nodes[nodes.length - 1]?.focus();
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  };

  const itemClass = (it: MenuItem) =>
    cx(
      'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm font-medium outline-none focus-visible:bg-sunken',
      it.disabled ? 'cursor-not-allowed opacity-50' : it.danger ? 'text-danger hover:bg-danger-soft' : 'text-ink hover:bg-sunken',
    );

  return (
    <div ref={wrap} className="relative inline-block">
      <button
        ref={btn}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={label}
        title={label}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className="inline-flex min-h-9 items-center gap-2 rounded-lg px-2 text-sm font-semibold text-ink-2 transition-colors hover:bg-sunken hover:text-ink"
      >
        {trigger}
      </button>
      {open ? (
        <div
          ref={list}
          id={id}
          role="menu"
          aria-label={label}
          onKeyDown={onKey}
          className={cx('anim-pop card absolute z-50 mt-1.5 min-w-56 p-1.5 shadow-pop', align === 'right' ? 'right-0' : 'left-0')}
        >
          {header ? <div className="mb-1 border-b border-line px-2.5 pb-2 pt-1.5">{header}</div> : null}
          {items.map((it) =>
            it.href && !it.disabled ? (
              <Link key={it.key} href={it.href} role="menuitem" tabIndex={-1} className={itemClass(it)} onClick={() => setOpen(false)}>
                {it.icon}
                {it.label}
              </Link>
            ) : (
              <button
                key={it.key}
                type="button"
                role="menuitem"
                tabIndex={-1}
                aria-disabled={it.disabled || undefined}
                title={it.title}
                className={itemClass(it)}
                onClick={() => {
                  if (it.disabled) return;
                  close();
                  it.onSelect?.();
                }}
              >
                {it.icon}
                {it.label}
              </button>
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

/** Key/value rows used in detail panels. */
export function DefinitionList({ rows, className }: { rows: { label: ReactNode; value: ReactNode }[]; className?: string }) {
  return (
    <dl className={cx('divide-y divide-line text-sm', className)}>
      {rows.map((r, i) => (
        <div key={i} className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-[11rem_1fr] sm:gap-4">
          <dt className="font-medium text-ink-3">{r.label}</dt>
          <dd className="min-w-0 break-words text-ink">{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}
