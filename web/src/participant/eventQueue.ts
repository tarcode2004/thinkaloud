// One ordered event queue for the whole session. Every event gets a monotonic `seq`,
// `t` = ms since session begin (performance.now offset) and the active `stepId`.
// Flushed every 2s and on pagehide (sendBeacon). Server is idempotent on (sessionId, seq).
import type { EventKind, SessionEvent } from '@thinkaloud/shared';
import { ApiError } from '../lib/api.ts';
import { pApi, type SessionAuth } from './api.ts';

/**
 * The server will never accept uploads for this session again: it was withdrawn or ended (410), or
 * the session / its secret is not valid (403, 404). Retrying cannot help.
 */
export const isSessionGone = (e: unknown) => e instanceof ApiError && (e.status === 410 || e.status === 403 || e.status === 404);
/** This one request can never succeed (too large), although the session is fine. */
const isTooLarge = (e: unknown) => e instanceof ApiError && e.status === 413;

// Events that could not be uploaded (the device is offline) are also kept in localStorage, so a reload
// or a closed tab while offline loses nothing: the next page load of this session sends them first
// (uploadStoredEvents, before the resume request). The server ignores events it already has (seq).
const pendingKey = (sessionId: string) => `ta:pending:${sessionId}`;
/** High-volume kinds that are not worth the storage (a few seconds of pointer / gaze samples). */
const NOT_KEPT = new Set<string>(['mouse', 'gaze']);
const KEEP_MAX_EVENTS = 1500;
const KEEP_MAX_CHARS = 1_500_000;
const KEEP_MAX_AGE_MS = 2 * 60 * 60_000;

export function clearStoredEvents(sessionId: string) {
  try {
    localStorage.removeItem(pendingKey(sessionId));
  } catch {
    /* ignore */
  }
}

/** Send what an earlier page of this session could not upload. Throws when the server cannot be reached. */
export async function uploadStoredEvents(auth: SessionAuth): Promise<number> {
  let events: SessionEvent[] = [];
  try {
    const raw = JSON.parse(localStorage.getItem(pendingKey(auth.sessionId)) ?? 'null') as { savedAt?: number; events?: SessionEvent[] } | null;
    if (raw && Array.isArray(raw.events) && Date.now() - Number(raw.savedAt ?? 0) < KEEP_MAX_AGE_MS) events = raw.events;
    else if (raw) clearStoredEvents(auth.sessionId);
  } catch {
    return 0;
  }
  if (!events.length) return 0;
  try {
    for (let i = 0; i < events.length; i += 400) await pApi.events(auth, events.slice(i, i + 400));
  } catch (e) {
    // Unreachable or overloaded: try again on the next load. Refused for good (4xx): nothing more to do with them.
    if (!(e instanceof ApiError) || e.status >= 500 || e.status === 429) throw e;
  }
  clearStoredEvents(auth.sessionId);
  return events.length;
}

export class EventQueue {
  private seq = 0;
  private pending: SessionEvent[] = [];
  private inflight: SessionEvent[] | null = null;
  private batchSize = 500;
  /** The server refuses this session for good (see isSessionGone): nothing is uploaded any more. */
  private gone = false;
  /** The last upload failed (or a copy of the queue is in localStorage): keep that copy up to date. */
  private kept = false;
  /** Session-clock time at `begin` (0, or the time already elapsed when a session is resumed). */
  private offset = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private perfAtBegin: number | null = null;
  private wallAtBegin: number | null = null;
  stepId: string | null = null;
  private auth: SessionAuth;
  private onPageHide = () => this.flushBeacon();
  /** For tests / debugging. */
  readonly log: SessionEvent[] = [];
  private listeners = new Set<(e: SessionEvent) => void>();

  /** `firstSeq`: the first event number to use (a resumed session continues after what is stored). */
  constructor(auth: SessionAuth, firstSeq = 1) {
    this.auth = auth;
    this.seq = Math.max(1, Math.floor(firstSeq)) - 1;
    this.timer = setInterval(() => void this.flush(), 2000);
    window.addEventListener('pagehide', this.onPageHide);
    document.addEventListener('visibilitychange', this.onVis);
  }

  private onVis = () => {
    if (document.visibilityState === 'hidden') this.flushBeacon();
  };

  /**
   * Mark session start (t = 0). Events pushed before begin get t = 0. A resumed session passes the
   * time that has already elapsed, so `t` keeps counting from the original session start.
   */
  begin(wallClock = Date.now(), elapsedMs = 0) {
    this.perfAtBegin = performance.now();
    this.wallAtBegin = wallClock;
    this.offset = Math.max(0, Math.round(elapsedMs));
  }

  get begun() {
    return this.perfAtBegin != null;
  }

  /** Session clock now (ms since begin). */
  now(): number {
    return this.perfAtBegin == null ? 0 : this.offset + Math.max(0, Math.round(performance.now() - this.perfAtBegin));
  }

  /** Convert a wall-clock time (e.g. from the probe) into session clock. */
  fromWall(at: number): number {
    if (this.wallAtBegin == null || this.perfAtBegin == null) return 0;
    // Use performance clock for "now" and correct by wall delta, robust to clock skew within the page.
    const delta = Date.now() - at;
    return Math.max(0, this.now() - delta);
  }

