'use client';

import { Suspense, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Clock } from 'lucide-react';
import { api, ApiError, errorMessage, safeNext } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { MeResponse } from '@/lib/types';
import { AuthShell } from '@/components/auth-shell';
import { Button, Field, Notice } from '@/components/ui';

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const next = params.get('next');
  const { t } = useI18n();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; locked: boolean } | null>(null);

  // Already signed in? Go straight to the app.
  useEffect(() => {
    api
      .get<MeResponse>('/auth/me', { noAuthRedirect: true })
      .then((me) => {
        if (me.mfaRequired) router.replace(`/login/verify${next ? `?next=${encodeURIComponent(next)}` : ''}`);
        else router.replace(me.company ? safeNext(next) : '/admin');
      })
      .catch(() => undefined);
  }, [router, next]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<MeResponse>('/auth/login', { email: email.trim(), password }, { noAuthRedirect: true });
      if (res.mfaRequired) router.push(`/login/verify${next ? `?next=${encodeURIComponent(next)}` : ''}`);
      else router.push(res.company ? safeNext(next) : '/admin');
    } catch (err) {
      const locked = err instanceof ApiError && (err.code === 'account_locked' || err.code === 'rate_limited' || err.status === 429);
      setError({ message: errorMessage(err), locked });
      setBusy(false);
    }
  };

  return (
    <AuthShell
      title="Sign in"
      subtitle="Welcome back. Your AI CEO has been keeping notes."
      footer={
        <p>
          New here?{' '}
          <Link href="/register" className="font-semibold text-accent-ink underline underline-offset-2">
            Register your company
          </Link>
        </p>
      }
    >
      <form onSubmit={submit} noValidate className="space-y-5" aria-describedby={error ? 'login-error' : undefined}>
        {error ? (
          error.locked ? (
            <div id="login-error" role="alert" data-testid="login-locked">
              <Notice tone="warn" title="Sign-in is temporarily locked">
                <span className="flex items-start gap-2">
                  <Clock aria-hidden className="mt-0.5 size-4 shrink-0" />
                  <span>{error.message} This protects the account from password guessing.</span>
                </span>
              </Notice>
            </div>
          ) : (
            <div id="login-error" role="alert" data-testid="login-error">
              <Notice tone="danger" title={error.message}>
                Check the email address and password and try again. After several wrong attempts the account is locked for a few minutes.
              </Notice>
            </div>
          )
        ) : null}
        <Field label={t('common.email')} htmlFor="email" required>
          <input id="email" name="email" type="email" autoComplete="username" required autoFocus className="field" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Field label={t('common.password')} htmlFor="password" required>
          <input id="password" name="password" type="password" autoComplete="current-password" required className="field" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Button type="submit" variant="primary" size="lg" busy={busy} disabled={!email || !password} className="w-full">
          {t('common.signIn')}
        </Button>
      </form>
    </AuthShell>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  );
}
