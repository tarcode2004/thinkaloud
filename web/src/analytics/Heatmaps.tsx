import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Replayer } from '@rrweb/replay';
import '@rrweb/replay/dist/style.css';
import { api } from '../lib/api.ts';
import { useAsync } from '../lib/hooks.ts';
import { FullPageSpinner, Spinner, cn } from '../ui/index.tsx';
import { ResultsPage, useResults } from './ResultsRoutes.tsx';
import { Dot, Empty, Panel, Segmented, Switch } from './components.tsx';
import { OUTCOME_META, pct, secs } from './format.ts';
import type { HeatmapData } from './types.ts';

type Kind = 'click' | 'gaze' | 'mouse';

const median = (sorted: number[]) => (sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : null);

type RREvent = { type: number; timestamp: number; data?: { width?: number } };
/** The stage's background needs a whole replay; keep the last one so changing page or task in the same session doesn't download it again. */
let replayCache: { sessionId: string; events: Promise<RREvent[]> } | null = null;
function loadReplay(sessionId: string): Promise<RREvent[]> {
  if (replayCache?.sessionId === sessionId) return replayCache.events;
  const events = api.get<RREvent[]>(`/api/sessions/${sessionId}/replay`);
  replayCache = { sessionId, events };
  events.catch(() => {
    if (replayCache?.events === events) replayCache = null;
  });
  return events;
}

