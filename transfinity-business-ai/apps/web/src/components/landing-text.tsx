'use client';

import { useI18n, type DictKey } from '@/lib/i18n';

/** Dictionary text inside otherwise static (server-rendered) pages. */
export function LandingText({ k }: { k: DictKey }) {
  const { t } = useI18n();
  return <>{t(k)}</>;
}
