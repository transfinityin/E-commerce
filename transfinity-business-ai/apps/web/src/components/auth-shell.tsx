import type { ReactNode } from 'react';
import { Check } from 'lucide-react';
import { Brand } from './brand';
import { LanguageToggle, ThemeToggle } from './prefs';

const POINTS = [
  'Nothing consequential happens without the Founder’s explicit Yes.',
  'Your company memory and records are separate from every other company.',
  'Every answer shows its evidence — or says what data is missing.',
];

/** Two-pane frame for sign-in, verification and registration. */
export function AuthShell({ title, subtitle, children, footer }: { title: string; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="grid min-h-dvh lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
      <aside className="relative hidden overflow-hidden bg-ink text-bg lg:flex lg:flex-col lg:justify-between lg:p-12">
        <div aria-hidden className="pointer-events-none absolute inset-0 opacity-[0.07]" style={{ backgroundImage: 'linear-gradient(to right, currentColor 1px, transparent 1px), linear-gradient(to bottom, currentColor 1px, transparent 1px)', backgroundSize: '56px 56px' }} />
        <p className="eyebrow relative !text-bg/60">Transfinity Business AI</p>
        <div className="relative">
          <p className="display text-4xl leading-tight">
            Your AI CEO prepares the decision. <span className="text-accent">You make it.</span>
          </p>
          <ul className="mt-8 space-y-3 text-sm">
            {POINTS.map((p) => (
              <li key={p} className="flex gap-3 opacity-85">
                <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-accent" />
                {p}
              </li>
            ))}
          </ul>
        </div>
        <p className="relative text-xs opacity-60">Sessions use a secure httpOnly cookie. Optional two-step verification is available in Settings.</p>
      </aside>
      <div className="flex min-h-dvh flex-col">
        <header className="flex items-center justify-between gap-3 px-5 py-5 sm:px-10">
          <Brand />
          <div className="flex items-center gap-2">
            <LanguageToggle />
            <ThemeToggle />
          </div>
        </header>
        <main id="main" className="flex flex-1 items-center justify-center px-5 pb-16 pt-6 sm:px-10">
          <div className="w-full max-w-md">
            <h1 className="display text-3xl text-ink sm:text-4xl">{title}</h1>
            {subtitle ? <p className="mt-2 text-ink-2">{subtitle}</p> : null}
            <div className="mt-8">{children}</div>
            {footer ? <div className="mt-8 border-t border-line pt-6 text-sm text-ink-2">{footer}</div> : null}
          </div>
        </main>
      </div>
    </div>
  );
}