export default function Heatmaps() {
  const { studyId, base, includePreview } = useResults();
  const [stepId, setStepId] = useState<string>('');
  const [path, setPath] = useState<string>('');
  const [kind, setKind] = useState<Kind>('click');
  const [variantId, setVariantId] = useState<string>('');
  const [radiusByKind, setRadiusByKind] = useState<Record<Kind, number>>({ click: 28, mouse: 24, gaze: 70 });
  const radius = radiusByKind[kind];
  const setRadius = (r: number) => setRadiusByKind((m) => ({ ...m, [kind]: r }));
  const [showDots, setShowDots] = useState(true);
  const [view, setView] = useState<'heat' | 'first'>('heat');

  // Each response is tagged with the request it answers. Responses can arrive out of order when
  // filters change quickly: only the one for the current selection is used (the previous one stays
  // on screen, dimmed, until then).
  const url = `/api/studies/${studyId}/heatmap?kind=${kind}${stepId ? `&stepId=${encodeURIComponent(stepId)}` : ''}${path ? `&path=${encodeURIComponent(path)}` : ''}${variantId ? `&variantId=${encodeURIComponent(variantId)}` : ''}${includePreview ? '&includePreview=1' : ''}`;
  const raw = useAsync(() => api.get<HeatmapData>(url).then((d) => ({ d, url })), [url]);
  const lastGood = useRef<{ url: string; d: HeatmapData } | undefined>(undefined);
  if (raw.data?.url === url) lastGood.current = raw.data; // a late answer to an older request is ignored
  const answered = lastGood.current?.url === url;
  const data = lastGood.current?.d ?? raw.data?.d;
  const stale = !answered;
  const q = { data: answered ? lastGood.current!.d : undefined, loading: raw.loading || (!answered && !raw.error), error: answered ? undefined : raw.error };
  // Default to the first task and its most-used page — once. After that "All steps" and "All pages"
  // are choices the researcher can make (they used to snap straight back to the default).
  const pickedStep = useRef(false);
  const movingToFirstTask = useRef(false);
  const pickedPathFor = useRef<string | null>(null);
  useEffect(() => {
    if (!q.data || pickedStep.current) return;
    pickedStep.current = true;
    if (!stepId && q.data.tasks[0]) {
      movingToFirstTask.current = true;
      setStepId(q.data.tasks[0].stepId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.data]);
  useEffect(() => {
    const d = q.data;
    if (!d || !pickedStep.current || pickedPathFor.current === stepId) return; // q.data is always for the current step
    if (movingToFirstTask.current) {
      movingToFirstTask.current = false; // this response is for "All steps"; the first task's is on its way
      if (!stepId) return;
    }
    pickedPathFor.current = stepId;
    if (!path && d.paths[0]) setPath(d.paths[0].path);
  }, [q.data, path, stepId]);

  if (!data && q.loading) return <FullPageSpinner />;
  if (!data) return <ResultsPage title="Heatmaps"><Empty title="Heatmaps couldn't load">{q.error?.message}</Empty></ResultsPage>;

  const selectCls = 'h-8 max-w-[260px] rounded-full bg-fill px-3 text-[13px] text-label outline-none focus:ring-4 focus:ring-brand-500/20';
  return (
    <ResultsPage title="Heatmaps" subtitle="Where participants clicked, moved and looked on each page, per task." wide>
      <div className="mb-5 flex flex-wrap items-center gap-3">
        <select value={stepId} onChange={(e) => (setStepId(e.target.value), setPath(''))} className={selectCls} aria-label="Task">
          <option value="">All steps</option>
          {data.tasks.map((t) => (
            <option key={t.stepId} value={t.stepId}>
              {t.title}
            </option>
          ))}
        </select>
        <select value={path} onChange={(e) => setPath(e.target.value)} className={selectCls} aria-label="Page">
          <option value="">All pages</option>
          {data.paths.map((p) => (
            <option key={p.path} value={p.path}>
              {p.path} ({p.count})
            </option>
          ))}
          {path && !data.paths.some((p) => p.path === path) && <option value={path}>{path}</option>}
        </select>
        <Segmented
          label="Data shown"
          options={[
            { value: 'click', label: 'Clicks' },
            { value: 'mouse', label: 'Pointer' },
            { value: 'gaze', label: 'Gaze' },
          ]}
          value={kind}
          onChange={(k) => setKind(k as Kind)}
        />
        {data.variants.length > 1 && (
          <Segmented label="Variant" options={[{ value: '', label: 'All variants' }, ...data.variants.map((v) => ({ value: v.id, label: v.name.split(/\s[—-]\s/)[0] }))]} value={variantId} onChange={setVariantId} />
        )}
        <div className="ml-auto flex items-center gap-4">
          {q.loading && <Spinner className="size-4" />}
          {q.error && !q.loading && (
            <span className="text-[12px] text-sys-red" role="alert">
              Couldn't update: {q.error.message}
            </span>
          )}
          {stepId && (
            <Segmented
              size="sm"
              label="View"
              options={[
                { value: 'heat', label: 'Density' },
                { value: 'first', label: 'First click' },
              ]}
              value={view}
              onChange={setView}
            />
          )}
        </div>
      </div>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
        <Panel className={cn('overflow-hidden p-4 transition-opacity', stale && 'opacity-60')}>
          {view === 'first' && stepId && <FirstClickPages data={data} onPick={setPath} />}
          <HeatStage data={data} radius={radius} showDots={showDots && data.kind === 'click'} mode={view === 'first' && stepId ? 'first' : 'heat'} />
          <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 px-1 text-[12px] text-tertiary">
            {view === 'first' && stepId ? (
              <span className="inline-flex flex-wrap items-center gap-x-4 gap-y-1">
                <span className="inline-flex items-center gap-1.5">
                  <Dot color={OUTCOME_META.success.color} /> Task succeeded
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <Dot color={OUTCOME_META.failure.color} /> Did not succeed
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <Dot color="#8e8e93" /> No result
                </span>
              </span>
            ) : (
              <>
                <span className="inline-flex items-center gap-2" title="Colour is relative to the busiest spot in this view, not an absolute count">
                  Fewer
                  <span aria-hidden className="h-1.5 w-24 rounded-full" style={{ background: 'linear-gradient(90deg, rgba(61,151,255,.25), #0071e3, #003a75)' }} />
                  More {data.kind === 'click' ? 'clicks' : 'time'} (relative)
                </span>
                <label className="inline-flex items-center gap-2">
                  Radius
                  <input type="range" min={10} max={120} value={radius} onChange={(e) => setRadius(Number(e.target.value))} className="w-24 accent-[#0071e3]" />
                </label>
                {kind === 'click' && <Switch checked={showDots} onChange={setShowDots} label="Individual clicks" />}
                {kind === 'click' && showDots && data.points.some((p) => p.dead) && (
                  <span className="inline-flex items-center gap-1.5">
                    <Dot color="#ff3b30" /> Misclick
                  </span>
                )}
              </>
            )}
            <span className="ml-auto">
              {data.snapshot ? (
                <>
                  Background from{' '}
                  <Link className="text-brand-500 hover:underline" to={`${base}/sessions/${data.snapshot.sessionId}?t=${Math.round(data.snapshot.t)}`}>
                    a session replay
                  </Link>
                </>
              ) : (
                'No screen recording for this page; showing a blank viewport'
              )}
            </span>
          </div>
        </Panel>
        <SidePanel data={data} kind={kind} stepId={stepId} />
      </div>
    </ResultsPage>
  );
}

// ── Stage: background snapshot + density canvas ─────────────────────────────

function HeatStage({ data, radius, showDots, mode }: { data: HeatmapData; radius: number; showDots: boolean; mode: 'heat' | 'first' }) {
  const outer = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [w, setW] = useState(900);
  const [dprTick, setDprTick] = useState(0);
  // Redraw when the window moves to a display with another pixel density (or the page is zoomed).
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    const on = () => setDprTick((n) => n + 1);
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, [dprTick]);
  const [bgState, setBgState] = useState<'none' | 'loading' | 'ready' | 'failed'>('none');
  const vw = Math.max(1, data.viewport.w);
  const vh = Math.max(1, data.viewport.h);
  useEffect(() => {
    const el = outer.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const scale = w / vw;
  const h = vh * scale;

  // Background: rrweb snapshot at the referenced moment.
  const snap = data.snapshot;
  useEffect(() => {
    if (!snap || !host.current) {
      setBgState('none');
      return;
    }
    let cancelled = false;
    let r: Replayer | null = null;
    setBgState('loading');
    loadReplay(snap.sessionId)
      .then((evs) => {
        // A superseded request must not touch the state of the one that replaced it.
        if (cancelled) return;
        if (!host.current || evs.length < 2) return setBgState('failed');
        host.current.innerHTML = '';
        r = new Replayer(evs as never, { root: host.current, showWarning: false, mouseTail: false, triggerFocus: false });
        r.pause(Math.max(0, snap.timestamp - evs[0].timestamp));
        // Hide the replay cursor in the background.
        host.current.querySelectorAll<HTMLElement>('.replayer-mouse').forEach((m) => (m.style.display = 'none'));
        setBgState('ready');
      })
      .catch(() => {
        if (!cancelled) setBgState('failed');
      });
    return () => {
      cancelled = true;
      try {
        r?.destroy();
      } catch {
        /* already torn down */
      }
    };
  }, [snap?.sessionId, snap?.timestamp]);

  // Density: accumulate alpha blobs, then colorize with a single-hue ramp.
  useEffect(() => {
    const cv = canvas.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round(w * dpr);
    const H = Math.round(h * dpr);
    if (W < 1 || H < 1) return;
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, W, H);
    if (mode === 'first') {
      for (const f of data.firstClicks.filter((x) => !data.path || x.path === data.path)) {
        const x = f.nx * W;
        const y = f.ny * H;
        const color = f.outcome === 'success' ? '#34c759' : f.outcome ? '#ff3b30' : '#8e8e93';
        ctx.beginPath();
        ctx.arc(x, y, 7 * dpr, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.9;
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.lineWidth = 2 * dpr;
        ctx.strokeStyle = '#fff';
        ctx.stroke();
      }
      return;
    }
    const pts = data.points;
    if (!pts.length) return;
    // Gaussian kernel density on a float grid (no 8-bit alpha clipping), then colorize and upscale.
    const CELL = 4;
    const gw = Math.ceil(W / CELL);
    const gh = Math.ceil(H / CELL);
    // Bin the points, then blur with a separable Gaussian (two 1-D passes). Same result as stamping a
    // 2-D kernel per point, but the cost no longer grows with points × radius² — pointer and gaze
    // maps have hundreds of thousands of samples and used to freeze the page on every slider move.
    const counts = new Float32Array(gw * gh);
    for (const p of pts) {
      if (!(p.nx >= 0 && p.nx <= 1 && p.ny >= 0 && p.ny <= 1)) continue; // also drops NaN
      const cx = Math.min(gw - 1, Math.round((p.nx * W) / CELL));
      const cy = Math.min(gh - 1, Math.round((p.ny * H) / CELL));
      counts[cy * gw + cx] += 1;
    }
    const sigma = Math.max(1.5, (radius * dpr * Math.max(0.6, scale)) / CELL / 2);
    const kr = Math.ceil(sigma * 3);
    const kernel = new Float32Array(2 * kr + 1);
    for (let d = -kr; d <= kr; d++) kernel[d + kr] = Math.exp(-(d * d) / (2 * sigma * sigma));
    const tmp = new Float32Array(gw * gh);
    for (let y = 0; y < gh; y++) {
      const row = y * gw;
      for (let x = 0; x < gw; x++) {
        const c = counts[row + x];
        if (!c) continue;
        const lo = Math.max(0, x - kr);
        const hi = Math.min(gw - 1, x + kr);
        for (let xx = lo; xx <= hi; xx++) tmp[row + xx] += c * kernel[xx - x + kr];
      }
    }
    const grid = new Float32Array(gw * gh);
    for (let y = 0; y < gh; y++) {
      const row = y * gw;
      for (let x = 0; x < gw; x++) {
        const c = tmp[row + x];
        if (!c) continue;
        const lo = Math.max(0, y - kr);
        const hi = Math.min(gh - 1, y + kr);
        for (let yy = lo; yy <= hi; yy++) grid[yy * gw + x] += c * kernel[yy - y + kr];
      }
    }
    let max = 0;
    for (let i = 0; i < grid.length; i++) if (grid[i] > max) max = grid[i];
    if (!max) return;
    const off = document.createElement('canvas');
    off.width = gw;
    off.height = gh;
    const o = off.getContext('2d')!;
    const img = o.createImageData(gw, gh);
    const d = img.data;
    // Single-hue ramp: light blue (low) → system blue → deep navy (high); alpha grows with density.
    const stops = [
      [0, [61, 151, 255, 0]],
      [0.28, [61, 151, 255, 64]],
      [0.45, [0, 113, 227, 140]],
      [1, [0, 58, 117, 200]],
    ] as const;
    for (let i = 0; i < grid.length; i++) {
      const v = Math.sqrt(grid[i] / max); // sqrt keeps sparse areas visible without flattening hot spots
      if (v <= 0.015) continue;
      let k = 1;
      while (k < stops.length - 1 && v > stops[k][0]) k++;
      const [a0, c0] = stops[k - 1];
      const [a1, c1] = stops[k];
      const f = (v - a0) / (a1 - a0);
      const j = i * 4;
      d[j] = c0[0] + (c1[0] - c0[0]) * f;
      d[j + 1] = c0[1] + (c1[1] - c0[1]) * f;
      d[j + 2] = c0[2] + (c1[2] - c0[2]) * f;
      d[j + 3] = c0[3] + (c1[3] - c0[3]) * f;
    }
    o.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(off, 0, 0, gw * CELL, gh * CELL);
    if (showDots) {
      for (const p of pts) {
        ctx.beginPath();
        ctx.arc(p.nx * W, p.ny * H, 3 * dpr, 0, Math.PI * 2);
        ctx.fillStyle = p.dead ? '#ff3b30' : '#ffffff';
        ctx.fill();
        ctx.lineWidth = 1 * dpr;
        ctx.strokeStyle = p.dead ? '#ffffff' : '#003a75';
        ctx.stroke();
      }
    }
  }, [data, w, h, radius, showDots, scale, mode, dprTick]);

  const what = data.kind === 'click' ? 'clicks' : data.kind === 'gaze' ? 'gaze samples' : 'pointer samples';
  const shownFirst = data.firstClicks.filter((x) => !data.path || x.path === data.path).length;
  const alt =
    mode === 'first'
      ? `First clicks of ${shownFirst} ${shownFirst === 1 ? 'participant' : 'participants'} on ${data.path ?? 'all pages'}. The table beside this lists the targets.`
      : `Density map of ${data.points.length.toLocaleString()} ${what} from ${data.sessions} ${data.sessions === 1 ? 'participant' : 'participants'} on ${data.path ?? 'all pages'}, drawn over a ${vw}×${vh} viewport.`;

  return (
    <div ref={outer} className="relative w-full overflow-hidden rounded-[12px] bg-fill ring-1 ring-black/[0.06]" style={{ height: h }} role="img" aria-label={alt}>
      <div className="absolute inset-0" aria-hidden style={{ opacity: bgState === 'ready' ? 0.92 : 0 }}>
        <div ref={host} className="pointer-events-none origin-top-left" style={{ width: vw, height: vh, transform: `scale(${scale})` }} />
      </div>
      {bgState !== 'ready' && (
        <div className="absolute inset-0 flex items-start justify-center pt-6">
          <span className="rounded-full bg-white/70 px-3 py-1 text-[12px] text-tertiary">{bgState === 'loading' ? 'Loading page snapshot…' : `${vw}×${vh} viewport`}</span>
        </div>
      )}
      <canvas ref={canvas} className="pointer-events-none absolute inset-0" style={{ width: w, height: h }} />
      {!data.points.length && mode === 'heat' && (
        <div className="absolute inset-0 flex items-center justify-center">
          <span className="rounded-[12px] bg-white/90 px-4 py-2 text-[13px] text-secondary shadow-sm">No {data.kind === 'click' ? 'clicks' : data.kind === 'gaze' ? 'gaze samples' : 'pointer samples'} for this selection</span>
        </div>
      )}
    </div>
  );
}

function FirstClickPages({ data, onPick }: { data: HeatmapData; onPick: (p: string) => void }) {
  const byPath = new Map<string, number>();
  for (const f of data.firstClicks) byPath.set(f.path, (byPath.get(f.path) ?? 0) + 1);
  const here = data.path ? byPath.get(data.path) ?? 0 : data.firstClicks.length;
  const others = [...byPath.entries()].filter(([p]) => p !== data.path).sort((a, b) => b[1] - a[1]);
  if (!others.length) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 px-1 text-[13px] text-secondary">
      <span className="tabular-nums">
        {here} of {data.firstClicks.length} first clicks happened on this page.
      </span>
      {others.slice(0, 3).map(([p, n]) => (
        <button key={p} onClick={() => onPick(p)} className="rounded-full bg-brand-500/10 px-2.5 py-0.5 text-[12px] font-medium text-brand-600 hover:bg-brand-500/15 tabular-nums">
          Show {p} ({n})
        </button>
      ))}
    </div>
  );
}

// ── Side panel ──────────────────────────────────────────────────────────────

function SidePanel({ data, kind, stepId }: { data: HeatmapData; kind: Kind; stepId: string }) {
  const dead = data.points.filter((p) => p.dead).length;
  const fcMs = data.firstClicks.map((f) => f.ms).filter((x): x is number => x != null).sort((a, b) => a - b);
  const medFc = median(fcMs);
  // Only meaningful when the task's click rule targets something people can click first.
  const onTarget = data.firstClicks.some((f) => f.onTarget) ? data.firstClicks.filter((f) => f.onTarget != null) : [];
  const correct = onTarget.filter((f) => f.onTarget).length;
  const totalFc = data.firstClicks.length;
  const succAfter = (pred: (f: HeatmapData['firstClicks'][number]) => boolean) => {
    const xs = data.firstClicks.filter((f) => pred(f) && f.outcome);
    return xs.length ? xs.filter((f) => f.outcome === 'success').length / xs.length : null;
  };
  const stat = (label: string, value: string, sub?: string) => (
    <div>
      <div className="text-[12px] text-secondary">{label}</div>
      <div className="text-[22px] font-semibold tracking-[-0.015em] text-label tabular-nums">{value}</div>
      {sub && <div className="text-[11px] text-tertiary">{sub}</div>}
    </div>
  );
  return (
    <div className="space-y-6">
      <Panel className="p-5">
        <div className="grid grid-cols-2 gap-4">
          {stat(data.kind === 'click' ? 'Clicks' : 'Samples', data.points.length.toLocaleString())}
          {stat('Participants', String(data.sessions), `With ${data.kind === 'click' ? 'clicks' : 'samples'} here`)}
          {data.kind === 'click' && stat('Misclicks', data.points.length ? pct(dead / data.points.length) : '—', data.points.length ? `${dead} of ${data.points.length} clicks changed nothing` : 'Clicks that changed nothing')}
          {stepId && stat('Time to first click', secs(medFc), fcMs.length ? `Median of ${fcMs.length}, from task start` : 'Median')}
        </div>
        {data.kind !== 'click' && data.sessions > 1 && (
          <p className="mt-4 text-[12px] leading-relaxed text-tertiary">Every sample counts once, so participants who stayed longer on this page weigh more.</p>
        )}
        {data.kind === 'gaze' && <p className="mt-4 text-[12px] leading-relaxed text-tertiary">Webcam gaze is accurate to roughly 100–200 px. Read it at the level of page regions, not individual words or buttons.</p>}
      </Panel>
      {stepId && (
        <Panel className="overflow-hidden">
          <div className="px-5 pb-2 pt-4">
            <h3 className="text-[17px] font-semibold tracking-[-0.015em] text-label">First click</h3>
            <p className="mt-0.5 text-[12px] leading-relaxed text-tertiary">
              {onTarget.length
                ? `${correct} of ${onTarget.length} first clicks hit the target set in the task's click rule.`
                : 'Where each participant clicked first in this task, and how the task ended for them.'}
            </p>
          </div>
          {onTarget.length > 0 && (
            <div className="grid grid-cols-2 gap-4 border-t border-separator px-5 py-3">
              {stat('Correct first click', pct(correct / onTarget.length), `${correct} of ${onTarget.length}`)}
              {stat('Success after correct', pct(succAfter((f) => f.onTarget === true)), `vs ${pct(succAfter((f) => f.onTarget === false))} otherwise`)}
            </div>
          )}
          <div className="border-t border-separator">
            {data.firstClickTargets.slice(0, 8).map((g) => (
              <div key={g.selector + g.target} className="flex items-center gap-3 border-b border-separator/70 px-5 py-2.5 last:border-0">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-label">
                    {g.target}
                    {g.onTarget && <span className="ml-2 rounded-full bg-fill px-1.5 py-px text-[11px] font-medium text-secondary">Target</span>}
                  </div>
                  <div className="truncate text-[11px] text-tertiary">{g.selector}</div>
                </div>
                <div className="text-right text-[12px] tabular-nums">
                  <div className="font-medium text-label">
                    {totalFc ? pct(g.count / totalFc) : '—'} <span className="font-normal text-tertiary">({g.count})</span>
                  </div>
                  <div className="text-tertiary">{g.withOutcome ? `${g.successes} of ${g.withOutcome} succeeded` : ''}</div>
                </div>
              </div>
            ))}
            {!data.firstClickTargets.length && <div className="px-5 py-4 text-[13px] text-tertiary">No clicks recorded for this task.</div>}
          </div>
        </Panel>
      )}
      <p className={cn('px-1 text-[12px] leading-relaxed text-tertiary')}>
        Positions are normalized to each participant's viewport. Pages that scroll are shown as the visible viewport, so content below the fold isn't represented.
      </p>
    </div>
  );
}
