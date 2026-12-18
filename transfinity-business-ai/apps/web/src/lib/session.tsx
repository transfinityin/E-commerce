'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ROLE_SETS, type Role } from '@transfinity/shared/client';
import { api, ApiError } from './api';
import type { CompanySummary, DepartmentInfo, MeResponse, SessionUser } from './types';

interface SessionValue {
  user: SessionUser;
  company: CompanySummary;
  /** Re-read the session and company (after settings changes, onboarding, Emergency Stop…). */
  refresh: () => Promise<void>;
  can: (roles: Role[] | undefined) => boolean;
  isFounder: boolean;
  isAdmin: boolean;
  isManager: boolean;
  departments: DepartmentInfo[];
  reloadDepartments: () => Promise<void>;
  /** Live counters shown as badges in the navigation. */
  unread: number;
  pendingApprovals: number;
  refreshCounts: () => void;
  /** Subscribe to realtime events (SSE). Returns an unsubscribe function. */
  onLive: (handler: (type: string, data: Record<string, unknown>) => void) => () => void;
  liveConnected: boolean;
}

const SessionContext = createContext<SessionValue | null>(null);

export function useSession(): SessionValue {
  const v = useContext(SessionContext);
  if (!v) throw new Error('useSession must be used inside the authenticated app');
  return v;
}

type LoadState = { status: 'loading' } | { status: 'error'; error: ApiError } | { status: 'no-company'; user: SessionUser } | { status: 'ready'; user: SessionUser; company: CompanySummary };

const LIVE_EVENTS = ['notification', 'approval.updated', 'company.updated', 'message.delivered'];

export function SessionProvider({ children, fallback }: { children: ReactNode; fallback: (state: Exclude<LoadState, { status: 'ready' }>, retry: () => void) => ReactNode }) {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [departments, setDepartments] = useState<DepartmentInfo[]>([]);
  const [unread, setUnread] = useState(0);
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const [liveConnected, setLiveConnected] = useState(false);
  const handlers = useRef(new Set<(type: string, data: Record<string, unknown>) => void>());

  const refresh = useCallback(async () => {
    try {
      const me = await api.get<MeResponse>('/auth/me');
      if (me.mfaRequired) {
        window.location.assign(`/login/verify?next=${encodeURIComponent(window.location.pathname)}`);
        return;
      }
      if (!me.company) setState({ status: 'no-company', user: me.user });
      else setState({ status: 'ready', user: me.user, company: me.company });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return; // the api client is already redirecting to /login
      setState((prev) => (prev.status === 'ready' ? prev : { status: 'error', error: err instanceof ApiError ? err : new ApiError(0, 'unknown', 'Could not load your session') }));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const ready = state.status === 'ready';
  const role = ready ? state.user.role : null;

  const reloadDepartments = useCallback(async () => {
    try {
      setDepartments(await api.get<DepartmentInfo[]>('/departments'));
    } catch {
      /* the department pages show their own error state */
    }
  }, []);

  const refreshCounts = useCallback(() => {
    api
      .get<{ unread: number }>('/notifications', { query: { unread: 'true', limit: 1 } })
      .then((r) => setUnread(r.unread ?? 0))
      .catch(() => undefined);
    if (role && ROLE_SETS.managers.includes(role)) {
      api
        .get<{ counts: Record<string, number> }>('/approvals', { query: { status: 'pending', limit: 1 } })
        .then((r) => setPendingApprovals(r.counts?.pending ?? 0))
        .catch(() => undefined);
    }
  }, [role]);

  useEffect(() => {
    if (!ready) return;
    void reloadDepartments();
    refreshCounts();
  }, [ready, reloadDepartments, refreshCounts]);

  // Realtime: one EventSource per signed-in tab. The browser reconnects by itself.
  useEffect(() => {
    if (!ready || typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/v1/events', { withCredentials: true });
    const dispatch = (type: string) => (e: MessageEvent) => {
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(e.data);
      } catch {
        /* ignore malformed payloads */
      }
      if (type === 'notification' || type === 'approval.updated') refreshCounts();
      if (type === 'company.updated') void refresh();
      handlers.current.forEach((h) => h(type, data));
    };
    es.addEventListener('ready', () => setLiveConnected(true));
    es.onerror = () => setLiveConnected(false);
    es.onopen = () => setLiveConnected(true);
    for (const type of LIVE_EVENTS) es.addEventListener(type, dispatch(type) as EventListener);
    return () => {
      es.close();
      setLiveConnected(false);
    };
  }, [ready, refresh, refreshCounts]);

  // Fallback polling (also covers browsers / proxies where the stream is not available).
  useEffect(() => {
    if (!ready) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') refreshCounts();
    }, 60_000);
    return () => window.clearInterval(id);
  }, [ready, refreshCounts]);

  const onLive = useCallback((handler: (type: string, data: Record<string, unknown>) => void) => {
    handlers.current.add(handler);
    return () => {
      handlers.current.delete(handler);
    };
  }, []);

  const value = useMemo<SessionValue | null>(() => {
    if (state.status !== 'ready') return null;
    const r = state.user.role;
    return {
      user: state.user,
      company: state.company,
      refresh,
      can: (roles) => !roles || roles.length === 0 || roles.includes(r),
      isFounder: r === 'founder',
      isAdmin: ROLE_SETS.admins.includes(r),
      isManager: ROLE_SETS.managers.includes(r),
      departments,
      reloadDepartments,
      unread,
      pendingApprovals,
      refreshCounts,
      onLive,
      liveConnected,
    };
  }, [state, refresh, departments, reloadDepartments, unread, pendingApprovals, refreshCounts, onLive, liveConnected]);

  if (!value) return <>{fallback(state as Exclude<LoadState, { status: 'ready' }>, () => void refresh())}</>;
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}
