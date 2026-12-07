import { useCallback, useEffect, useRef, useState } from "react";
import { getJson, errorMessage, errorStatus, isAbortError } from "./api";
import type { Page } from "./model";

export interface ResourceState<T> {
  data: T | null;
  error: string | null;
  errorStatus: number | null;
  loading: boolean;
  refreshing: boolean;
  at: number | null;
  retry: () => void;
}

interface InternalResource<T> {
  key: string | null;
  data: T | null;
  error: string | null;
  errorStatus: number | null;
  loading: boolean;
  refreshing: boolean;
  at: number | null;
}

export function useResource<T>(
  path: string | null,
  parse: (value: unknown) => T,
  refreshKey: number,
): ResourceState<T> {
  const parseRef = useRef(parse);
  parseRef.current = parse;
  const [retryKey, setRetryKey] = useState(0);
  const [state, setState] = useState<InternalResource<T>>({
    key: null,
    data: null,
    error: null,
    errorStatus: null,
    loading: path !== null,
    refreshing: false,
    at: null,
  });

  useEffect(() => {
    if (path === null) {
      setState({
        key: null,
        data: null,
        error: null,
        errorStatus: null,
        loading: false,
        refreshing: false,
        at: null,
      });
      return;
    }
    let alive = true;
    const controller = new AbortController();
    setState((previous) =>
      previous.key === path
        ? { ...previous, refreshing: true, error: null, errorStatus: null }
        : {
            key: path,
            data: null,
            error: null,
            errorStatus: null,
            loading: true,
            refreshing: false,
            at: null,
          },
    );
    getJson(path, controller.signal).then(
      (payload) => {
        if (!alive) return;
        setState({
          key: path,
          data: parseRef.current(payload),
          error: null,
          errorStatus: null,
          loading: false,
          refreshing: false,
          at: Date.now(),
        });
      },
      (error: unknown) => {
        if (!alive || isAbortError(error)) return;
        setState((previous) => ({
          ...previous,
          key: path,
          error: errorMessage(error),
          errorStatus: errorStatus(error) ?? null,
          loading: false,
          refreshing: false,
        }));
      },
    );
    return () => {
      alive = false;
      controller.abort();
    };
  }, [path, refreshKey, retryKey]);

  const retry = useCallback(() => setRetryKey((value) => value + 1), []);
  const active = state.key === path;
  return {
    data: active ? state.data : null,
    error: active ? state.error : null,
    errorStatus: active ? state.errorStatus : null,
    loading: active ? state.loading : path !== null,
    refreshing: active ? state.refreshing : false,
    at: active ? state.at : null,
    retry,
  };
}

export interface PagedState<T, M = unknown> {
  items: T[];
  nextCursor?: string;
  meta: M | undefined;
  error: string | null;
  loading: boolean;
  loadingMore: boolean;
  refreshing: boolean;
  at: number | null;
  hasMore: boolean;
  loadMore: () => void;
  retry: () => void;
}

interface InternalPage<T, M> {
  key: string | null;
  items: T[];
  nextCursor?: string;
  meta: M | undefined;
  error: string | null;
  loading: boolean;
  loadingMore: boolean;
  refreshing: boolean;
  at: number | null;
}

function pagePath(
  base: string,
  cursor: string | undefined,
  limit = 100,
): string {
  const url = new URL(base, window.location.origin);
  url.searchParams.set("limit", String(limit));
  if (cursor) url.searchParams.set("after", cursor);
  return `${url.pathname}${url.search}`;
}

