import Link from 'next/link';

/** Wordmark: a continuous loop (the "transfinite") crossed by one decisive stroke — the Founder's Yes/No. */
export function BrandMark({ className = 'size-8' }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="9" fill="var(--ink)" />
      <path
        d="M6.5 16c0-2.6 1.9-4.6 4.4-4.6 4.6 0 5.6 9.2 10.2 9.2 2.5 0 4.4-2 4.4-4.6s-1.9-4.6-4.4-4.6c-4.6 0-5.6 9.2-10.2 9.2-2.5 0-4.4-2-4.4-4.6Z"
        fill="none"
        stroke="var(--bg)"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <circle cx="16" cy="16" r="2.3" fill="var(--accent)" />
    </svg>
  );
}

export function Brand({ href = '/', compact = false }: { href?: string; compact?: boolean }) {
  return (
    <Link href={href} className="inline-flex items-center gap-2.5 rounded-lg" aria-label="Transfinity Business AI — home">
      <BrandMark />
      {compact ? null : (
        <span className="leading-none">
          <span className="display block text-[1.0625rem] tracking-tight text-ink">Transfinity</span>
          <span className="eyebrow mt-0.5 block !tracking-[0.18em]">Business AI</span>
        </span>
      )}
    </Link>
  );
}
