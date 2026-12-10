// Behavioural capture: navigation, clicks (dead/rage), fields, scroll, focus,
// errors, console errors, network errors, visibility, mouse samples.
import { emit, post, state } from './bridge.ts';
import { describe, isSensitiveField, resolveTarget } from './describe.ts';
import { collapse, currentPath, now, safe, stripQuery, throttle } from './util.ts';

const on = (target: EventTarget, type: string, fn: (e: any) => void, opts: AddEventListenerOptions = { capture: true, passive: true }) =>
  target.addEventListener(type, safe(fn), opts);

// ── DOM / URL change tracking (dead-click detection) ────────────────────────
let mutationCount = 0;
let urlChangeCount = 0;

const MO_OPTS: MutationObserverInit = { subtree: true, childList: true, attributes: true, characterData: true };
let mo: MutationObserver | undefined;
let observedRoots: WeakSet<Node> | undefined;

function observeMutations() {
  try {
    mo = new MutationObserver((records) => {
      mutationCount += records.length;
    });
    observedRoots = new WeakSet();
    mo.observe(document.documentElement, MO_OPTS);
  } catch {
    /* ignore */
  }
}

/**
 * The document observer does not see inside shadow roots, so a click that only changes a web
 * component's shadow DOM would look dead. Start watching the (open) shadow roots on the click's
 * path; this runs in the capture phase, before the component's own handlers mutate anything.
 */
function observeShadowRoots(path: EventTarget[]) {
  if (!mo || !observedRoots || typeof ShadowRoot === 'undefined') return;
  for (let i = 0; i < path.length && i < 60; i++) {
    const n = path[i];
    if (n instanceof ShadowRoot && !observedRoots.has(n)) {
      observedRoots.add(n);
      mo.observe(n, MO_OPTS);
    }
  }
}

// ── Navigation ──────────────────────────────────────────────────────────────
let lastPath = '';

function navigated(kind: 'load' | 'push' | 'replace' | 'pop' | 'hash') {
  const path = currentPath();
  if (kind !== 'load' && path === lastPath) return;
  const from = lastPath || undefined;
  if (kind === 'pop' && from && from.split('#')[0] === path.split('#')[0]) kind = 'hash';
  lastPath = path;
  urlChangeCount++;
  const at = now();
  // Apps usually update document.title just after the route renders: read it a little later.
  const send = safe(() => emit('app.navigate', { path, from, title: collapse(document.title, 200), kind }, at));
  if (kind === 'load') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', send, { once: true });
    else send();
  } else setTimeout(send, 300);
}

function patchHistory() {
  for (const method of ['pushState', 'replaceState'] as const) {
    const orig = history[method];
    if (typeof orig !== 'function') continue;
    history[method] = function (this: History, ...args: Parameters<History['pushState']>) {
      const r = orig.apply(this, args);
      safe(navigated)(method === 'pushState' ? 'push' : 'replace');
      return r;
    } as History['pushState'];
  }
  on(window, 'popstate', () => navigated('pop'));
  on(window, 'hashchange', () => navigated('hash'));
}

// ── Clicks ──────────────────────────────────────────────────────────────────
const RAGE_WINDOW = 700;
const RAGE_RADIUS = 30;
let recentClicks: { x: number; y: number; at: number }[] = [];
let rageReported = false;

