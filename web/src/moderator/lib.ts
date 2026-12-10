// Moderator console: API calls, polling and small formatters. Everything is keyed by the study's
// secret moderator token (/m/<token>); there is no sign-in.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ModeratorCommand, ModeratorOverview, ModeratorSessionDetail, ModeratorSessionSummary, TaskOutcome } from '@thinkaloud/shared';
import { api, ApiError } from '../lib/api.ts';

const enc = encodeURIComponent;

export const modApi = {
  overview: (token: string) => api.get<ModeratorOverview>(`/api/m/${enc(token)}`),
  session: (token: string, sid: string) => api.get<ModeratorSessionDetail>(`/api/m/${enc(token)}/sessions/${enc(sid)}`),
  command: (token: string, sid: string, command: ModeratorCommand) => api.post<{ ok: true; id: number }>(`/api/m/${enc(token)}/sessions/${enc(sid)}/commands`, { command }),
};

/** A polled value plus the local time it arrived (to turn the server's `now` into a clock offset). */
export type Stamped<T> = T & { receivedAt: number };

/**
 * Poll `load` every `intervalMs` while the tab is visible. The last good value is kept when a request
 * fails (`failing` turns true instead); a 404 stops polling for good (`gone`).
 */
export function usePoll<T extends object>(load: () => Promise<T>, intervalMs: number, key: string) {
  const [data, setData] = useState<Stamped<T> | null>(null);
  const [failing, setFailing] = useState(false);
  const [gone, setGone] = useState(false);
  const loadRef = useRef(load);
  loadRef.current = load;
  const kickRef = useRef<() => void>(() => {});

  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    let inFlight = false;
    let again = false;
    let stopped = false;
    let failures = 0;
    setData(null);
    setFailing(false);
    setGone(false);

    const tick = async () => {
      window.clearTimeout(timer);
      if (!alive || stopped || document.hidden) return;
      if (inFlight) {
        again = true;
        return;
      }
      inFlight = true;
      try {
        const d = await loadRef.current();
        if (!alive) return;
        failures = 0;
        setFailing(false);
        setData({ ...d, receivedAt: Date.now() });
      } catch (e) {
        if (!alive) return;
        if (e instanceof ApiError && e.status === 404) {
          stopped = true;
          setGone(true);
        } else if (++failures >= 2) setFailing(true);
      } finally {
        inFlight = false;
      }
      if (!alive || stopped) return;
      if (again) {
        again = false;
        void tick();
      } else timer = window.setTimeout(tick, intervalMs);
    };
    const onVisible = () => {
      if (!document.hidden) void tick();
    };
    kickRef.current = () => void tick();
    document.addEventListener('visibilitychange', onVisible);
    void tick();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [key, intervalMs]);

  /** Fetch now (e.g. right after sending a command). */
  const refresh = useCallback(() => kickRef.current(), []);
  return { data, failing, gone, refresh };
}

/** Re-render every `ms` while the tab is visible; returns local Date.now(). */
export function useTick(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

/** m:ss (or h:mm:ss) from milliseconds. */
export function clock(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export const isEnded = (s: ModeratorSessionSummary) => s.endedAt != null || s.status === 'completed' || s.status === 'abandoned' || s.status === 'withdrawn';

export const OUTCOME_LABEL: Record<TaskOutcome, string> = {
  success: 'Completed',
  partial: 'Partly',
  failure: 'Not completed',
  abandoned: 'Gave up / skipped',
  timeout: 'Time ran out',
};

export function copyText(text: string) {
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  };
  if (navigator.clipboard) return navigator.clipboard.writeText(text).catch(fallback);
  fallback();
  return Promise.resolve();
}

/** Page chrome for a secret-link page: tab title and no indexing. */
export function usePageMeta(title: string) {
  useEffect(() => {
    const prev = document.title;
    document.title = title;
    return () => {
      document.title = prev;
    };
  }, [title]);
  useEffect(() => {
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex';
    document.head.appendChild(meta);
    return () => meta.remove();
  }, []);
}
