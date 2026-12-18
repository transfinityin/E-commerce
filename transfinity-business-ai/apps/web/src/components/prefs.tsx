'use client';

import { Languages, Monitor, Moon, Sun } from 'lucide-react';
import { useI18n } from '@/lib/i18n';
import { useTheme, type ThemeChoice } from '@/lib/theme';
import { Menu } from './ui';

/** English / தமிழ் switch for navigation and common labels. */
export function LanguageToggle() {
  const { lang, setLang, t } = useI18n();
  return (
    <div role="group" aria-label={t('common.language')} className="inline-flex items-center rounded-lg border border-line-strong bg-surface p-0.5">
      <Languages aria-hidden className="mx-1.5 size-4 text-ink-3" />
      {(
        [
          ['en', 'English', 'EN'],
          ['ta', 'தமிழ்', 'த'],
        ] as const
      ).map(([code, full, short]) => (
        <button
          key={code}
          type="button"
          lang={code}
          aria-pressed={lang === code}
          aria-label={full}
          title={full}
          onClick={() => setLang(code)}
          className={`min-h-7 rounded-md px-2 text-xs font-bold transition-colors ${lang === code ? 'bg-ink text-bg' : 'text-ink-2 hover:text-ink'}`}
        >
          <span className="sm:hidden">{short}</span>
          <span className="hidden sm:inline">{full}</span>
        </button>
      ))}
    </div>
  );
}

export function ThemeToggle() {
  const { choice, resolved, setChoice } = useTheme();
  const { t } = useI18n();
  const Icon = choice === 'system' ? Monitor : resolved === 'dark' ? Moon : Sun;
  const opts: { key: ThemeChoice; label: string; icon: typeof Sun }[] = [
    { key: 'system', label: t('theme.system'), icon: Monitor },
    { key: 'light', label: t('theme.light'), icon: Sun },
    { key: 'dark', label: t('theme.dark'), icon: Moon },
  ];
  return (
    <Menu
      label={`${t('common.theme')}: ${t(`theme.${choice}`)}`}
      trigger={<Icon aria-hidden className="size-[18px]" />}
      items={opts.map((o) => ({
        key: o.key,
        label: (
          <span className="flex w-full items-center justify-between gap-4">
            {o.label}
            {choice === o.key ? <span className="text-xs font-bold text-accent-ink">✓</span> : null}
          </span>
        ),
        icon: <o.icon aria-hidden className="size-4 text-ink-3" />,
        onSelect: () => setChoice(o.key),
      }))}
    />
  );
}