function clickHandler(e: MouseEvent) {
  if (state.paused) return;
  // Inside open shadow roots e.target is retargeted to the host: take the real innermost element.
  const path = e.composedPath?.() ?? [];
  const inner = path[0] ?? e.target;
  const target = inner instanceof Element ? inner : (inner as Node | null)?.parentElement;
  if (!target) return;
  if (path.length) observeShadowRoots(path);
  const { el, interactive } = resolveTarget(target);
  const desc = describe(el, interactive);
  const data = {
    x: Math.round(e.clientX),
    y: Math.round(e.clientY),
    pageX: Math.round(e.clientX + window.scrollX),
    pageY: Math.round(e.clientY + window.scrollY),
    vw: window.innerWidth,
    vh: window.innerHeight,
    path: currentPath(),
    el: desc,
    // Watched selectors (host 'watch' message) the clicked element is, or is inside.
    ...(watchList.length ? { watch: watchedBy(target) } : {}),
  };
  emit('app.click', data);

  // Rage clicks: ≥3 clicks within 700ms within 30px.
  const t = now();
  recentClicks = recentClicks.filter((c) => t - c.at <= RAGE_WINDOW);
  const first = recentClicks[0];
  if (first && Math.hypot(first.x - data.x, first.y - data.y) > RAGE_RADIUS) {
    recentClicks = [];
    rageReported = false;
  }
  if (!recentClicks.length) rageReported = false;
  recentClicks.push({ x: data.x, y: data.y, at: t });
  if (recentClicks.length >= 3 && !rageReported) {
    rageReported = true;
    emit('app.rage_click', { ...data, count: recentClicks.length });
  }

  // Dead clicks: nothing happens (no DOM change, no navigation) after the click — within ~500ms on
  // a non-interactive target, within ~1s on something that looks clickable (a "button" that does
  // nothing). Form controls change state without DOM mutations, so they are never dead.
  if (!isSelectingText() && !(interactive && FORM_CONTROL_RE.test(el.tagName)) && !(interactive && el.closest('label,summary,[contenteditable="true"]'))) {
    const m0 = mutationCount;
    const u0 = urlChangeCount;
    setTimeout(
      safe(() => {
        if (mutationCount === m0 && urlChangeCount === u0 && document.visibilityState === 'visible') emit('app.dead_click', { ...data, ...(interactive ? { interactive: true } : {}) });
      }),
      interactive ? 1000 : 500,
    );
  }
}

const FORM_CONTROL_RE = /^(INPUT|SELECT|TEXTAREA|OPTION|LABEL|SUMMARY|VIDEO|AUDIO)$/;

function isSelectingText(): boolean {
  try {
    const s = window.getSelection();
    return !!s && !s.isCollapsed && s.toString().length > 0;
  } catch {
    return false;
  }
}

// ── Fields (never values) ───────────────────────────────────────────────────
const FIELD_RE = /^(INPUT|TEXTAREA|SELECT)$/;
const pendingInput = new WeakMap<Element, ReturnType<typeof setTimeout>>();

function fieldData(el: Element) {
  const i = el as HTMLInputElement;
  const isChoice = el.tagName === 'SELECT' || i.type === 'checkbox' || i.type === 'radio';
  const len = isChoice ? undefined : typeof i.value === 'string' ? i.value.length : undefined;
  return { el: describe(el, true), fieldType: el.tagName === 'INPUT' ? (i.type || 'text').toLowerCase() : el.tagName.toLowerCase(), length: len, path: currentPath() };
}

function fieldTarget(e: Event): Element | null {
  const t = (e.composedPath?.()[0] ?? e.target) as Element | null;
  if (!t || !(t instanceof Element)) return null;
  if (FIELD_RE.test(t.tagName)) return t;
  if ((t as HTMLElement).isContentEditable) return t;
  return null;
}

function inputHandler(e: Event) {
  const el = fieldTarget(e);
  if (!el || isSensitiveField(el)) return;
  // One event per field per burst of typing (trailing 1s debounce), so we get final length.
  const prev = pendingInput.get(el);
  if (prev) clearTimeout(prev);
  pendingInput.set(
    el,
    setTimeout(
      safe(() => {
        pendingInput.delete(el);
        const d = fieldData(el);
        if ((el as HTMLElement).isContentEditable && !FIELD_RE.test(el.tagName)) d.length = (el.textContent || '').length;
        emit('app.input', d);
      }),
      1000,
    ),
  );
}

function changeHandler(e: Event) {
  const el = fieldTarget(e);
  if (!el || isSensitiveField(el)) return;
  emit('app.change', fieldData(el));
}

let lastFocused: Element | null = null;
function focusHandler(e: FocusEvent) {
  const t = e.target;
  if (!(t instanceof Element) || t === lastFocused) return;
  lastFocused = t;
  emit('app.focus', { el: describe(t), path: currentPath() });
}

// ── Scroll ──────────────────────────────────────────────────────────────────
function scrollState() {
  const de = document.documentElement;
  return {
    scrollX: Math.round(window.scrollX),
    scrollY: Math.round(window.scrollY),
    vw: window.innerWidth,
    vh: window.innerHeight,
    docW: Math.max(de.scrollWidth, document.body?.scrollWidth || 0),
    docH: Math.max(de.scrollHeight, document.body?.scrollHeight || 0),
  };
}

