'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  Bell,
  Boxes,
  Compass,
  Contact,
  Cpu,
  Crown,
  FileChartColumn,
  Headset,
  LayoutDashboard,
  LayoutGrid,
  Library,
  LogOut,
  Megaphone,
  Menu as MenuIcon,
  MessageSquareText,
  OctagonX,
  Plug,
  Receipt,
  Scale,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  ShoppingCart,
  Telescope,
  TrendingUp,
  Users,
  Wallet,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { DepartmentId } from '@transfinity/shared/client';
import { api } from '@/lib/api';
import { cx, initials } from '@/lib/format';
import { useI18n, type DictKey } from '@/lib/i18n';
import { useSession } from '@/lib/session';
import { Brand, BrandMark } from './brand';
import { LanguageToggle, ThemeToggle } from './prefs';
import { Badge, IconButton, Menu } from './ui';

export const DEPARTMENT_ICONS: Record<DepartmentId, LucideIcon> = {
  ceo: Crown,
  hr: Users,
  finance: Wallet,
  sales: TrendingUp,
  crm: Contact,
  marketing: Megaphone,
  seo: Search,
  ecommerce: ShoppingCart,
  operations: Boxes,
  research: Telescope,
  strategy: Compass,
  legal: Scale,
  tax: Receipt,
  support: Headset,
  it: Cpu,
  risk: ShieldAlert,
};

interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  badge?: number;
  muted?: boolean;
  exact?: boolean;
  testId?: string;
}

function isActive(pathname: string, item: NavItem): boolean {
  return item.exact ? pathname === item.href : pathname === item.href || pathname.startsWith(`${item.href}/`);
}

function NavLink({ item, pathname, onNavigate }: { item: NavItem; pathname: string; onNavigate?: () => void }) {
  const active = isActive(pathname, item);
  return (
    <Link
      href={item.href}
      onClick={onNavigate}
      aria-current={active ? 'page' : undefined}
      data-testid={item.testId}
      className={cx(
        'group relative flex min-h-10 items-center gap-3 rounded-[10px] px-3 text-sm font-semibold transition-colors',
        active ? 'bg-ink text-bg' : item.muted ? 'text-ink-3 hover:bg-sunken hover:text-ink' : 'text-ink-2 hover:bg-sunken hover:text-ink',
      )}
    >
      <item.icon aria-hidden className={cx('size-[18px] shrink-0', active ? 'text-accent' : '')} />
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      {item.badge ? (
        <span className={cx('num min-w-5 rounded-full px-1.5 text-center text-xs font-bold leading-5', active ? 'bg-accent text-on-accent' : 'bg-accent-soft text-accent-ink')}>
          {item.badge > 99 ? '99+' : item.badge}
          <span className="sr-only"> waiting</span>
        </span>
      ) : null}
    </Link>
  );
}

function useNav() {
  const { t } = useI18n();
  const { company, departments, isManager, pendingApprovals, unread } = useSession();
  const simple = company.ui_mode === 'simple';

  return useMemo(() => {
    const command: NavItem[] = [{ href: '/app', label: t('nav.dashboard'), icon: LayoutDashboard, exact: true, testId: 'nav-dashboard' }];
    if (isManager) {
      command.push({ href: '/app/ceo', label: t('nav.ceo'), icon: MessageSquareText, testId: 'nav-ceo' });
      command.push({ href: '/app/approvals', label: t('nav.approvals'), icon: ShieldCheck, badge: pendingApprovals, testId: 'nav-approvals' });
    }
    command.push({ href: '/app/notifications', label: t('nav.notifications'), icon: Bell, badge: unread, testId: 'nav-notifications' });

    const depts: NavItem[] = departments
      .filter((d) => d.enabled && (!simple || d.tier === 'core'))
      .map((d) => ({ href: `/app/departments/${d.id}`, label: d.short, icon: DEPARTMENT_ICONS[d.id] ?? LayoutGrid, muted: !d.installed, testId: `nav-dept-${d.id}` }));

    const knowledge: NavItem[] = [];
    if (isManager) {
      knowledge.push({ href: '/app/reports', label: t('nav.reports'), icon: FileChartColumn, testId: 'nav-reports' });
      knowledge.push({ href: '/app/memory', label: t('nav.memory'), icon: Library, testId: 'nav-memory' });
    }
    const system: NavItem[] = [];
    if (isManager && !simple) system.push({ href: '/app/integrations', label: t('nav.integrations'), icon: Plug, testId: 'nav-integrations' });
    system.push({ href: '/app/settings', label: t('nav.settings'), icon: Settings, testId: 'nav-settings' });
    return { command, depts, knowledge, system, simple };
  }, [t, departments, isManager, pendingApprovals, unread, simple]);
}

