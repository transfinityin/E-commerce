'use client';

import { useEffect, type ReactNode } from 'react';
import Link from 'next/link';
import { AppShell } from '@/components/app-shell';
import { BrandMark } from '@/components/brand';
import { Button, ErrorState, Spinner, buttonClass } from '@/components/ui';
import { api } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { SessionProvider, useSession } from '@/lib/session';

/** Until the user picks a UI language on this device, follow the company's language. */
function LanguageSync() {
  const { company } = useSession();
  const { chosen, lang, setLang } = useI18n();
  useEffect(() => {
    if (!chosen && company.language !== lang && (company.language === 'en' || company.language === 'ta')) setLang(company.language);
  }, [chosen, company.language, lang, setLang]);
  return null;
}

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <SessionProvider
      fallback={(state, retry) => (
        <div className="flex min-h-dvh flex-col items-center justify-center gap-5 px-6">
          <BrandMark className="size-12" />
          {state.status === 'loading' ? <Spinner label="Opening your workspace" /> : null}
          {state.status === 'error' ? <ErrorState error={state.error} onRetry={retry} title="Your workspace could not be opened" /> : null}
          {state.status === 'no-company' ? (
            <div className="max-w-md text-center">
              <p className="font-semibold text-ink">This account is not attached to a company.</p>
              <p className="mt-1 text-sm text-ink-2">Platform administrator accounts use the administrator dashboard.</p>
              <div className="mt-4 flex justify-center gap-2">
                {state.user.isPlatformAdmin ? (
                  <Link href="/admin" className={buttonClass('primary')}>
                    Open the administrator dashboard
                  </Link>
                ) : null}
                <Button
                  onClick={async () => {
                    await api.post('/auth/logout', undefined, { noAuthRedirect: true }).catch(() => undefined);
                    window.location.assign('/login');
                  }}
                >
                  Sign out
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      )}
    >
      <LanguageSync />
      <AppShell>{children}</AppShell>
    </SessionProvider>
  );
}