const sendScrollState = throttle(safe(() => post({ type: 'scroll_state', ...scrollState() })), 150);
const emitWindowScroll = throttle(
  safe(() => {
    const s = scrollState();
    emit('app.scroll', { ...s, path: currentPath(), depth: s.docH ? Math.min(1, (s.scrollY + s.vh) / s.docH) : 1 });
  }),
  1000,
);
const elementScrolls = new WeakMap<Element, () => void>();

function scrollHandler(e: Event) {
  const t = e.target;
  if (t === document || t === window || t === document.documentElement || t === document.body) {
    sendScrollState();
    emitWindowScroll();
    return;
  }
  if (!(t instanceof Element)) return;
  let fn = elementScrolls.get(t);
  if (!fn) {
    fn = throttle(
      safe(() => emit('app.scroll', { el: describe(t), scrollX: Math.round(t.scrollLeft), scrollY: Math.round(t.scrollTop), path: currentPath() })),
      1000,
    );
    elementScrolls.set(t, fn);
  }
  fn();
}

// ── Errors ──────────────────────────────────────────────────────────────────
let errorCount = 0;
const errorBudget = () => ++errorCount <= 200; // never flood the host

function errorHandler(e: ErrorEvent | Event) {
  if (!errorBudget()) return;
  const target = e.target as Element | null;
  if (target && target !== (window as unknown) && target instanceof Element) {
    // Resource failed to load (<img>, <script>, <link>).
    const src = target.getAttribute('src') || target.getAttribute('href') || '';
    // data:/blob: sources would put the whole payload in the event.
    const url = /^\s*(data|blob):/i.test(src) ? src.trim().split(':')[0] + ':' : collapse(stripQuery(src), 300);
    emit('app.network_error', { kind: 'resource', tag: target.tagName.toLowerCase(), url, status: 0, path: currentPath() });
    return;
  }
  const ee = e as ErrorEvent;
  setTimeout(safe(() => checkBlank(true)), 300);
  emit('app.error', {
    message: collapse(ee.message || String(ee.error || 'Error'), 500),
    stack: ee.error?.stack ? String(ee.error.stack).slice(0, 2000) : undefined,
    source: ee.filename ? stripQuery(ee.filename) : undefined,
    line: ee.lineno,
    col: ee.colno,
    path: currentPath(),
  });
}

function rejectionHandler(e: PromiseRejectionEvent) {
  if (!errorBudget()) return;
  const r = e.reason;
  emit('app.error', {
    message: collapse('Unhandled promise rejection: ' + (r?.message ?? String(r)), 500),
    stack: r?.stack ? String(r.stack).slice(0, 2000) : undefined,
    path: currentPath(),
  });
}

/** console.error arguments can be huge (stores, DOM-backed objects): cap the work, not just the output. */
function stringifyArg(a: unknown): string {
  if (a instanceof Error) return a.message;
  if (typeof a === 'string') return a.length > 600 ? a.slice(0, 600) : a;
  if (a === null || typeof a !== 'object') return String(a);
  if (typeof Node !== 'undefined' && a instanceof Node) return `<${a.nodeName.toLowerCase()}>`;
  try {
    let budget = 200;
    const json = JSON.stringify(a, (_k, v) => {
      if (--budget < 0) throw new Error('too large');
      return typeof v === 'string' && v.length > 300 ? v.slice(0, 300) : v;
    });
    return json ?? String(a);
  } catch {
    return Object.prototype.toString.call(a);
  }
}

function patchConsole() {
  const orig = console.error;
  if (typeof orig !== 'function') return;
  let inside = false;
  console.error = function (...args: unknown[]) {
    if (!inside) {
      inside = true;
      try {
        if (errorBudget()) {
          const err = args.find((a) => a instanceof Error) as Error | undefined;
          emit('app.console_error', {
            message: collapse(args.map(stringifyArg).join(' '), 500),
            stack: err?.stack ? String(err.stack).slice(0, 2000) : undefined,
            path: currentPath(),
          });
        }
      } catch {
        /* ignore */
      }
      inside = false;
    }
    return orig.apply(this, args);
  };
}