function SidebarContent({ pathname, onNavigate }: { pathname: string; onNavigate?: () => void }) {
  const { t } = useI18n();
  const { company } = useSession();
  const nav = useNav();
  const group = (label: string, items: NavItem[], extra?: ReactNode) =>
    items.length === 0 ? null : (
      <div>
        <div className="mb-1.5 flex items-center justify-between px-3">
          <h2 className="eyebrow">{label}</h2>
          {extra}
        </div>
        <ul className="space-y-0.5">
          {items.map((item) => (
            <li key={item.href}>
              <NavLink item={item} pathname={pathname} onNavigate={onNavigate} />
            </li>
          ))}
        </ul>
      </div>
    );
  return (
    <>
      <div className="px-3 pb-4">
        <div className="rounded-xl border border-line bg-surface-2 px-3 py-2.5">
          <p className="truncate text-sm font-semibold text-ink" title={company.name}>
            {company.name}
          </p>
          <p className="mt-0.5 flex items-center gap-1.5 text-xs text-ink-3">
            <span aria-hidden className={cx('size-1.5 rounded-full', company.emergency_stop ? 'bg-danger-solid' : 'bg-ok-solid')} />
            <span data-testid="mode-label">{nav.simple ? t('mode.simple') : t('mode.advanced')}</span>
          </p>
        </div>
      </div>
      <div className="flex-1 space-y-6 overflow-y-auto px-3 pb-6">
        {group(t('nav.command'), nav.command)}
        {group(
          t('nav.departments'),
          nav.depts,
          <Link href="/app/departments" onClick={onNavigate} className="rounded text-xs font-semibold text-accent-ink hover:underline">
            {t('nav.allDepartments')}
          </Link>,
        )}
        {group(t('nav.knowledge'), nav.knowledge)}
        {group(t('nav.system'), nav.system)}
      </div>
    </>
  );
}

function UserMenu() {
  const { t } = useI18n();
  const { user } = useSession();
  const router = useRouter();
  const signOut = async () => {
    await api.post('/auth/logout', undefined, { noAuthRedirect: true }).catch(() => undefined);
    router.push('/login');
  };
  return (
    <Menu
      label={`Account menu for ${user.name}`}
      trigger={
        <>
          <span aria-hidden className="flex size-8 items-center justify-center rounded-full bg-ink text-xs font-bold text-bg">
            {initials(user.name)}
          </span>
          <span className="hidden max-w-32 truncate text-left md:block">{user.name}</span>
        </>
      }
      header={
        <div>
          <p className="truncate text-sm font-semibold text-ink">{user.name}</p>
          <p className="truncate text-xs text-ink-3">{user.email}</p>
          <Badge tone="accent" className="mt-1.5">
            {t(`role.${user.role}` as DictKey)}
          </Badge>
        </div>
      }
      items={[
        { key: 'settings', label: t('nav.settings'), icon: <Settings aria-hidden className="size-4 text-ink-3" />, href: '/app/settings' },
        ...(user.isPlatformAdmin ? [{ key: 'admin', label: t('nav.admin'), icon: <ShieldCheck aria-hidden className="size-4 text-ink-3" />, href: '/admin' }] : []),
        { key: 'signout', label: t('common.signOut'), icon: <LogOut aria-hidden className="size-4" />, onSelect: () => void signOut() },
      ]}
    />
  );
}

