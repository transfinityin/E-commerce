import Link from 'next/link';
import { ArrowRight, Check, FileSearch, Fingerprint, Lock, Mic, OctagonX, ScrollText, ShieldCheck, X } from 'lucide-react';
import { DEPARTMENTS } from '@transfinity/shared/client';
import { Brand } from '@/components/brand';
import { LanguageToggle, ThemeToggle } from '@/components/prefs';
import { buttonClass } from '@/components/ui';
import { LandingText } from '@/components/landing-text';

const FLOW = [
  { n: '01', title: 'Notices a need', text: 'From your real records — sales, stock, staff, leads.' },
  { n: '02', title: 'Researches', text: 'Read-only. Sources and data gaps are listed, never invented.' },
  { n: '03', title: 'Prepares a proposal', text: 'Exact scope, evidence, cost, benefits and risks.' },
  { n: '04', title: 'Asks you: Yes or No', text: 'Silence is never approval. One approval covers one action.', key: true },
  { n: '05', title: 'Executes only if approved', text: 'A rejection stops the action and is remembered.' },
  { n: '06', title: 'Verifies and reports', text: 'An independent check, then an audit record with your identity.' },
];

const GUARANTEES = [
  { icon: Fingerprint, title: 'Every approval is specific', text: 'An action ID, the exact payload, a timestamp and your identity. Approving one thing never authorises another.' },
  { icon: OctagonX, title: 'Emergency Stop', text: 'One switch halts all AI runs, approved-action execution and outbound messages until the Founder releases it.' },
  { icon: Lock, title: 'Your company only', text: 'Separate memory, documents and records per company, enforced in the database. Documents are encrypted at rest.' },
  { icon: FileSearch, title: 'Evidence or silence', text: 'Statements carry a pointer to the record they came from. When data is missing the AI CEO says so and tells you how to add it.' },
  { icon: ScrollText, title: 'Tamper-evident audit trail', text: 'Every decision and execution is chained by hash. Admins can verify the chain at any time.' },
  { icon: Mic, title: 'Voice in English and தமிழ்', text: 'Ask by voice where your browser supports it, with a visible listening indicator and an off switch.' },
];