  subscribe(fn: (e: SessionEvent) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  push<D extends Record<string, unknown>>(kind: EventKind, data: D, opts: { at?: number; t?: number; stepId?: string | null } = {}): SessionEvent<D> {
    const at = opts.at ?? Date.now();
    const ev: SessionEvent<D> = {
      seq: ++this.seq,
      kind,
      t: opts.t ?? (opts.at != null ? this.fromWall(opts.at) : this.now()),
      at,
      stepId: opts.stepId !== undefined ? opts.stepId : this.stepId,
      data,
    };
    if (!this.gone) this.pending.push(ev as SessionEvent);
    if (kind !== 'mouse' && kind !== 'gaze') {
      this.log.push(ev as SessionEvent);
      if (this.log.length > 2000) this.log.splice(0, 500);
    }
    for (const l of this.listeners) l(ev as SessionEvent);
    return ev;
  }

  async flush(): Promise<void> {
    if (this.inflight || !this.pending.length || this.gone) return;
    const batch = this.pending.splice(0, this.batchSize);
    this.inflight = batch;
    try {
      await pApi.events(this.auth, batch);
      this.batchSize = 500;
      if (this.kept) {
        this.inflight = null;
        this.keep();
      }
    } catch (e) {
      if (isSessionGone(e)) {
        // Withdrawn, ended or invalid: stop for good instead of retrying every two seconds forever.
        this.stop();
      } else if (isTooLarge(e)) {
        // Too large for one request: send it in smaller pieces; a single event that is too large is dropped.
        if (batch.length > 1) {
          this.batchSize = Math.ceil(batch.length / 2);
          this.pending.unshift(...batch);
        }
      } else {
        // Put back in front, retry on next tick (server dedupes on seq).
        this.pending.unshift(...batch);
        this.inflight = null;
        this.keep();
      }
    } finally {
      this.inflight = null;
    }
  }

  /**
   * Flush everything right now (used before complete). A failed upload is retried with a short
   * pause (not in a tight loop), for up to ~`maxMs`; returns whether everything was delivered.
   */
  async drain(maxMs = 15_000): Promise<boolean> {
    const until = Date.now() + maxMs;
    while (this.pending.length || this.inflight) {
      if (Date.now() > until) return false;
      if (this.inflight) {
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      const before = this.pending.length;
      await this.flush();
      // Nothing went out (offline, server error): wait a moment before trying again.
      if (this.pending.length >= before) await new Promise((r) => setTimeout(r, 700));
    }
    return true;
  }

  /** True once the server has refused the session for good; uploads have stopped. */
  get stopped() {
    return this.gone;
  }

  /** Mirror what is still waiting into localStorage (or remove the copy once everything is delivered). */
  private keep() {
    try {
      const all = [...(this.inflight ?? []), ...this.pending].filter((e) => !NOT_KEPT.has(e.kind));
      if (!all.length || this.gone) {
        this.kept = false;
        return clearStoredEvents(this.auth.sessionId);
      }
      let events = all.slice(-KEEP_MAX_EVENTS);
      let json = JSON.stringify({ savedAt: Date.now(), events });
      while (json.length > KEEP_MAX_CHARS && events.length > 50) {
        events = events.slice(Math.ceil(events.length / 4));
        json = JSON.stringify({ savedAt: Date.now(), events });
      }
      localStorage.setItem(pendingKey(this.auth.sessionId), json);
      this.kept = true;
    } catch {
      /* storage blocked or full: the queue still lives in memory */
    }
  }

  private stop() {
    this.gone = true;
    this.pending = [];
    this.kept = false;
    clearStoredEvents(this.auth.sessionId);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  flushBeacon() {
    const all = [...(this.inflight ?? []), ...this.pending];
    if (!all.length || this.gone) return;
    // sendBeacon payloads are limited (~64KB) – chunk.
    let chunk: SessionEvent[] = [];
    let size = 0;
    const send = () => {
      if (chunk.length) pApi.beaconEvents(this.auth, chunk);
      chunk = [];
      size = 0;
    };
    for (const e of all) {
      const s = JSON.stringify(e).length;
      if (size + s > 55_000) send();
      chunk.push(e);
      size += s;
    }
    send();
    // Offline (or the last upload failed): the beacon will not arrive either — keep a copy for the next page load.
    if (this.kept || navigator.onLine === false) this.keep();
    // Keep them pending as well: if the page survives (visibilitychange), normal flush re-sends idempotently.
  }

  /** Drop everything (withdrawal). */
  discard() {
    this.pending = [];
    this.kept = false;
    clearStoredEvents(this.auth.sessionId);
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    window.removeEventListener('pagehide', this.onPageHide);
    document.removeEventListener('visibilitychange', this.onVis);
  }
}

/** Ordered rrweb chunk uploader (seq per chunk). */
export class RrwebUploader {
  private seq = 0;
  private buf: unknown[] = [];
  private timer: ReturnType<typeof setInterval>;
  private busy = false;
  private gone = false;
  /** `firstSeq`: the first chunk number to use (a resumed session continues after the stored chunks). */
  constructor(private auth: SessionAuth, firstSeq = 1) {
    this.seq = Math.max(1, Math.floor(firstSeq)) - 1;
    this.timer = setInterval(() => void this.flush(), 4000);
  }
  add(events: unknown[]) {
    if (this.gone) return;
    this.buf.push(...events);
    if (this.buf.length > 400) void this.flush();
  }
  async flush() {
    if (this.busy || !this.buf.length) return;
    this.busy = true;
    const events = this.buf.splice(0, this.buf.length);
    const seq = ++this.seq;
    try {
      await pApi.rrweb(this.auth, seq, events);
    } catch (e) {
      if (isSessionGone(e)) {
        // Withdrawn, ended, invalid — or screen recording is not allowed (403): stop uploading.
        this.gone = true;
        this.buf = [];
        clearInterval(this.timer);
      } else if (!isTooLarge(e)) {
        // retry once later with the same seq
        try {
          await new Promise((r) => setTimeout(r, 1500));
          await pApi.rrweb(this.auth, seq, events);
        } catch {
          /* give up on this chunk */
        }
      }
    } finally {
      this.busy = false;
    }
  }
  dispose() {
    clearInterval(this.timer);
  }
}
