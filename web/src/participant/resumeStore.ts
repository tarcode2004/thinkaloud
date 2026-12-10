// What this browser remembers about a participant session it started, so a reload, an accidental
// navigation or a reopened tab continues the SAME session instead of starting a new one.
//
// Only the session id, its secret and the last step are kept (localStorage, keyed by the study link
// token) — never in the URL. Everything else (protocol, step order, answers, task results) comes from
// the server's resume endpoint, which also refuses ended, withdrawn and expired sessions.
// localStorage rather than sessionStorage: a tab that crashed or was closed by accident can be
// reopened. The record is dropped when the session ends, is withdrawn, or has been idle for 24 hours.

export interface StoredSession {
  v: 1;
  sessionId: string;
  secret: string;
  /** Last activity (ms): refreshed while the session runs. */
  savedAt: number;
  /** Last step the runner entered (-1 intro). The server's own record wins when it is further along. */
  stepIndex: number;
}

export const RESUME_WINDOW_MS = 24 * 60 * 60_000;
const key = (token: string) => `ta:session:${token}`;

export function loadStoredSession(token: string, now = Date.now()): StoredSession | null {
  try {
    const raw = localStorage.getItem(key(token));
    if (!raw) return null;
    const s = JSON.parse(raw) as Partial<StoredSession>;
    if (s.v !== 1 || typeof s.sessionId !== 'string' || typeof s.secret !== 'string' || typeof s.savedAt !== 'number' || now - s.savedAt > RESUME_WINDOW_MS) {
      localStorage.removeItem(key(token));
      return null;
    }
    return { v: 1, sessionId: s.sessionId, secret: s.secret, savedAt: s.savedAt, stepIndex: Number.isInteger(s.stepIndex) ? (s.stepIndex as number) : -1 };
  } catch {
    return null; // storage blocked: every load starts fresh, as before
  }
}

export function saveStoredSession(token: string, s: Pick<StoredSession, 'sessionId' | 'secret' | 'stepIndex'>) {
  try {
    localStorage.setItem(key(token), JSON.stringify({ v: 1, ...s, savedAt: Date.now() } satisfies StoredSession));
  } catch {
    /* storage blocked or full: the session still runs, it just cannot be resumed */
  }
}

export function clearStoredSession(token: string, sessionId?: string) {
  try {
    if (sessionId) {
      const cur = JSON.parse(localStorage.getItem(key(token)) ?? 'null') as Partial<StoredSession> | null;
      if (cur && cur.sessionId !== sessionId) return; // a newer session of this link: keep it
    }
    localStorage.removeItem(key(token));
  } catch {
    /* ignore */
  }
}
