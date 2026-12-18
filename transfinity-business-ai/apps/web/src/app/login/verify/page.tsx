'use client';

import { Suspense, useState, type FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { ShieldCheck } from 'lucide-react';
import { api, errorMessage, safeNext } from '@/lib/api';
import type { MeResponse } from '@/lib/types';
import { AuthShell } from '@/components/auth-shell';
import { Button, Field, Notice } from '@/components/ui';

function VerifyForm() {
  const router = useRouter();
  const params = useSearchParams();
  const next = params.get('next');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<MeResponse & { ok: boolean }>('/auth/mfa/verify', { code: code.replace(/\s+/g, '') }, { noAuthRedirect: true });
      router.push(res.company ? safeNext(next) : '/admin');
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  const signOut = async () => {
    await api.post('/auth/logout', undefined, { noAuthRedirect: true }).catch(() => undefined);
    router.push('/login');
  };

  return (
    <AuthShell
      title="Two-step verification"
      subtitle="Enter the 6-digit code from your authenticator app, or one of your recovery codes."
      footer={
        <button type="button" onClick={signOut} className="font-semibold text-accent-ink underline underline-offset-2">
          Sign in with a different account
        </button>
      }
    >
      <form onSubmit={submit} noValidate className="space-y-5">
        {error ? (
          <div role="alert">
            <Notice tone="danger" title={error}>
              Codes change every 30 seconds. If your session expired, sign in again.
            </Notice>
          </div>
        ) : null}
        <Field label="Verification code" htmlFor="code" required help="A recovery code works once and is then used up.">
          <input
            id="code"
            name="code"
            inputMode="text"
            autoComplete="one-time-code"
            autoFocus
            required
            minLength={6}
            maxLength={12}
            className="field num text-center text-2xl tracking-[0.3em]"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </Field>
        <Button type="submit" variant="primary" size="lg" busy={busy} disabled={code.replace(/\s+/g, '').length < 6} className="w-full" icon={<ShieldCheck aria-hidden className="size-5" />}>
          Verify and continue
        </Button>
      </form>
    </AuthShell>
  );
}

export default function VerifyPage() {
  return (
    <Suspense fallback={null}>
      <VerifyForm />
    </Suspense>
  );
}
