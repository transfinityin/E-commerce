'use client';

import { useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Check, Circle } from 'lucide-react';
import { api, errorMessage } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { MeResponse } from '@/lib/types';
import { AuthShell } from '@/components/auth-shell';
import { Button, Field, Notice } from '@/components/ui';

const CURRENCIES = ['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD', 'LKR', 'MYR'];

export default function RegisterPage() {
  const router = useRouter();
  const { lang, setLang, t } = useI18n();
  const [companyName, setCompanyName] = useState('');
  const [founderName, setFounderName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [industry, setIndustry] = useState('');
  const [language, setLanguage] = useState<'en' | 'ta'>(lang);
  const [currency, setCurrency] = useState('INR');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rules = useMemo(
    () => [
      { ok: password.length >= 10, label: 'At least 10 characters' },
      { ok: /[a-zA-Z]/.test(password), label: 'Contains a letter' },
      { ok: /[0-9]/.test(password), label: 'Contains a number' },
    ],
    [password],
  );
  const valid = companyName.trim().length >= 2 && founderName.trim().length >= 2 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) && rules.every((r) => r.ok);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    let timezone: string | undefined;
    try {
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      timezone = undefined;
    }
    try {
      await api.post<MeResponse>(
        '/auth/register',
        { companyName: companyName.trim(), founderName: founderName.trim(), email: email.trim(), password, industry: industry.trim() || undefined, language, currency, timezone },
        { noAuthRedirect: true },
      );
      setLang(language);
      router.push('/app/onboarding');
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <AuthShell
      title="Register your company"
      subtitle="You become the Founder — the only person whose Yes can authorise an action."
      footer={
        <p>
          Already registered?{' '}
          <Link href="/login" className="font-semibold text-accent-ink underline underline-offset-2">
            {t('common.signIn')}
          </Link>
        </p>
      }
    >
      <form onSubmit={submit} noValidate className="space-y-5">
        {error ? (
          <div role="alert" data-testid="register-error">
            <Notice tone="danger" title="Registration did not go through">
              {error}
            </Notice>
          </div>
        ) : null}
        <Field label="Company name" htmlFor="companyName" required>
          <input id="companyName" name="companyName" autoComplete="organization" required minLength={2} maxLength={120} autoFocus className="field" value={companyName} onChange={(e) => setCompanyName(e.target.value)} />
        </Field>
        <Field label="Your name" htmlFor="founderName" required>
          <input id="founderName" name="founderName" autoComplete="name" required minLength={2} maxLength={120} className="field" value={founderName} onChange={(e) => setFounderName(e.target.value)} />
        </Field>
        <Field label="Work email" htmlFor="email" required>
          <input id="email" name="email" type="email" autoComplete="email" required className="field" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Field label={t('common.password')} htmlFor="password" required>
          <input id="password" name="password" type="password" autoComplete="new-password" required minLength={10} maxLength={200} aria-describedby="password-rules" className="field" value={password} onChange={(e) => setPassword(e.target.value)} />
          <ul id="password-rules" className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
            {rules.map((r) => (
              <li key={r.label} className={`flex items-center gap-1.5 ${r.ok ? 'text-ok' : 'text-ink-3'}`}>
                {r.ok ? <Check aria-hidden className="size-3.5" /> : <Circle aria-hidden className="size-3.5" />}
                {r.label}
                <span className="sr-only">{r.ok ? ' — met' : ' — not met yet'}</span>
              </li>
            ))}
          </ul>
        </Field>
        <Field label="Industry" htmlFor="industry" help="Optional — the AI CEO will ask more during onboarding.">
          <input id="industry" name="industry" maxLength={120} placeholder="e.g. Clothing boutique, bakery, printing press" className="field" value={industry} onChange={(e) => setIndustry(e.target.value)} />
        </Field>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Conversation language" htmlFor="language">
            <select id="language" name="language" className="field" value={language} onChange={(e) => setLanguage(e.target.value as 'en' | 'ta')}>
              <option value="en">English</option>
              <option value="ta">தமிழ் (Tamil)</option>
            </select>
          </Field>
          <Field label="Currency" htmlFor="currency">
            <select id="currency" name="currency" className="field" value={currency} onChange={(e) => setCurrency(e.target.value)}>
              {CURRENCIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Button type="submit" variant="accent" size="lg" busy={busy} disabled={!valid} className="w-full">
          Create company and start onboarding
        </Button>
        <p className="text-xs text-ink-3">Your answers are stored only in your company’s private memory. You can export or delete all company data in Settings.</p>
      </form>
    </AuthShell>
  );
}
