'use client';

import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import { errorMessage } from './api';

type ToastKind = 'success' | 'error' | 'info';
interface Toast {
  id: number;
  kind: ToastKind;
  title: string;
  detail?: string;
  link?: { href: string; label: string };
}
interface ToastApi {
  success: (title: string, opts?: { detail?: string; link?: Toast['link'] }) => void;
  error: (err: unknown, fallbackTitle?: string) => void;
  info: (title: string, opts?: { detail?: string; link?: Toast['link'] }) => void;
}

const ToastContext = createContext<ToastApi>({ success: () => undefined, error: () => undefined, info: () => undefined });

/**
 * Toasts are announced through two live regions that are always in the DOM:
 * polite for confirmations, assertive for errors.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const seq = useRef(0);

  const dismiss = useCallback((id: number) => setToasts((list) => list.filter((t) => t.id !== id)), []);
  const push = useCallback(
    (t: Omit<Toast, 'id'>) => {
      const id = ++seq.current;
      setToasts((list) => [...list.slice(-3), { ...t, id }]);
      window.setTimeout(() => dismiss(id), t.kind === 'error' ? 9000 : 6000);
    },
    [dismiss],
  );

  const api = useMemo<ToastApi>(
    () => ({
      success: (title, opts) => push({ kind: 'success', title, ...opts }),
      info: (title, opts) => push({ kind: 'info', title, ...opts }),
      error: (err, fallbackTitle) => {
        if ((err as Error)?.name === 'AbortError') return;
        const message = typeof err === 'string' ? err : errorMessage(err);
        push({ kind: 'error', title: fallbackTitle ?? message, detail: fallbackTitle ? message : undefined });
      },
    }),
    [push],
  );

  const render = (t: Toast) => {
    const Icon = t.kind === 'success' ? CheckCircle2 : t.kind === 'error' ? AlertTriangle : Info;
    const tone = t.kind === 'success' ? 'text-ok' : t.kind === 'error' ? 'text-danger' : 'text-info';
    return (
      <div key={t.id} data-toast={t.kind} className="anim-pop card pointer-events-auto flex w-full items-start gap-3 p-3.5 pr-2 shadow-pop">
        <Icon aria-hidden className={`mt-0.5 size-5 shrink-0 ${tone}`} />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-ink">{t.title}</p>
          {t.detail ? <p className="mt-0.5 text-sm text-ink-2">{t.detail}</p> : null}
          {t.link ? (
            <Link href={t.link.href} className="mt-1 inline-block text-sm font-semibold text-accent-ink underline underline-offset-2">
              {t.link.label}
            </Link>
          ) : null}
        </div>
        <button type="button" onClick={() => dismiss(t.id)} aria-label="Dismiss message" className="rounded-md p-1.5 text-ink-3 hover:bg-sunken hover:text-ink">
          <X aria-hidden className="size-4" />
        </button>
      </div>
    );
  };

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="no-print pointer-events-none fixed inset-x-3 bottom-20 z-[80] flex flex-col items-end gap-2 sm:inset-x-auto sm:right-5 sm:bottom-5 sm:w-[24rem]">
        <div role="status" aria-live="polite" className="flex w-full flex-col gap-2">
          {toasts.filter((t) => t.kind !== 'error').map(render)}
        </div>
        <div role="alert" aria-live="assertive" className="flex w-full flex-col gap-2">
          {toasts.filter((t) => t.kind === 'error').map(render)}
        </div>
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  return useContext(ToastContext);
}