function reportNetwork(method: string, url: string, status: number, message?: string, durationMs?: number) {
  if (!errorBudget()) return;
  emit('app.network_error', { kind: 'request', method: method.toUpperCase(), url: stripQuery(url), status, message, durationMs, path: currentPath() });
}

function patchFetch() {
  const orig = window.fetch;
  if (typeof orig !== 'function') return;
  window.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    const start = now();
    let method = 'GET';
    let url = '';
    try {
      method = init?.method || (input instanceof Request ? input.method : 'GET');
      url = input instanceof Request ? input.url : String(input);
    } catch {
      /* ignore */
    }
    const p = orig.call(this ?? window, input, init);
    try {
      p.then(
        (res) => {
          if (res.status >= 400) safe(reportNetwork)(method, url, res.status, res.statusText, now() - start);
        },
        (err) => {
          if (err?.name !== 'AbortError') safe(reportNetwork)(method, url, 0, collapse(err?.message || 'Network failure', 200), now() - start);
        },
      );
    } catch {
      /* ignore */
    }
    return p;
  } as typeof window.fetch;
}

function patchXhr() {
  const proto = XMLHttpRequest.prototype;
  const open = proto.open;
  const send = proto.send;
  const meta = new WeakMap<XMLHttpRequest, { method: string; url: string; start: number; aborted?: boolean; listening?: boolean }>();
  proto.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    try {
      // A reused XHR keeps its listeners: update the record instead of replacing it.
      const m = meta.get(this);
      if (m) Object.assign(m, { method, url: String(url), start: 0, aborted: false });
      else meta.set(this, { method, url: String(url), start: 0 });
    } catch {
      /* ignore */
    }
    return (open as (...a: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof proto.open;
  proto.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    try {
      const m = meta.get(this);
      if (m) {
        m.start = now();
        m.aborted = false;
        if (!m.listening) {
          m.listening = true;
          this.addEventListener('abort', () => (m.aborted = true));
          this.addEventListener(
            'loadend',
            safe(() => {
              if (m.aborted) return;
              if (this.status >= 400 || this.status === 0) reportNetwork(m.method, m.url, this.status, this.status === 0 ? 'Network failure' : this.statusText, now() - m.start);
            }),
          );
        }
      }
    } catch {
      /* ignore */
    }
    return send.call(this, body);
  };
}

// ── Mouse sampling ──────────────────────────────────────────────────────────
let mouseX = -1;
let mouseY = -1;
let mouseMoved = false;
let points: [number, number, number][] = [];
let sampler: ReturnType<typeof setInterval> | undefined;
/** Scroll offset, viewport and page the buffered points were sampled under (a batch carries one of each). */
let batchCtx: { vw: number; vh: number; path: string; scrollX: number; scrollY: number } | undefined;

function pointCtx() {
  return { vw: window.innerWidth, vh: window.innerHeight, path: currentPath(), scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) };
}

export function setMouseSampleMs(ms: number) {
  if (sampler) clearInterval(sampler);
  const every = Math.max(16, Number(ms) || 50);
  sampler = setInterval(
    safe(() => {
      if (!mouseMoved || state.paused) return;
      mouseMoved = false;
      // Points are viewport coordinates; the batch's scroll offset turns them into page positions.
      // Start a new batch when the page scrolled, resized or navigated since the last sample, so
      // earlier points are not shifted by a scroll that happened after them.
      const ctx = pointCtx();
      const b = batchCtx;
      if (points.length && b && (b.scrollX !== ctx.scrollX || b.scrollY !== ctx.scrollY || b.vw !== ctx.vw || b.vh !== ctx.vh || b.path !== ctx.path)) flushPoints();
      if (!points.length) batchCtx = ctx;
      // NOTE: first tuple item is wall clock (Date.now()); the host converts it to session time.
      points.push([now(), mouseX, mouseY]);
    }),
    every,
  );
}

export function flushPoints() {
  if (!points.length) return;
  const batch = points;
  const ctx = batchCtx ?? pointCtx();
  points = [];
  batchCtx = undefined;
  emit('mouse', { points: batch, vw: ctx.vw, vh: ctx.vh, path: ctx.path, scrollX: ctx.scrollX, scrollY: ctx.scrollY });
}