/** The authenticated frame: sidebar (drawer on small screens), top bar, bottom navigation on phones. */
export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { t } = useI18n();
  const { company, isAdmin, isManager, unread, pendingApprovals } = useSession();
  const [drawer, setDrawer] = useState(false);

  const onboardingDone = company.onboarding_status === 'completed';
  const onOnboarding = pathname.startsWith('/app/onboarding');
  // Founders and admins who have not finished the interview are taken to it first.
  const mustOnboard = !onboardingDone && isAdmin && !onOnboarding && !pathname.startsWith('/app/settings');

  useEffect(() => {
    if (mustOnboard) router.replace('/app/onboarding');
  }, [mustOnboard, router]);

  useEffect(() => {
    setDrawer(false);
  }, [pathname]);

  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawer(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawer]);

  const focusMode = onOnboarding && !onboardingDone;

  const bottom: NavItem[] = [
    { href: '/app', label: t('nav.home'), icon: LayoutDashboard, exact: true },
    ...(isManager
      ? [
          { href: '/app/ceo', label: t('nav.ceo'), icon: MessageSquareText },
          { href: '/app/approvals', label: t('approvals.yes') + ' / ' + t('approvals.no'), icon: ShieldCheck, badge: pendingApprovals },
        ]
      : [{ href: '/app/departments', label: t('nav.departments'), icon: LayoutGrid }]),
    { href: '/app/notifications', label: t('nav.notifications'), icon: Bell, badge: unread },
  ];

  return (
    <div className="min-h-dvh">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[90] focus:rounded-lg focus:bg-ink focus:px-4 focus:py-2 focus:text-bg">
        {t('nav.skip')}
      </a>

      {/* Desktop sidebar */}
      {focusMode ? null : (
        <aside data-app-chrome className="fixed inset-y-0 left-0 z-30 hidden w-64 flex-col border-r border-line bg-surface lg:flex">
          <div className="flex h-16 shrink-0 items-center px-5">
            <Brand href="/app" />
          </div>
          <nav aria-label="Main" className="flex min-h-0 flex-1 flex-col pt-2">
            <SidebarContent pathname={pathname} />
          </nav>
        </aside>
      )}

      {/* Mobile drawer */}
      {drawer && !focusMode ? (
        <div data-app-chrome className="fixed inset-0 z-[60] lg:hidden">
          <div className="anim-fade absolute inset-0 bg-black/45" onClick={() => setDrawer(false)} aria-hidden />
          <div role="dialog" aria-modal="true" aria-label={t('nav.menu')} className="anim-pop absolute inset-y-0 left-0 flex w-[19rem] max-w-[88vw] flex-col border-r border-line bg-surface shadow-pop">
            <div className="flex h-16 shrink-0 items-center justify-between px-5">
              <Brand href="/app" />
              <IconButton label={t('common.close')} onClick={() => setDrawer(false)} autoFocus>
                <X aria-hidden className="size-5" />
              </IconButton>
            </div>
            <nav aria-label="Main" className="flex min-h-0 flex-1 flex-col pt-2">
              <SidebarContent pathname={pathname} onNavigate={() => setDrawer(false)} />
            </nav>
          </div>
        </div>
      ) : null}

      <div className={cx('flex min-h-dvh flex-col', focusMode ? '' : 'lg:pl-64')}>
        <header data-app-chrome className="sticky top-0 z-20 border-b border-line bg-bg/85 backdrop-blur-md">
          <div className="flex h-16 items-center gap-2 px-4 sm:px-6 lg:px-8">
            {focusMode ? (
              <Brand href="/app/onboarding" />
            ) : (
              <>
                <IconButton label={t('nav.menu')} className="lg:hidden" onClick={() => setDrawer(true)} aria-expanded={drawer} data-testid="open-menu">
                  <MenuIcon aria-hidden className="size-5" />
                </IconButton>
                <Link href="/app" className="lg:hidden" aria-label="Dashboard">
                  <BrandMark className="size-8" />
                </Link>
              </>
            )}
            <div className="flex-1" />
            {company.emergency_stop ? (
              <Link href="/app/settings?tab=emergency" data-testid="estop-chip" className="hidden items-center gap-1.5 rounded-full bg-danger-solid px-3 py-1.5 text-xs font-bold text-white sm:inline-flex">
                <OctagonX aria-hidden className="size-4" />
                {t('emergency.active')}
              </Link>
            ) : null}
            <LanguageToggle />
            <ThemeToggle />
            {focusMode ? null : (
              <Link
                href="/app/notifications"
                aria-label={unread ? `${t('nav.notifications')}: ${unread} unread` : t('nav.notifications')}
                className="relative hidden size-9 items-center justify-center rounded-lg text-ink-2 hover:bg-sunken hover:text-ink sm:inline-flex"
              >
                <Bell aria-hidden className="size-[18px]" />
                {unread ? (
                  <span data-testid="unread-badge" className="num absolute -right-0.5 -top-0.5 min-w-[18px] rounded-full bg-accent px-1 text-center text-[11px] font-bold leading-[18px] text-on-accent">
                    {unread > 99 ? '99+' : unread}
                  </span>
                ) : null}
              </Link>
            )}
            <UserMenu />
          </div>
        </header>

        {company.emergency_stop ? (
          <div role="status" data-testid="estop-banner" className="no-print flex flex-wrap items-center gap-x-3 gap-y-1 bg-danger-solid px-4 py-2.5 text-sm text-white sm:px-6 lg:px-8">
            <OctagonX aria-hidden className="size-5 shrink-0" />
            <p className="min-w-0 flex-1">
              <strong className="font-bold">{t('emergency.active')}.</strong> {t('emergency.detail')}
              {company.emergency_stop_reason ? <span className="opacity-90"> — {company.emergency_stop_reason}</span> : null}
            </p>
            <Link href="/app/settings?tab=emergency" className="rounded-md font-bold underline underline-offset-2">
              {t('emergency.manage')}
            </Link>
          </div>
        ) : null}
        {company.deletion_requested_at ? (
          <div role="status" className="no-print bg-warn-soft px-4 py-2.5 text-sm text-warn sm:px-6 lg:px-8">
            <strong className="font-bold">Company deletion is scheduled.</strong>{' '}
            <Link href="/app/settings?tab=data" className="font-bold underline underline-offset-2">
              Review or cancel in Settings
            </Link>
          </div>
        ) : null}
        {!onboardingDone && !isAdmin ? (
          <div role="status" className="no-print bg-info-soft px-4 py-2.5 text-sm text-info sm:px-6 lg:px-8">
            Company onboarding is not finished yet. The Founder or an admin completes it; some answers will be limited until then.
          </div>
        ) : null}

        <main id="main" data-app-main tabIndex={-1} className={cx('mx-auto w-full flex-1 px-4 pb-28 pt-6 focus:outline-none sm:px-6 sm:pt-8 lg:px-8 lg:pb-12', focusMode ? 'max-w-3xl' : 'max-w-[84rem]')}>
          {mustOnboard ? null : children}
        </main>
      </div>

      {/* Phone bottom navigation */}
      {focusMode ? null : (
        <nav data-app-chrome aria-label="Quick navigation" className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden">
          <ul className="mx-auto grid max-w-lg" style={{ gridTemplateColumns: `repeat(${bottom.length + 1}, minmax(0, 1fr))` }}>
            {bottom.map((item) => {
              const active = isActive(pathname, item);
              return (
                <li key={item.href}>
                  <Link href={item.href} aria-current={active ? 'page' : undefined} className={cx('relative flex h-16 flex-col items-center justify-center gap-1 text-[11px] font-semibold', active ? 'text-ink' : 'text-ink-3')}>
                    {active ? <span aria-hidden className="absolute inset-x-5 top-0 h-0.5 rounded-full bg-accent" /> : null}
                    <span className="relative">
                      <item.icon aria-hidden className="size-5" />
                      {item.badge ? (
                        <span className="num absolute -right-2.5 -top-1.5 min-w-4 rounded-full bg-accent px-1 text-center text-[10px] font-bold leading-4 text-on-accent">
                          {item.badge > 9 ? '9+' : item.badge}
                        </span>
                      ) : null}
                    </span>
                    <span className="max-w-full truncate px-1">{item.label}</span>
                  </Link>
                </li>
              );
            })}
            <li>
              <button type="button" onClick={() => setDrawer(true)} className="flex h-16 w-full flex-col items-center justify-center gap-1 text-[11px] font-semibold text-ink-3">
                <MenuIcon aria-hidden className="size-5" />
                {t('nav.more')}
              </button>
            </li>
          </ul>
        </nav>
      )}
    </div>
  );
}
