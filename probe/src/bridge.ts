// postMessage bridge to the ThinkAloud wrapper (window.parent).
import type { EventKind, HostToProbe, ProbeToHost } from '@thinkaloud/shared';
import { now } from './util.ts';

type Outgoing = ProbeToHost extends infer M ? (M extends { source: string } ? Omit<M, 'source'> : never) : never;
export type ProbeEvent = { kind: EventKind; at: number; data: Record<string, unknown> };

/**
 * Framed by something that is not another probed page. A same-origin parent that already runs the
 * probe means we are an iframe *inside* the app under test: the wrapper never listens to us there
 * (it only accepts messages from its own iframe), so stay dormant instead of posting heartbeats
 * into the app's own `message` handlers. rrweb records same-origin child frames from the top probe.
 */
export const embedded = (() => {
  try {
    if (!window.parent || window.parent === window) return false;
  } catch {
    return false;
  }
  try {
    if ((window.parent as Window & { __THINKALOUD_PROBE__?: string }).__THINKALOUD_PROBE__) return false;
  } catch {
    /* cross-origin parent: the wrapper (or another site, see the origin policy below) */
  }
  return true;
})();

// ── Origin policy ────────────────────────────────────────────────────────────
// The probe hands page content (clicks, text, a DOM recording) to whoever frames the page and obeys
// its commands, so on sites that install the snippet the framing page must be the ThinkAloud wrapper.
// Trusted wrapper origins: the origin the snippet was loaded from (<script src="https://thinkaloud…/probe.js">)
// plus any listed in data-ta-origin="https://a https://b". When neither is known (the app host injects
// a same-origin tag without the attribute) every parent is accepted, as before.
const LOOPBACK_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

const allowedOrigins: string[] | null = (() => {
  try {
    const script = document.currentScript as HTMLScriptElement | null;
    if (!script) return null;
    const out: string[] = [];
    for (const o of (script.getAttribute('data-ta-origin') || '').split(/[\s,]+/)) {
      if (!o) continue;
      try {
        out.push(new URL(o).origin);
      } catch {
        /* ignore a malformed entry */
      }
    }
    if (script.src) {
      const own = new URL(script.src, window.location.href).origin;
      if (own !== window.location.origin) out.push(own);
    }
    return out.length ? out : null;
  } catch {
    return null;
  }
})();

/** May this origin act as the wrapper? Loopback is always allowed (local development of the platform). */
function originAllowed(origin: string): boolean {
  if (!allowedOrigins) return true;
  return allowedOrigins.indexOf(origin) >= 0 || LOOPBACK_RE.test(origin);
}

/** Parent origin where the browser exposes it (Chromium, Safari); undefined in Firefox. */
const parentOrigin: string | undefined = (() => {
  try {
    return window.location.ancestorOrigins?.[0] || undefined;
  } catch {
    return undefined;
  }
})();

/** Known up front that the framing page is not a trusted wrapper: send nothing at all. */
const muted = !!allowedOrigins && parentOrigin !== undefined && !originAllowed(parentOrigin);
/** Origin of the wrapper once verified; later posts go only there. */
let pinnedOrigin: string | undefined = allowedOrigins && parentOrigin && !muted ? parentOrigin : undefined;

export function post(msg: Outgoing) {
  if (!embedded || muted) return;
  // The DOM recording is the sensitive stream: never broadcast it to an unverified parent.
  if (allowedOrigins && !pinnedOrigin && msg.type === 'rrweb') return;
  try {
    window.parent.postMessage({ source: 'thinkaloud-probe', ...msg }, pinnedOrigin ?? '*');
  } catch {
    /* data not cloneable, or parent gone */
  }
}

let queue: ProbeEvent[] = [];
export const state = { paused: false };

export function emit(kind: EventKind, data: Record<string, unknown>, at = now()) {
  if (state.paused || !embedded || muted) return;
  queue.push({ kind, at, data });
  if (queue.length > 500) flush();
}

export function flush() {
  if (!queue.length) return;
  const events = queue;
  queue = [];
  post({ type: 'events', events });
}

export function onHostMessage(handler: (msg: HostToProbe) => void) {
  window.addEventListener('message', (e: MessageEvent) => {
    try {
      if (e.source !== window.parent) return;
      const d = e.data as HostToProbe | undefined;
      if (!d || typeof d !== 'object' || d.source !== 'thinkaloud-host') return;
      if (!originAllowed(e.origin)) return; // framed by a page that is not the wrapper
      if (allowedOrigins && !pinnedOrigin) pinnedOrigin = e.origin;
      handler(d);
    } catch {
      /* never throw into the app */
    }
  });
}
