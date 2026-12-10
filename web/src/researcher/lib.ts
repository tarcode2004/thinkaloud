// Researcher-side API types + helpers (shapes from docs/API.md).
import type { AppBuild, ProtocolRecord, ReadinessReport, Study, StudyLink, StudyStatus, User, Variant } from '@thinkaloud/shared';
import { api, ApiError, setAuthToken } from '../lib/api.ts';

const keepToken = <T extends { token?: string }>(r: T): T => {
  setAuthToken(r.token);
  return r;
};

export type StudySummary = Study & { sessionCount: number; completedCount: number; variantCount: number; lastSessionAt: number | null };
export type LinkWithUrl = StudyLink & { url: string; sessionCount: number };
export interface StudyDetail {
  study: Study;
  protocols: ProtocolRecord[];
  apps: AppBuild[];
  variants: Variant[];
  links: LinkWithUrl[];
  /** Secret link to the moderator console (/m/<token>); null = turned off. */
  moderatorUrl?: string | null;
}

export const rApi = {
  me: () => api.get<{ user: User }>('/api/auth/me'),
  // The token is kept for bearer auth when the API is cross-origin (see lib/api.ts).
  login: (email: string, password: string) => api.post<{ user: User; token?: string }>('/api/auth/login', { email, password }).then(keepToken),
  signup: (name: string, email: string, password: string) => api.post<{ user: User; token?: string }>('/api/auth/signup', { name, email, password }).then(keepToken),
  /** Sign in with a Google ID token (GIS). Links or creates the account; `created` is true for a new one. */
  google: (credential: string) => api.post<{ user: User; token?: string; created: boolean }>('/api/auth/google', { credential }).then(keepToken),
  logout: () => api.post<{ ok: boolean }>('/api/auth/logout').finally(() => setAuthToken(null)),
  studies: () => api.get<{ studies: StudySummary[] }>('/api/studies'),
  createStudy: (body: { name: string; description?: string; template?: 'starter' | 'blank' }) => api.post<{ study: Study }>('/api/studies', body),
  study: (id: string) => api.get<StudyDetail>(`/api/studies/${id}`),
  patchStudy: (id: string, body: { name?: string; description?: string; status?: StudyStatus }) => api.patch<{ study: Study }>(`/api/studies/${id}`, body),
  deleteStudy: (id: string) => api.del(`/api/studies/${id}`),
  readiness: (id: string, probe = true) => api.get<ReadinessReport>(`/api/studies/${id}/readiness${probe ? '' : '?probe=0'}`),
  previewUrl: (id: string, variantId?: string) =>
    api.get<{ url: string }>(`/api/studies/${id}/preview-url${variantId ? `?variantId=${encodeURIComponent(variantId)}` : ''}`),
};

/** True when the server no longer recognises the session (cookie expired, signed out elsewhere). */
export const isSignedOut = (e: unknown) => e instanceof ApiError && e.status === 401 && e.message === 'Not signed in';

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (isSignedOut(e)) return 'You’ve been signed out. Sign in again to continue.';
    // Only an unknown route means "not implemented"; resource 404s carry their own message ("Study not found").
    if (e.status === 404 && (!e.message || e.message === 'Unknown API route' || e.message === 'Not Found')) return 'This feature is not available on the server yet (404).';
    if (e.status === 503) return e.message || 'AI is not configured on the server (missing OpenAI key).';
    const d = e.details;
    if (Array.isArray(d) && d.length) return `${e.message}: ${d.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('; ')}`;
    return e.message || `Request failed (${e.status})`;
  }
  // fetch() rejects with a bare TypeError ("Failed to fetch") when the server can't be reached.
  if (e instanceof TypeError) return 'Can’t reach the server. Check your connection and try again.';
  if (e instanceof Error) return e.message;
  return String(e);
}

export function errorDetails(e: unknown): string[] {
  if (e instanceof ApiError && Array.isArray(e.details)) return e.details.map((x) => (typeof x === 'string' ? x : (x as { message?: string })?.message ?? JSON.stringify(x)));
  return [];
}

export const STATUS_META: Record<StudyStatus, { label: string; tone: 'slate' | 'green' | 'amber' | 'red'; dot: string }> = {
  draft: { label: 'Draft', tone: 'slate', dot: 'bg-tertiary' },
  live: { label: 'Live', tone: 'green', dot: 'bg-sys-green' },
  paused: { label: 'Paused', tone: 'amber', dot: 'bg-sys-orange' },
  closed: { label: 'Closed', tone: 'red', dot: 'bg-sys-red' },
};

export function pct(n: number) {
  return `${Math.round(n * 100)}%`;
}

export function copy(text: string) {
  return navigator.clipboard?.writeText(text).catch(() => {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  });
}

// ── Unsaved work ─────────────────────────────────────────────────────────────
// Editors that save in the background register a flush here, so actions that read the saved state
// on the server (Preview, Go live) can wait for the latest edits instead of racing the debounce.
const pendingSaves = new Set<() => Promise<unknown>>();

export function registerPendingSave(flush: () => Promise<unknown>): () => void {
  pendingSaves.add(flush);
  return () => void pendingSaves.delete(flush);
}

/** Resolves once every registered editor has written its edits (or failed trying). */
export async function flushPendingSaves(): Promise<void> {
  await Promise.allSettled([...pendingSaves].map((f) => f()));
}

/** A same-site path for post-login redirects; anything else (e.g. `//evil.example`) falls back. */
export function safeNextPath(next: string | null | undefined, fallback: string): string {
  return next && /^\/(?![/\\])/.test(next) ? next : fallback;
}