export default function LandingPage() {
  const core = DEPARTMENTS.filter((d) => d.tier === 'core');
  const advanced = DEPARTMENTS.filter((d) => d.tier === 'advanced');
  return (
    <div className="relative min-h-dvh overflow-x-clip">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-ink focus:px-4 focus:py-2 focus:text-bg">
        Skip to main content
      </a>
      <div aria-hidden className="cockpit-grid pointer-events-none absolute inset-x-0 top-0 h-[720px]" />

      <header className="relative mx-auto flex max-w-6xl items-center justify-between gap-4 px-5 py-5 sm:px-8">
        <Brand />
        <nav aria-label="Primary" className="flex items-center gap-1.5 sm:gap-3">
          <a href="#promise" className="hidden rounded-lg px-2 py-1.5 text-sm font-semibold text-ink-2 hover:text-ink md:inline">
            The promise
          </a>
          <a href="#departments" className="hidden rounded-lg px-2 py-1.5 text-sm font-semibold text-ink-2 hover:text-ink md:inline">
            Departments
          </a>
          <a href="#modes" className="hidden rounded-lg px-2 py-1.5 text-sm font-semibold text-ink-2 hover:text-ink md:inline">
            Modes
          </a>
          <LanguageToggle />
          <ThemeToggle />
          <Link href="/login" className={buttonClass('ghost', 'md', 'hidden sm:inline-flex')}>
            <LandingText k="common.signIn" />
          </Link>
          <Link href="/register" className={buttonClass('primary', 'md')}>
            <LandingText k="common.createAccount" />
          </Link>
        </nav>
      </header>

      <main id="main" className="relative">
        {/* ── Hero ── */}
        <section className="mx-auto grid max-w-6xl items-center gap-12 px-5 pb-20 pt-10 sm:px-8 sm:pt-16 lg:grid-cols-[1.15fr_0.85fr] lg:gap-16 lg:pb-28">
          <div>
            <p className="eyebrow mb-5 flex items-center gap-2">
              <span aria-hidden className="inline-block size-1.5 rounded-full bg-accent" />
              Universal AI CEO platform · English &amp; தமிழ்
            </p>
            <h1 className="display text-5xl leading-[1.04] text-ink sm:text-6xl">
              An AI CEO that <span className="relative whitespace-nowrap text-accent-ink">asks before</span> it acts.
            </h1>
            <p className="mt-6 max-w-xl text-lg leading-relaxed text-ink-2">
              Transfinity gives your business a dedicated AI CEO with its own private company memory and sixteen departments. It analyses your records, coordinates the work and
              prepares proposals. <strong className="font-semibold text-ink">Nothing consequential happens without the Founder’s explicit Yes.</strong>
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Link href="/register" className={buttonClass('accent', 'lg')}>
                Register your company
                <ArrowRight aria-hidden className="size-5" />
              </Link>
              <Link href="/login" className={buttonClass('secondary', 'lg')}>
                <LandingText k="common.signIn" />
              </Link>
            </div>
            <p className="mt-5 max-w-lg text-sm text-ink-3">
              For shops, bakeries, manufacturers, e-commerce, agencies and enterprises. Runs with a built-in rules engine — a language model is optional.
            </p>
          </div>

          {/* Illustration of an approval request (decorative; the real one lives in the Approval Center). */}
          <figure className="relative mx-auto w-full max-w-md lg:mx-0" aria-label="Illustration of an approval request">
            <div aria-hidden className="absolute -inset-4 -z-10 rounded-[28px] bg-accent-soft/70 blur-2xl" />
            <div className="card overflow-hidden" aria-hidden>
              <div className="flex items-center justify-between border-b border-line px-5 py-3">
                <span className="eyebrow">Approval request · illustration</span>
                <span className="rounded-full bg-warn-soft px-2 py-0.5 text-xs font-semibold text-warn">Pending</span>
              </div>
              <div className="space-y-4 px-5 py-5">
                <div>
                  <p className="text-xs font-semibold text-ink-3">HR · requested by the AI CEO</p>
                  <p className="display mt-1 text-xl text-ink">Send interview invitations to 4 shortlisted candidates</p>
                </div>
                <dl className="grid grid-cols-3 gap-3 text-sm">
                  {[
                    ['Scope', '4 emails'],
                    ['Cost', '₹0'],
                    ['Risk', 'Low'],
                  ].map(([k, v]) => (
                    <div key={k} className="rounded-lg bg-surface-2 px-3 py-2">
                      <dt className="text-xs text-ink-3">{k}</dt>
                      <dd className="num font-semibold text-ink">{v}</dd>
                    </div>
                  ))}
                </dl>
                <ul className="space-y-1.5 text-sm text-ink-2">
                  <li className="flex gap-2">
                    <Check className="mt-0.5 size-4 shrink-0 text-ok" /> Evidence: screening scores for 10 applicants
                  </li>
                  <li className="flex gap-2">
                    <Check className="mt-0.5 size-4 shrink-0 text-ok" /> Exact message text attached
                  </li>
                </ul>
                <div className="grid grid-cols-2 gap-3 pt-1">
                  <span className="inline-flex h-11 items-center justify-center gap-2 rounded-[10px] bg-ok-solid text-sm font-semibold text-white">
                    <Check className="size-4" /> Yes
                  </span>
                  <span className="inline-flex h-11 items-center justify-center gap-2 rounded-[10px] border border-danger text-sm font-semibold text-danger">
                    <X className="size-4" /> No
                  </span>
                </div>
              </div>
              <div className="border-t border-line bg-surface-2 px-5 py-2.5 text-xs text-ink-3">Nothing is sent until the Founder answers.</div>
            </div>
          </figure>
        </section>

        {/* ── The promise ── */}
        <section id="promise" aria-labelledby="promise-h" className="border-y border-line bg-surface">
          <div className="mx-auto max-w-6xl px-5 py-20 sm:px-8">
            <div className="max-w-2xl">
              <p className="eyebrow mb-3">The Founder-approval promise</p>
              <h2 id="promise-h" className="display text-4xl text-ink">
                It can think on its own. It cannot act on its own.
              </h2>
              <p className="mt-4 text-lg text-ink-2">
                Hiring or rejecting candidates, sending email or WhatsApp, publishing posts, launching ads, spending or refunding money, changing prices or policies — each one is a
                request that waits for your decision.
              </p>
            </div>
            <ol className="mt-12 grid gap-px overflow-hidden rounded-2xl border border-line bg-line sm:grid-cols-2 lg:grid-cols-3">
              {FLOW.map((s) => (
                <li key={s.n} className={`relative px-6 py-6 ${s.key ? 'bg-ink text-bg' : 'bg-surface'}`}>
                  <span className={`num text-sm font-bold ${s.key ? 'text-accent' : 'text-accent-ink'}`}>{s.n}</span>
                  <h3 className={`display mt-2 text-xl ${s.key ? '' : 'text-ink'}`}>{s.title}</h3>
                  <p className={`mt-1.5 text-sm ${s.key ? 'opacity-80' : 'text-ink-2'}`}>{s.text}</p>
                </li>
              ))}
            </ol>
            <ul className="mt-12 grid gap-x-10 gap-y-8 sm:grid-cols-2 lg:grid-cols-3">
              {GUARANTEES.map((g) => (
                <li key={g.title} className="flex gap-4">
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-line bg-surface-2 text-accent-ink">
                    <g.icon aria-hidden className="size-5" />
                  </span>
                  <div>
                    <h3 className="font-semibold text-ink">{g.title}</h3>
                    <p className="mt-1 text-sm text-ink-2">{g.text}</p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* ── Departments ── */}
        <section id="departments" aria-labelledby="dept-h" className="mx-auto max-w-6xl px-5 py-20 sm:px-8">
          <div className="flex flex-wrap items-end justify-between gap-6">
            <div className="max-w-2xl">
              <p className="eyebrow mb-3">Sixteen departments, one chain of command</p>
              <h2 id="dept-h" className="display text-4xl text-ink">
                A full organisation that reports to you.
              </h2>
              <p className="mt-4 text-lg text-ink-2">
                Departments never act on each other directly: requests pass through the AI CEO, and anything consequential lands in your Approval Center.
              </p>
            </div>
            <p className="max-w-xs text-sm text-ink-3">
              Each department page shows the honest status of every feature — <strong className="text-ok">working</strong>, <strong className="text-warn">partial</strong> or{' '}
              <strong className="text-ink-2">planned</strong>.
            </p>
          </div>
          <div className="mt-10 grid gap-8 lg:grid-cols-[1.1fr_0.9fr]">
            <div>
              <h3 className="eyebrow mb-3">Core · shown in Simple Mode</h3>
              <ul className="grid gap-2 sm:grid-cols-2">
                {core.map((d) => (
                  <li key={d.id} className="card flex items-center gap-3 px-4 py-3 !shadow-none">
                    <span aria-hidden className="size-2 rounded-full bg-accent" />
                    <span className="text-sm font-semibold text-ink">{d.name}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <h3 className="eyebrow mb-3">Advanced · added in Advanced Mode</h3>
              <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
                {advanced.map((d) => (
                  <li key={d.id} className="flex items-center gap-3 rounded-[14px] border border-dashed border-line-strong px-4 py-3">
                    <span aria-hidden className="size-2 rounded-full bg-ink-3" />
                    <span className="text-sm font-semibold text-ink">{d.name}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>

        {/* ── Modes ── */}
        <section id="modes" aria-labelledby="modes-h" className="border-y border-line bg-surface">
          <div className="mx-auto max-w-6xl px-5 py-20 sm:px-8">
            <p className="eyebrow mb-3">Two modes, one product</p>
            <h2 id="modes-h" className="display max-w-2xl text-4xl text-ink">
              Simple for a shop. Advanced for an enterprise.
            </h2>
            <div className="mt-10 grid gap-5 md:grid-cols-2">
              <article className="card p-7 !shadow-none">
                <h3 className="display text-2xl text-ink">Simple Mode</h3>
                <p className="mt-2 text-ink-2">A short menu and the nine core departments. Ask a question, read today’s briefing, answer Yes or No.</p>
                <ul className="mt-5 space-y-2 text-sm text-ink-2">
                  {['Dashboard, AI CEO conversation and Approval Center', 'Core departments only', 'Chosen automatically for small teams during onboarding'].map((x) => (
                    <li key={x} className="flex gap-2">
                      <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-ok" />
                      {x}
                    </li>
                  ))}
                </ul>
              </article>
              <article className="card border-ink/60 p-7 !shadow-none">
                <h3 className="display text-2xl text-ink">Advanced Mode</h3>
                <p className="mt-2 text-ink-2">All sixteen departments, integrations, the audit trail and standing permissions with explicit limits.</p>
                <ul className="mt-5 space-y-2 text-sm text-ink-2">
                  {['SEO, e-commerce, strategy, legal, GST & tax, IT, risk', 'Integration catalogue with honest status badges', 'Switch any time in Settings — your data does not change'].map((x) => (
                    <li key={x} className="flex gap-2">
                      <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-ok" />
                      {x}
                    </li>
                  ))}
                </ul>
              </article>
            </div>
          </div>
        </section>

        {/* ── Honest limits + CTA ── */}
        <section aria-labelledby="cta-h" className="mx-auto max-w-6xl px-5 py-20 sm:px-8">
          <div className="grid gap-10 rounded-3xl bg-ink px-7 py-12 text-bg sm:px-12 lg:grid-cols-[1.2fr_0.8fr] lg:items-center">
            <div>
              <h2 id="cta-h" className="display text-4xl">
                Start with a conversation.
              </h2>
              <p className="mt-4 max-w-xl text-lg opacity-80">
                Register your company and the AI CEO will interview you — one question at a time, adapted to your type of business. Your answers go only into your company’s
                private memory.
              </p>
              <div className="mt-8 flex flex-wrap gap-3">
                <Link href="/register" className={buttonClass('accent', 'lg')}>
                  Register your company
                  <ArrowRight aria-hidden className="size-5" />
                </Link>
                <Link href="/login" className="inline-flex h-12 items-center justify-center rounded-xl border border-bg/40 px-6 font-semibold hover:bg-bg/10">
                  I already have an account
                </Link>
              </div>
            </div>
            <div className="rounded-2xl border border-bg/20 p-6">
              <p className="flex items-center gap-2 text-sm font-semibold">
                <ShieldCheck aria-hidden className="size-4 text-accent" /> Said plainly
              </p>
              <ul className="mt-3 space-y-2.5 text-sm opacity-85">
                <li>Without a configured language model the AI CEO answers a fixed set of business questions with its rules engine — and tells you so on every answer.</li>
                <li>Without email or WhatsApp credentials, approved messages go to a local outbox and are marked “simulated”.</li>
                <li>Integrations are labelled working, adapter untested or not implemented. Nothing is presented as live unless it was tested.</li>
              </ul>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-line">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-5 py-8 text-sm text-ink-3 sm:px-8">
          <Brand />
          <p>
            <LandingText k="brand.tagline" />
          </p>
        </div>
      </footer>
    </div>
  );
}