export function usePaged<T, M = unknown>(
  path: string | null,
  parsePage: (value: unknown) => Page<T, M>,
  merge: (previous: T[], incoming: T[]) => T[],
  refreshKey: number,
): PagedState<T, M> {
  const parseRef = useRef(parsePage);
  parseRef.current = parsePage;
  const mergeRef = useRef(merge);
  mergeRef.current = merge;
  const inFlight = useRef(false);
  const [retryKey, setRetryKey] = useState(0);
  const [state, setState] = useState<InternalPage<T, M>>({
    key: null,
    items: [],
    nextCursor: undefined,
    meta: undefined,
    error: null,
    loading: path !== null,
    loadingMore: false,
    refreshing: false,
    at: null,
  });

  useEffect(() => {
    if (path === null) {
      inFlight.current = false;
      setState({
        key: null,
        items: [],
        nextCursor: undefined,
        meta: undefined,
        error: null,
        loading: false,
        loadingMore: false,
        refreshing: false,
        at: null,
      });
      return;
    }
    inFlight.current = false;
    let alive = true;
    const controller = new AbortController();
    setState((previous) =>
      previous.key === path
        ? { ...previous, refreshing: true, error: null }
        : {
            key: path,
            items: [],
            nextCursor: undefined,
            meta: undefined,
            error: null,
            loading: true,
            loadingMore: false,
            refreshing: false,
            at: null,
          },
    );
    getJson(pagePath(path, undefined), controller.signal).then(
      (payload) => {
        if (!alive) return;
        const page = parseRef.current(payload);
        setState((previous) => {
          const items =
            previous.key === path
              ? mergeRef.current(previous.items, page.items)
              : page.items;
          return {
            key: path,
            items,
            nextCursor: page.nextCursor,
            meta: page.meta,
            error: null,
            loading: false,
            loadingMore: false,
            refreshing: false,
            at: Date.now(),
          };
        });
      },
      (error: unknown) => {
        if (!alive || isAbortError(error)) return;
        setState((previous) => ({
          ...previous,
          key: path,
          error: errorMessage(error),
          loading: false,
          loadingMore: false,
          refreshing: false,
        }));
      },
    );
    return () => {
      alive = false;
      controller.abort();
    };
  }, [path, refreshKey, retryKey]);

  const loadMore = useCallback(() => {
    if (path === null || inFlight.current) return;
    const cursor = state.nextCursor;
    if (!cursor) return;
    inFlight.current = true;
    setState((previous) => ({ ...previous, loadingMore: true }));
    const controller = new AbortController();
    getJson(pagePath(path, cursor), controller.signal).then(
      (payload) => {
        inFlight.current = false;
        const page = parseRef.current(payload);
        setState((previous) => {
          if (previous.key !== path) return previous;
          return {
            ...previous,
            items: mergeRef.current(previous.items, page.items),
            nextCursor: page.nextCursor,
            meta: page.meta ?? previous.meta,
            loadingMore: false,
            error: null,
            at: Date.now(),
          };
        });
      },
      (error: unknown) => {
        inFlight.current = false;
        if (isAbortError(error)) return;
        setState((previous) => ({
          ...previous,
          loadingMore: false,
          error: errorMessage(error),
        }));
      },
    );
  }, [path, state.nextCursor]);

  const retry = useCallback(() => setRetryKey((value) => value + 1), []);
  const active = state.key === path;
  return {
    items: active ? state.items : [],
    nextCursor: active ? state.nextCursor : undefined,
    meta: active ? state.meta : undefined,
    error: active ? state.error : null,
    loading: active ? state.loading : path !== null,
    loadingMore: active ? state.loadingMore : false,
    refreshing: active ? state.refreshing : false,
    at: active ? state.at : null,
    hasMore: active && state.nextCursor !== undefined,
    loadMore,
    retry,
  };
}

export function usePolling(
  tick: () => void,
  intervalMs: number,
  enabled = true,
): void {
  const tickRef = useRef(tick);
  tickRef.current = tick;
  useEffect(() => {
    if (!enabled) return;
    const run = () => {
      if (!document.hidden) tickRef.current();
    };
    const timer = window.setInterval(run, intervalMs);
    const onVisibility = () => {
      if (!document.hidden) tickRef.current();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs, enabled]);
}

export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function useOnline(): boolean {
  const [online, setOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );
  useEffect(() => {
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);
  return online;
}