// ── Watched selectors + hover dwell ─────────────────────────────────────────
// The host may send CSS selectors it wants click / hover events tagged with ('watch'). Hover: an
// `app.hover` event when the pointer has stayed on the same element for HOVER_MS (the innermost
// element), or inside an element matching a watched selector for that entry's hoverMs (a "region":
// moving between its children does not restart the dwell). The mousemove listener only stores the
// event target; everything else runs on a 100 ms timer and only while a dwell is pending — no
// layout is read until an event is actually emitted (describe()).
const HOVER_MS = 400;
const HOVER_TICK_MS = 100;
/** The same element is not reported again within this time. */
const HOVER_REPEAT_MS = 5000;
const HOVER_PER_MINUTE = 30;
const MAX_WATCH = 80;

interface WatchEntry {
  selector: string;
  hoverMs: number;
}
let watchList: WatchEntry[] = [];
/** Distinct selectors of the watch list (for tagging). */
let watchSelectors: string[] = [];

export function setWatch(entries: unknown) {
  const next: WatchEntry[] = [];
  const probeEl = document.documentElement;
  if (Array.isArray(entries)) {
    for (const e of entries) {
      if (next.length >= MAX_WATCH) break;
      const selector = typeof e?.selector === 'string' ? e.selector.trim() : '';
      if (!selector || selector.length > 500) continue;
      try {
        probeEl.matches(selector); // throws on an invalid selector: skip it for good
      } catch {
        continue;
      }
      const ms = Number(e.hoverMs);
      next.push({ selector, hoverMs: ms > 0 ? Math.max(100, Math.min(60_000, Math.round(ms))) : 0 });
    }
  }
  watchList = next;
  watchSelectors = Array.from(new Set(next.map((w) => w.selector)));
  hoverRegions = [];
  hoverDirty = true;
}

function closestSafe(el: Element, selector: string): Element | null {
  try {
    return el.closest(selector);
  } catch {
    return null;
  }
}

function watchedBy(el: Element): string[] {
  const out: string[] = [];
  for (const sel of watchSelectors) if (closestSafe(el, sel)) out.push(sel);
  return out;
}

interface Dwell {
  el: Element;
  since: number;
  fired: boolean;
}
/** Innermost element under the pointer (set by mousemove; null = pointer outside the page). */
let hoverTarget: Element | null = null;
let hoverDirty = false;
let hoverInner: Dwell | null = null;
/** One dwell per watch entry with hoverMs (same index as hoverEntries()). */
let hoverRegions: (Dwell | null)[] = [];
let hoverTimer: ReturnType<typeof setInterval> | undefined;
const hoverReported = new WeakMap<Element, number>();
let hoverWindowStart = 0;
let hoverWindowCount = [0, 0]; // [innermost, region]

function hoverBudget(kind: 0 | 1, t: number): boolean {
  if (t - hoverWindowStart >= 60_000) {
    hoverWindowStart = t;
    hoverWindowCount = [0, 0];
  }
  if (hoverWindowCount[kind] >= HOVER_PER_MINUTE) return false;
  hoverWindowCount[kind]++;
  return true;
}

function emitHover(d: Dwell, t: number, region: boolean) {
  d.fired = true;
  if (!d.el.isConnected) return;
  // An element reported a moment ago (pointer wandering in and out) is not reported again — unless a
  // watched region is due, which is reported at most once per stay anyway.
  if (!region) {
    const last = hoverReported.get(d.el);
    if (last && t - last < HOVER_REPEAT_MS) return;
  }
  if (!hoverBudget(region ? 1 : 0, t)) return;
  hoverReported.set(d.el, t);
  emit('app.hover', {
    el: describe(d.el), // no text from masked regions, never a field value (see describe.ts)
    dwellMs: Math.round(t - d.since),
    x: mouseX,
    y: mouseY,
    vw: window.innerWidth,
    vh: window.innerHeight,
    path: currentPath(),
    ...(watchList.length ? { watch: watchedBy(d.el) } : {}),
    ...(region ? { region: true } : {}),
  });
}

