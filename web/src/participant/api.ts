// Participant API client (public, session-secret authenticated). See docs/API.md "Participant API".
import type { ModeratedLiveState, ModeratorCommand, PublicLinkInfo, RealtimeProvider, RealtimeTokenResponse, ResumeSessionResponse, SessionEvent, StartSessionRequest, StartSessionResponse } from '@thinkaloud/shared';
import { api, apiIsCrossOrigin, apiUrl } from '../lib/api.ts';

export interface SessionAuth {
  sessionId: string;
  secret: string;
}

const h = (a: SessionAuth) => ({ 'X-Session-Secret': a.secret });
const base = (a: SessionAuth) => `/api/p/sessions/${encodeURIComponent(a.sessionId)}`;

export const pApi = {
  link: (token: string) => api.get<PublicLinkInfo>(`/api/p/links/${encodeURIComponent(token)}`),
  start: (token: string, body: StartSessionRequest) => api.post<StartSessionResponse>(`/api/p/links/${encodeURIComponent(token)}/sessions`, body),
  /** Exchange a personal continue link (`?resume=`) for the session it belongs to. */
  resumeLink: (token: string) => api.get<{ sessionId: string; secret: string; linkToken: string }>(`/api/p/resume-links/${encodeURIComponent(token)}`),
  begin: (a: SessionAuth) => api.post<{ startedAt: number }>(`${base(a)}/begin`, {}, h(a)),
  /** Where a session this browser already started stands (reload / reopened tab). 409 / 410: it cannot be continued. */
  resume: (a: SessionAuth) => api.get<ResumeSessionResponse>(`${base(a)}/resume`, h(a)),
  events: (a: SessionAuth, events: SessionEvent[]) => api.post<{ ok: boolean; accepted: number }>(`${base(a)}/events`, { events }, h(a)),
  rrweb: (a: SessionAuth, seq: number, events: unknown[]) => api.post<{ ok: boolean }>(`${base(a)}/rrweb?seq=${seq}`, { events }, h(a)),
  audio: async (a: SessionAuth, seq: number, track: string, blob: Blob) => {
    const res = await fetch(apiUrl(`${base(a)}/audio?seq=${seq}&track=${track}`), {
      method: 'POST',
      headers: { ...h(a), 'Content-Type': 'audio/webm' },
      body: blob,
      keepalive: blob.size < 60_000,
    });
    if (!res.ok) throw new Error(`audio upload ${res.status}`);
  },
  realtimeToken: (a: SessionAuth, provider?: RealtimeProvider) => api.post<RealtimeTokenResponse>(`${base(a)}/realtime-token`, provider ? { provider } : {}, h(a)),
  /** Moderated sessions: report the page's state, pick up the moderator's commands (`ack`: the last one carried out). */
  sync: (a: SessionAuth, state: ModeratedLiveState, ack: number) => api.post<{ commands: { id: number; command: ModeratorCommand }[] }>(`${base(a)}/sync`, { state, ack }, h(a)),
  complete: (a: SessionAuth, status: 'completed' | 'abandoned', endedEarly = false) =>
    api.post<{ ok: boolean; redirectUrl: string | null }>(`${base(a)}/complete`, { status, ...(endedEarly ? { endedEarly: true } : {}) }, h(a)),
  withdraw: (a: SessionAuth) => api.post<{ ok: boolean }>(`${base(a)}/withdraw`, {}, h(a)),
  /** For pagehide: sendBeacon with ?secret= (no custom headers possible). */
  beaconEvents: (a: SessionAuth, events: SessionEvent[]) => {
    const url = apiUrl(`${base(a)}/events?secret=${encodeURIComponent(a.secret)}`);
    // Cross-origin beacons must use a CORS-safelisted type (no preflight); the server parses it as JSON.
    const blob = new Blob([JSON.stringify({ events })], { type: apiIsCrossOrigin() ? 'text/plain' : 'application/json' });
    try {
      return navigator.sendBeacon(url, blob);
    } catch {
      return false;
    }
  },
};
