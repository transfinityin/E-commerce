'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type QueryValue } from './api';
import { useToast } from './toast';

export interface QueryState<T> {
  data: T | undefined;
  error: ApiError | null;
  /** First load (no data yet). */
  loading: boolean;
  /** Any request in flight, including background reloads. */
  fetching: boolean;
  reload: () => Promise<void>;
  setData: (updater: T | ((prev: T | undefined) => T | undefined)) => void;
}

/**
 * GET a resource and keep it in state. Pass `null` as the path to skip the request.
 * Stale responses (a newer request was started) are ignored.
 */
export function useQuery<T>(path: string | null, query?: Record<string, QueryValue>): QueryState<T> {
  const [data, setDataState] = useState<T | undefined>(undefined);
  const [error, setError] = useState<ApiError | null>(null);
  const [fetching, setFetching] = useState<boolean>(Boolean(path));
  const key = path ? `${path}?${JSON.stringify(query ?? {})}` : null;
  const ticket = useRef(0);
  const queryRef = useRef(query);
  queryRef.current = query;
  const lastKey = useRef<string | null>(null);

  const load = useCallback(async () => {
    if (!path) {
      setFetching(false);
      return;
    }
    const mine = ++ticket.current;
    setFetching(true);
    try {
      const res = await api.get<T>(path, { query: queryRef.current });
      if (mine !== ticket.current) return;
      setDataState(res);
      setError(null);
    } catch (err) {
      if (mine !== ticket.current) return;
      setError(err instanceof ApiError ? err : new ApiError(0, 'unknown', (err as Error)?.message ?? 'Request failed'));
    } finally {
      if (mine === ticket.current) setFetching(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    if (lastKey.current !== key) {
      // A different resource: never show the previous resource's rows under the new heading.
      lastKey.current = key;
      setDataState(undefined);
      setError(null);
    }
    void load();
    return () => {
      ticket.current++;
    };
  }, [key, load]);

  const setData = useCallback((updater: T | ((prev: T | undefined) => T | undefined)) => {
    setDataState((prev) => (typeof updater === 'function' ? (updater as (p: T | undefined) => T | undefined)(prev) : updater));
  }, []);

  return { data, error, loading: fetching && data === undefined && !error, fetching, reload: load, setData };
}

/**
 * Run a mutation with a busy flag; failures are shown as a toast with the server's message.
 * Returns the result, or `undefined` when it failed.
 */
export function useAction(): { busy: boolean; run: <T>(fn: () => Promise<T>, opts?: { success?: string; errorTitle?: string }) => Promise<T | undefined> } {
  const [count, setCount] = useState(0);
  const toast = useToast();
  const run = useCallback(
    async <T,>(fn: () => Promise<T>, opts?: { success?: string; errorTitle?: string }): Promise<T | undefined> => {
      setCount((n) => n + 1);
      try {
        const res = await fn();
        if (opts?.success) toast.success(opts.success);
        return res;
      } catch (err) {
        toast.error(err, opts?.errorTitle);
        return undefined;
      } finally {
        setCount((n) => n - 1);
      }
    },
    [toast],
  );
  return { busy: count > 0, run };
}

export function useLocalStorage<T extends string>(key: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(initial);
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(key);
      if (stored !== null) setValue(stored as T);
    } catch {
      /* ignore */
    }
  }, [key]);
  const set = useCallback(
    (v: T) => {
      setValue(v);
      try {
        window.localStorage.setItem(key, v);
      } catch {
        /* ignore */
      }
    },
    [key],
  );
  return [value, set];
}

export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return v;
}