function hoverTick() {
  if (state.paused) return;
  const t = now();
  if (hoverDirty) {
    hoverDirty = false;
    const el = hoverTarget && hoverTarget.isConnected ? hoverTarget : null;
    if (!el || el === document.documentElement || el === document.body) {
      hoverInner = null;
      hoverRegions = [];
    } else {
      if (hoverInner?.el !== el) hoverInner = { el, since: t, fired: false };
      for (let i = 0; i < watchList.length; i++) {
        const w = watchList[i];
        if (!w.hoverMs) continue;
        const region = closestSafe(el, w.selector);
        if (!region) hoverRegions[i] = null;
        else if (hoverRegions[i]?.el !== region) hoverRegions[i] = { el: region, since: t, fired: false };
      }
    }
  }
  if (document.visibilityState !== 'visible') return;
  if (hoverInner && !hoverInner.fired && t - hoverInner.since >= HOVER_MS) emitHover(hoverInner, t, false);
  for (let i = 0; i < hoverRegions.length; i++) {
    const d = hoverRegions[i];
    if (d && !d.fired && t - d.since >= watchList[i].hoverMs) emitHover(d, t, true);
  }
}

function installHover() {
  on(document, 'mousemove', (e: MouseEvent) => {
    const t = e.target;
    if (t !== hoverTarget) {
      hoverTarget = t instanceof Element ? t : null;
      hoverDirty = true;
    }
  });
  // Pointer left the page (or the frame): every dwell ends.
  on(document, 'mouseout', (e: MouseEvent) => {
    if (!e.relatedTarget) {
      hoverTarget = null;
      hoverDirty = true;
    }
  });
  hoverTimer ??= setInterval(safe(hoverTick), HOVER_TICK_MS);
}

// ── White screen (the app tore down its UI, e.g. an unhandled React render error) ──
let hadContent = false;
let blankSince = 0;
let blankReported = false;
let blankCheckedAt = -1;
let blankCheckNotBefore = 0;

function visibleArea(el: Element): number {
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return 0;
  const cs = getComputedStyle(el);
  if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return 0;
  return r.width * r.height;
}

function pageIsBlank(): boolean {
  const b = document.body;
  if (!b) return true;
  if ((b.innerText || '').trim().length > 0) return false;
  const media = b.querySelectorAll('img,svg,canvas,video,iframe,input,button,textarea,select,embed,object');
  for (let i = 0; i < media.length && i < 200; i++) if (visibleArea(media[i]) > 400) return false;
  return true;
}

/** Called every second: reports `app.crash` once when a page that had content stays blank for ~1.5s. */
export function checkBlank(force = false) {
  if (state.paused || document.visibilityState !== 'visible') return;
  if (!force && mutationCount === blankCheckedAt && !blankSince) return; // nothing changed since the last check
  const t0 = performance.now();
  // Reading the page's visible text forces layout. On a large, constantly changing page that is
  // slow, so back off in proportion to what the last check cost (keeps it under ~2% of the time).
  if (!force && !blankSince && t0 < blankCheckNotBefore) return;
  blankCheckedAt = mutationCount;
  const blank = pageIsBlank();
  blankCheckNotBefore = t0 + Math.min(15_000, (performance.now() - t0) * 50);
  const t = now();
  if (!blank) {
    hadContent = true;
    blankSince = 0;
    blankReported = false;
    return;
  }
  if (!hadContent) return; // still loading, or blank by design
  if (!blankSince) blankSince = t;
  if (!blankReported && t - blankSince >= 1500) {
    blankReported = true;
    emit('app.crash', { reason: 'blank screen', path: currentPath() });
  }
}

// ── Install ─────────────────────────────────────────────────────────────────
export function installCapture() {
  patchHistory();
  patchConsole();
  patchFetch();
  safe(patchXhr)();
  observeMutations();
  on(document, 'click', clickHandler);
  on(document, 'input', inputHandler);
  on(document, 'change', changeHandler);
  on(document, 'focusin', focusHandler);
  on(document, 'scroll', scrollHandler);
  on(window, 'error', errorHandler, { capture: true });
  on(window, 'unhandledrejection', rejectionHandler);
  on(document, 'visibilitychange', () => emit('app.visibility', { state: document.visibilityState, path: currentPath() }));
  on(document, 'mousemove', (e: MouseEvent) => {
    mouseX = Math.round(e.clientX);
    mouseY = Math.round(e.clientY);
    mouseMoved = true;
  });
  on(window, 'resize', () => sendScrollState());
  safe(installHover)();
  setMouseSampleMs(50);
  navigated('load');
}

export { scrollState };
