import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { Check, ChevronLeft, ChevronRight, Link2, Lock, Minus, Trash2, X } from 'lucide-react';
import type { SessionEvent, Step, TaskOutcome, TaskStep } from '@thinkaloud/shared';
import { seqQuestion, stepQuestions } from '@thinkaloud/shared';
import { api } from '../lib/api.ts';
import { useApiMediaUrl, useAsync } from '../lib/hooks.ts';
import { Button, FullPageSpinner, Modal, cn } from '../ui/index.tsx';
import { useToast } from '../ui/toast.tsx';
import { ResultsNav, useResultsOptional } from './ResultsRoutes.tsx';
import { Dot, Empty, Panel, Segmented } from './components.tsx';
import { clock, infoText, OUTCOME_META, secs, susGrade } from './format.ts';
import { Controls, Stage, Timeline, usePlayerClock, type PlayerClock } from './Player.tsx';
import type { FlatPoint, Note, ObservationHit, SessionDetail as Detail } from './types.ts';

export default function SessionDetail() {
  const { sessionId = '' } = useParams();
  return <SessionDetailView sessionId={sessionId} />;
}

/** The session page. Also rendered, view-only, by a share link (see SharedSession.tsx). */
export function SessionDetailView({ sessionId }: { sessionId: string }) {
  const { data, error, loading, reload, setData } = useAsync(() => api.get<Detail>(`/api/sessions/${sessionId}`), [sessionId]);
  if (loading && !data) return <FullPageSpinner />;
  if (error || !data)
    return (
      <div className="mx-auto max-w-[1200px] px-10 py-10">
        <Empty title="Session not found">{error?.message}</Empty>
      </div>
    );
  return <Loaded key={sessionId} d={data} reload={reload} setData={setData} />;
}

interface RREvent {
  type: number;
  timestamp: number;
}

function Loaded({ d, reload, setData }: { d: Detail; reload: () => void; setData: (d: Detail) => void }) {
  const base = useResultsOptional()?.base ?? '';
  const shared = Boolean(d.shared);
  const [shareOpen, setShareOpen] = useState(false);
  const [resumeOpen, setResumeOpen] = useState(false);
  const nav = useNavigate();
  const toast = useToast();
  const [params] = useSearchParams();
  const sid = d.session.id;
  const startedAt = d.session.startedAt ?? d.session.createdAt;

  const replayQ = useAsync(() => (d.hasReplay ? api.get<RREvent[]>(`/api/sessions/${sid}/replay`) : Promise.resolve(null)), [sid]);
  const mouseQ = useAsync(() => (d.pointBatches.mouse ? api.get<{ points: FlatPoint[] }>(`/api/sessions/${sid}/points?kind=mouse`) : Promise.resolve({ points: [] })), [sid]);
  const gazeQ = useAsync(() => (d.pointBatches.gaze ? api.get<{ points: FlatPoint[] }>(`/api/sessions/${sid}/points?kind=gaze`) : Promise.resolve({ points: [] })), [sid]);
  const replay = replayQ.data ?? null;

  const lastEventT = d.events.length ? d.events[d.events.length - 1].t : 0;
  const replayDur = replay && replay.length ? replay[replay.length - 1].timestamp - startedAt : 0;
  const duration = Math.max(d.durationMs ?? 0, lastEventT, replayDur, 1000);

  const audioRef = useRef<HTMLAudioElement>(null);
  // A session continued after a page reload records each stretch as its own file: `mixed`, then
  // `mixed_r1`, `mixed_r2`, … each aligned by its own media.audio_start. The player plays the stretch
  // the clock is in.
  const audioSegments = useMemo(() => {
    const primary = d.audioTracks[0];
    if (!primary) return [];
    const base = primary.replace(/_r\d+$/, '');
    const tracks = d.audioTracks.filter((tr) => tr === base || new RegExp(`^${base}_r\\d+$`).test(tr));
    const startOf = (track: string, first: boolean) => {
      const e = d.events.find((x) => x.kind === 'media.audio_start' && ((x.data as { track?: string }).track === track || (first && !(x.data as { track?: string }).track)));
      return e ? Number((e.data as { t?: number }).t ?? e.t) : 0;
    };
    return (tracks.length ? tracks : [primary]).map((track) => ({ track, start: startOf(track, track === base) })).sort((a, b) => a.start - b.start);
  }, [d.audioTracks, d.events]);
  const initialT = Number(params.get('t') ?? 0) || 0;
  const segmentAt = (t: number) => {
    let i = 0;
    for (let k = 1; k < audioSegments.length; k++) if (audioSegments[k].start <= t) i = k;
    return i;
  };
  const [segIdx, setSegIdx] = useState(() => segmentAt(initialT));
  const audioTrack = audioSegments[Math.min(segIdx, audioSegments.length - 1)]?.track;
  const audioStart = audioSegments[Math.min(segIdx, audioSegments.length - 1)]?.start ?? 0;
  const audioSrc = useApiMediaUrl(audioTrack ? `/api/sessions/${sid}/audio?track=${audioTrack}` : null);
  const c = usePlayerClock(duration, initialT, audioRef, audioStart);
  const wantSeg = segmentAt(c.t);
  useEffect(() => {
    if (wantSeg !== segIdx) setSegIdx(wantSeg);
  }, [wantSeg, segIdx]);
  const [audioState, setAudioState] = useState(audioTrack ? 'Loading audio…' : 'No audio');

  const [showMouse, setShowMouse] = useState(true);
  const [showGaze, setShowGaze] = useState(true);
  const [captions, setCaptions] = useState(true);
  const [pane, setPane] = useState<'transcript' | 'events' | 'notes'>('transcript');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const viewport = { w: d.session.device?.viewportW ?? 1280, h: d.session.device?.viewportH ?? 800 };

  // Player keys when focus is not in a control: Space / K play-pause, ← → 5 s, J / L 10 s.
  // A focused button, link, field or slider keeps its own keys — Space on the focused Play button must
  // activate it once, not toggle here and again through its click.
  const { toggle, seek, tRef } = c;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (confirmDelete || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest?.('input, textarea, select, button, a[href], summary, [contenteditable="true"], [role="slider"], [role="radio"], [role="switch"], [role="dialog"]')) return;
      const now = tRef.current ?? 0;
      const key = e.key.toLowerCase();
      if (e.code === 'Space' || key === 'k') toggle();
      else if (e.key === 'ArrowLeft') seek(now - 5000);
      else if (e.key === 'ArrowRight') seek(now + 5000);
      else if (key === 'j') seek(now - 10_000);
      else if (key === 'l') seek(now + 10_000);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggle, seek, tRef, confirmDelete]);

  const steps = d.steps;
  const del = async () => {
    try {
      await api.del(`/api/sessions/${sid}`);
      toast('Session deleted');
      nav(`${base}/sessions`);
    } catch (e) {
      setConfirmDelete(false);
      toast((e as Error).message || "Couldn't delete the session", 'error');
    }
  };
  const statusText = d.effectiveStatus === 'completed' && d.session.endedEarly ? 'finished early' : d.effectiveStatus.replace('_', ' ');
  const date = new Date(startedAt);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  const points = useMemo(() => ({ mouse: mouseQ.data?.points ?? [], gaze: gazeQ.data?.points ?? [] }), [mouseQ.data, gazeQ.data]);
  const mediaNote = [replayQ.error && 'the screen recording', (mouseQ.error || gazeQ.error) && 'pointer and gaze data'].filter(Boolean).join(' and ');
  return (
    <div className="mx-auto max-w-[1480px] px-6 pb-16 pt-8 lg:px-10">
      {!shared && (
        <div className="mb-4">
          <ResultsNav />
        </div>
      )}
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          {shared ? (
            <p className="mb-1 text-[13px] text-secondary">Shared session · view only</p>
          ) : (
            <Link to={`${base}/sessions`} className="mb-1 inline-flex items-center gap-0.5 text-[13px] text-brand-500 hover:underline">
              <ChevronLeft className="size-3.5" strokeWidth={2} /> Sessions
            </Link>
          )}
          <h1 className="text-[34px] font-bold leading-tight tracking-[-0.022em] text-label">{d.session.participantCode}</h1>
          <p className="mt-1 text-[15px] text-secondary tabular-nums">
            {d.variantName ?? 'Unknown variant'} · <span className="capitalize">{statusText}</span> · <time dateTime={date.toISOString()} title={`${date.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' })} (your time zone)`}>
              {date.toLocaleDateString(undefined, { month: 'long', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) })} at {date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
            </time>{' '}
            · {secs(d.durationMs)}
            {d.session.device && ` · ${d.session.device.viewportW}×${d.session.device.viewportH}`}
            {d.session.preview && ' · Preview'}
          </p>
          {d.session.assignment && (
            <p className="mt-1 text-[13px] text-tertiary" data-testid="session-assignment">
              Ranked {d.session.assignment.ranking.map((o) => o.label).join(' › ')} · given the middle one
            </p>
          )}
        </div>
        <div className={cn('flex items-center gap-2', shared && 'hidden')}>
          {d.canResume && (
            <Button variant="secondary" size="sm" onClick={() => setResumeOpen(true)} data-testid="resume-link-open">
              Continue link
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={() => setShareOpen(true)} icon={<Link2 className="size-3.5" strokeWidth={2} />}>
            {d.shareToken ? 'Shared' : 'Share'}
          </Button>
          <Button variant="secondary" size="sm" disabled={!d.prevSessionId} onClick={() => nav(`${base}/sessions/${d.prevSessionId}`)} icon={<ChevronLeft className="size-3.5" strokeWidth={2} />}>
            Newer
          </Button>
          <Button variant="secondary" size="sm" disabled={!d.nextSessionId} onClick={() => nav(`${base}/sessions/${d.nextSessionId}`)}>
            Older <ChevronRight className="size-3.5" strokeWidth={2} />
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(true)} aria-label="Delete session" className="text-sys-red hover:bg-sys-red/10">
            <Trash2 className="size-4" strokeWidth={1.75} />
          </Button>
        </div>
      </div>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_400px]">
        <div className="min-w-0 space-y-6">
          {/* Player */}
          <div className="overflow-hidden rounded-[22px] bg-[#0b0b0c] shadow-[0_8px_40px_rgba(0,0,0,.18)]">
            <div className="relative aspect-[16/10] w-full bg-[#141416] p-5">
              <Stage
                clock={c}
                replay={replay as never}
                startedAt={startedAt}
                points={points}
                showMouse={showMouse}
                showGaze={showGaze}
                events={d.events}
                viewport={viewport}
              />
              {captions && <CurrentCaption events={d.events} t={c.t} />}
              {d.hasReplay && replayQ.loading && !replay && (
                <div className="pointer-events-none absolute left-1/2 top-3 -translate-x-1/2 rounded-full bg-black/60 px-3 py-1 text-[12px] text-white/70" role="status">
                  Loading screen recording…
                </div>
              )}
              {mediaNote && (
                <div className="absolute left-1/2 top-3 -translate-x-1/2 rounded-full bg-black/70 px-3 py-1 text-[12px] text-white/80" role="alert">
                  Couldn't load {mediaNote}.
                </div>
              )}
            </div>
            <div className="material-dark border-t border-white/[0.06] px-5 pb-4 pt-3">
              <Timeline clock={c} events={d.events} steps={steps} results={d.taskResults} notes={d.notes} />
              <div className="mt-2">
                <Controls
                  clock={c}
                  showMouse={showMouse}
                  setShowMouse={setShowMouse}
                  showGaze={showGaze}
                  setShowGaze={setShowGaze}
                  hasGaze={d.pointBatches.gaze > 0}
                  hasMouse={d.pointBatches.mouse > 0 && !replay}
                  audioState={audioState}
                  captions={captions}
                  setCaptions={setCaptions}
                />
              </div>
            </div>
            {audioTrack && (
              <audio
                ref={audioRef}
                preload="auto"
                src={audioSrc}
                onCanPlay={() => setAudioState(audioTrack === 'mixed' ? 'Audio: participant + moderator' : 'Audio: participant')}
                onError={() => setAudioState('Audio unavailable')}
              />
            )}
          </div>

          <StepsPanel d={d} c={c} onChanged={reload} />
          {!shared && <ResumeLinkDialog open={resumeOpen} onClose={() => setResumeOpen(false)} d={d} onChange={(resumeLink) => setData({ ...d, resumeLink })} />}
          {!shared && <ShareDialog open={shareOpen} onClose={() => setShareOpen(false)} d={d} onChange={(shareToken) => setData({ ...d, shareToken })} />}
          <ObservedPanel d={d} seek={c.seek} />
          <ParticipantPanel d={d} />
          <AnswersPanel d={d} />
        </div>

        {/* Side panes */}
        <div className="min-w-0">
          <Panel className="flex h-[calc(100vh-140px)] min-h-[560px] flex-col overflow-hidden xl:sticky xl:top-6">
            <div className="flex items-center justify-between gap-2 border-b border-separator px-4 py-3">
              <Segmented
                size="sm"
                label="Side panel"
                options={[
                  { value: 'transcript', label: 'Transcript' },
                  { value: 'events', label: 'Events' },
                  { value: 'notes', label: `Notes${d.notes.length ? ` ${d.notes.length}` : ''}` },
                ]}
                value={pane}
                onChange={setPane}
              />
            </div>
            <div className="min-h-0 flex-1">
              {pane === 'transcript' && <TranscriptPane events={d.events} c={c} />}
              {pane === 'events' && <EventsPane events={d.events} steps={steps} c={c} />}
              {pane === 'notes' && <NotesPane d={d} c={c} onChange={(notes) => setData({ ...d, notes })} />}
            </div>
          </Panel>
        </div>
      </div>

      <Modal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title="Delete this session?"
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={del}>
              Delete
            </Button>
          </>
        }
      >
        <p className="text-[15px] text-secondary">The recording, transcript, answers and notes for {d.session.participantCode} are removed permanently. This can't be undone.</p>
      </Modal>
    </div>
  );
}

// ── Caption overlay ─────────────────────────────────────────────────────────

function CurrentCaption({ events, t }: { events: SessionEvent[]; t: number }) {
  const line = useMemo(() => {
    let cur: SessionEvent | null = null;
    for (const e of events) {
      if (e.kind !== 'transcript.participant' && e.kind !== 'transcript.moderator') continue;
      const st = Number((e.data as { startT?: number }).startT ?? e.t);
      const en = Number((e.data as { endT?: number }).endT ?? st + 4000);
      if (st <= t && t <= en + 600) cur = e;
      if (st > t) break;
    }
    return cur;
  }, [events, t]);
  if (!line) return null;
  const isP = line.kind === 'transcript.participant';
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center px-10">
      <div className="max-w-[80%] rounded-[12px] bg-black/75 px-4 py-1.5 text-center text-[14px] leading-snug text-white backdrop-blur-xl">
        <span className={cn('mr-2 text-[11px] font-semibold uppercase tracking-wide', isP ? 'text-[#64d2ff]' : 'text-white/50')}>{isP ? 'Participant' : 'Moderator'}</span>
        {String((line.data as { text?: string }).text ?? '')}
      </div>
    </div>
  );
}

// ── Transcript ──────────────────────────────────────────────────────────────

function TranscriptPane({ events, c }: { events: SessionEvent[]; c: PlayerClock }) {
  const lines = useMemo(
    () =>
      events
        .filter((e) => e.kind === 'transcript.participant' || e.kind === 'transcript.moderator')
        .map((e) => ({ t: Number((e.data as { startT?: number }).startT ?? e.t), p: e.kind === 'transcript.participant', text: String((e.data as { text?: string }).text ?? ''), stepId: e.stepId })),
    [events],
  );
  let current = -1;
  for (let i = 0; i < lines.length; i++) if (lines[i].t <= c.t) current = i;
  // The clock ticks ~20×/s; the list below only re-renders when the current line changes.
  return <TranscriptBody lines={lines} current={current} seek={c.seek} />;
}

interface Line {
  t: number;
  p: boolean;
  text: string;
}

const TranscriptBody = memo(function TranscriptBody({ lines, current, seek }: { lines: Line[]; current: number; seek: (t: number) => void }) {
  const [q, setQ] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const userScroll = useRef(0);
  const touched = () => (userScroll.current = Date.now());
  useEffect(() => {
    // Follow playback unless the reader is scrolling or searching.
    if (Date.now() - userScroll.current < 4000 || current < 0 || q) return;
    const el = box.current?.querySelector<HTMLElement>(`[data-i="${current}"]`);
    if (el && box.current) {
      const b = box.current;
      const top = el.offsetTop - b.clientHeight / 3;
      const calm = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
      b.scrollTo({ top, behavior: calm ? 'auto' : 'smooth' });
    }
  }, [current, q]);
  const needle = q.trim().toLowerCase();
  const shown = useMemo(() => lines.map((l, i) => ({ ...l, i })).filter((l) => !needle || l.text.toLowerCase().includes(needle)), [lines, needle]);
  if (!lines.length) return <div className="p-6 text-[13px] text-tertiary">No transcript for this session.</div>;
  return (
    <div className="flex h-full flex-col">
      <div className="px-4 pt-3">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search transcript"
          aria-label="Search transcript"
          type="search"
          className="h-8 w-full rounded-[9px] bg-fill px-3 text-[13px] outline-none placeholder:text-tertiary focus:ring-4 focus:ring-brand-500/20"
        />
        {needle && (
          <div className="px-1 pt-1.5 text-[12px] text-tertiary tabular-nums" role="status">
            {shown.length ? `${shown.length} of ${lines.length} lines` : 'No lines match'}
          </div>
        )}
      </div>
      <div ref={box} className="relative min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 py-3" onWheel={touched} onTouchMove={touched} onPointerDown={touched} onKeyDown={touched}>
        {shown.map((l) => (
          <button
            key={l.i}
            data-i={l.i}
            onClick={() => seek(l.t)}
            aria-current={l.i === current ? 'true' : undefined}
            className={cn(
              'group flex w-full gap-3 rounded-[12px] px-2.5 py-2 text-left transition-colors duration-200',
              l.i === current ? 'bg-brand-500/[0.08]' : 'hover:bg-black/[0.03]',
            )}
          >
            <span className={cn('w-10 shrink-0 pt-px text-[12px] tabular-nums', l.i === current ? 'text-brand-600' : 'text-secondary')}>{clock(l.t)}</span>
            <span className="min-w-0">
              <span className={cn('block text-[11px] font-semibold', l.p ? 'text-label' : 'text-secondary')}>{l.p ? 'Participant' : 'Moderator'}</span>
              <span className={cn('block text-[14px] leading-snug [overflow-wrap:anywhere]', l.p ? 'text-label' : 'text-secondary')}>{l.text}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
});

// ── Events ──────────────────────────────────────────────────────────────────

const GROUPS = {
  all: { label: 'All', test: (_k: string) => true },
  behaviour: { label: 'Behaviour', test: (k: string) => k.startsWith('app.') },
  issues: { label: 'Issues', test: (k: string) => ['app.error', 'app.network_error', 'app.crash', 'app.rage_click', 'app.dead_click', 'app.console_error'].includes(k) },
  protocol: { label: 'Protocol', test: (k: string) => k.startsWith('step.') || k.startsWith('task.') || k === 'answer' || k.startsWith('moderator.') },
} as const;

const KIND_LABEL: Record<string, string> = {
  'app.click': 'Click',
  'app.dead_click': 'Dead click',
  'app.rage_click': 'Rage click',
  'app.navigate': 'Navigate',
  'app.input': 'Input',
  'app.change': 'Change',
  'app.scroll': 'Scroll',
  'app.error': 'Error',
  'app.console_error': 'Console error',
  'app.network_error': 'Network error',
  'app.crash': 'Crash',
  'app.custom': 'Custom event',
  'app.hover': 'Hover',
  'app.ready': 'App ready',
  'app.focus': 'Focus',
  'app.visibility': 'Tab visibility',
  'task.resume': 'Task resumed',
  'session.withdraw': 'Withdrew',
  'session.error': 'Session error',
  observation: 'Observation',
  note: 'Note',
  'step.enter': 'Step',
  'step.exit': 'Step exit',
  'task.start': 'Task start',
  'task.end': 'Task end',
  answer: 'Answer',
  'moderator.probe': 'Probe',
  'moderator.nudge': 'Nudge',
  'task.assist': 'Assistance',
  'moderator.tool': 'Moderator tool',
  'session.start': 'Session start',
  'session.resumed': 'Session continued after a reload',
  'session.end': 'Session end',
  'eyetracking.calibrated': 'Eye tracking calibrated',
  'media.audio_start': 'Audio started',
};
const KIND_COLOR: Record<string, string> = {
  'app.error': '#ff3b30',
  'app.network_error': '#ff3b30',
  'app.crash': '#ff3b30',
  'app.console_error': '#ff3b30',
  'app.rage_click': '#ff9f0a',
  'app.dead_click': '#ffcc00',
  'task.start': '#0071e3',
  'task.end': '#0071e3',
  'moderator.probe': '#5ac8fa',
  'moderator.nudge': '#a2a2f0',
  'task.assist': '#ff9f0a',
};

function describe(e: SessionEvent, steps: Map<string, Step>): string {
  const d = e.data as Record<string, unknown>;
  const el = d.el as { text?: string; selector?: string } | undefined;
  switch (e.kind) {
    case 'observation':
      // Runner notes share this kind; only hits of the hidden observation checklist are spelled out.
      return d.kind === 'checklist' ? `On your checklist: ${String(d.label ?? d.id ?? '')}${d.afterAssist === true ? ' (after a hint)' : ''}` : '';
    case 'app.hover':
      return `${el?.text ? `“${el.text}”` : ''} ${el?.selector ? el.selector : ''}${typeof d.dwellMs === 'number' ? ` · ${(d.dwellMs / 1000).toFixed(1)} s` : ''}`.trim();
    case 'app.click':
    case 'app.dead_click':
    case 'app.rage_click':
      return `${el?.text ? `“${el.text}”` : ''} ${el?.selector ? el.selector : ''}`.trim();
    case 'app.navigate':
      return String(d.path ?? '');
    case 'app.error':
    case 'app.console_error':
    case 'app.crash':
      return String(d.message ?? '');
    case 'app.network_error':
      return `${d.method ?? ''} ${d.url ?? ''} ${d.status ?? ''}`.trim();
    case 'app.input':
    case 'app.change':
    case 'app.focus':
      // Field label and selector only: the probe never sends what was typed.
      return `${el?.text ? `“${el.text}”` : ''} ${el?.selector ?? ''}${typeof d.length === 'number' ? ` · ${d.length} characters` : ''}`.trim();
    case 'app.scroll':
      return typeof d.depth === 'number' ? `${Math.round(d.depth * 100)}% of the page` : String(el?.selector ?? '');
    case 'app.visibility':
      return d.state === 'hidden' ? 'Left the tab' : 'Back in the tab';
    case 'app.ready':
      return String(d.path ?? '');
    case 'app.custom':
      return String(d.name ?? '');
    case 'step.enter':
    case 'task.start':
      return steps.get(e.stepId ?? '')?.title ?? e.stepId ?? '';
    case 'task.end':
      return `${steps.get(e.stepId ?? '')?.title ?? ''} · ${OUTCOME_META[d.outcome as TaskOutcome]?.label ?? d.outcome}`;
    case 'answer':
      return `${d.questionId}${d.value != null ? ` = ${d.value}` : ''}${d.text ? ` “${String(d.text).slice(0, 60)}”` : ''}`;
    case 'moderator.probe':
    case 'moderator.nudge':
      return String(d.text ?? '');
    case 'task.assist':
      return `${d.level === 'direct' ? 'Direct cue' : 'General prompt'}: “${String(d.text ?? '').slice(0, 80)}”`;
    default:
      return '';
  }
}

function EventsPane({ events, steps, c }: { events: SessionEvent[]; steps: Step[]; c: PlayerClock }) {
  // Highlighting needs ±600 ms precision, not every clock tick: 4 updates a second instead of 20.
  return <EventsBody events={events} steps={steps} t={Math.round(c.t / 250) * 250} seek={c.seek} />;
}

const EventRow = memo(function EventRow({ e, text, active, seek }: { e: SessionEvent; text: string; active: boolean; seek: (t: number) => void }) {
  return (
    <button
      onClick={() => seek(e.t)}
      aria-current={active ? 'true' : undefined}
      // Long sessions have thousands of rows: let the browser skip layout and paint for the ones off screen.
      style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 32px' }}
      className={cn('flex w-full items-baseline gap-3 rounded-[10px] px-2.5 py-1.5 text-left text-[13px] hover:bg-black/[0.03]', active && 'bg-brand-500/[0.07]')}
    >
      <span className="w-10 shrink-0 text-[12px] tabular-nums text-secondary">{clock(e.t)}</span>
      <span className="inline-flex w-28 shrink-0 items-center gap-1.5 text-secondary">
        <Dot color={KIND_COLOR[e.kind] ?? '#c7c7cc'} />
        <span className="truncate">{KIND_LABEL[e.kind] ?? e.kind}</span>
      </span>
      <span className="min-w-0 truncate text-label" title={text}>
        {text}
      </span>
    </button>
  );
});

const EventsBody = memo(function EventsBody({ events, steps, t, seek }: { events: SessionEvent[]; steps: Step[]; t: number; seek: (t: number) => void }) {
  const [g, setG] = useState<keyof typeof GROUPS>('all');
  const rows = useMemo(() => {
    const stepMap = new Map(steps.map((s) => [s.id, s]));
    return events
      .filter((e) => !e.kind.startsWith('transcript.') && !['speech.start', 'speech.stop'].includes(e.kind) && GROUPS[g].test(e.kind))
      .map((e) => ({ e, text: describe(e, stepMap) }));
  }, [events, steps, g]);
  return (
    <div className="flex h-full flex-col">
      <div className="px-4 pt-3">
        <Segmented size="sm" label="Event group" options={Object.entries(GROUPS).map(([k, v]) => ({ value: k as keyof typeof GROUPS, label: v.label }))} value={g} onChange={setG} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {rows.map((r, i) => (
          <EventRow key={i} e={r.e} text={r.text} active={Math.abs(r.e.t - t) < 600} seek={seek} />
        ))}
        {!rows.length && <div className="p-4 text-[13px] text-tertiary">No events in this group.</div>}
      </div>
    </div>
  );
});

// ── Notes ───────────────────────────────────────────────────────────────────

const PRESET_TAGS = ['pain point', 'quote', 'bug', 'positive', 'confusion'];

function NotesPane({ d, c, onChange }: { d: Detail; c: PlayerClock; onChange: (n: Note[]) => void }) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!text.trim()) return;
    setBusy(true);
    try {
      const r = await api.post<{ note: Note }>(`/api/sessions/${d.session.id}/notes`, { t: Math.round(c.tRef.current), text, tags });
      onChange([...d.notes, r.note].sort((a, b) => a.t - b.t));
      setText('');
      setTags([]);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const remove = async (n: Note) => {
    try {
      await api.del(`/api/notes/${n.id}`);
      onChange(d.notes.filter((x) => x.id !== n.id));
    } catch (e) {
      toast((e as Error).message || "Couldn't delete the note", 'error');
    }
  };
  return (
    <div className="flex h-full flex-col">
      <div className={cn('border-b border-separator p-4', d.shared && 'hidden')}>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => (e.metaKey || e.ctrlKey) && e.key === 'Enter' && save()}
          placeholder={`Note at ${clock(c.t)}`}
          aria-label="New note at the current time"
          rows={3}
          className="block w-full resize-none rounded-[12px] bg-fill px-3 py-2 text-[14px] text-label outline-none placeholder:text-tertiary focus:ring-4 focus:ring-brand-500/20"
        />
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {PRESET_TAGS.map((t) => (
            <button
              key={t}
              onClick={() => setTags((x) => (x.includes(t) ? x.filter((y) => y !== t) : [...x, t]))}
              aria-pressed={tags.includes(t)}
              className={cn('rounded-full px-2.5 py-0.5 text-[12px] font-medium transition-colors', tags.includes(t) ? 'bg-label text-white' : 'bg-fill text-secondary hover:text-label')}
            >
              {t}
            </button>
          ))}
          <Button size="sm" className="ml-auto" onClick={save} loading={busy} disabled={!text.trim()}>
            Add at {clock(c.t)}
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {d.notes.map((n) => (
          <div key={n.id} className="group flex gap-3 rounded-[12px] px-2.5 py-2 hover:bg-black/[0.03]">
            <button onClick={() => c.seek(n.t)} className="w-10 shrink-0 pt-px text-left text-[12px] tabular-nums text-brand-500 hover:underline">
              {clock(n.t)}
            </button>
            <div className="min-w-0 flex-1">
              <p className="whitespace-pre-wrap text-[14px] leading-snug text-label">{n.text}</p>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px] text-tertiary">
                {n.tags.map((t) => (
                  <span key={t} className="rounded-full bg-fill px-2 py-px text-secondary">
                    {t}
                  </span>
                ))}
                {n.authorName && <span>{n.authorName}</span>}
              </div>
            </div>
            <button onClick={() => remove(n)} hidden={d.shared} className="self-start rounded-full p-1 text-tertiary opacity-0 transition-opacity hover:bg-black/5 focus-visible:opacity-100 group-hover:opacity-100" aria-label={`Delete note at ${clock(n.t)}`}>
              <X className="size-3.5" strokeWidth={2} />
            </button>
          </div>
        ))}
        {!d.notes.length && <div className="p-4 text-[13px] text-tertiary">{d.shared ? 'No notes.' : 'No notes yet. Pause on a moment and write what you notice.'}</div>}
      </div>
    </div>
  );
}

// ── Continue link (for the participant) ─────────────────────────────────────

function ResumeLinkDialog({ open, onClose, d, onChange }: { open: boolean; onClose: () => void; d: Detail; onChange: (link: Detail['resumeLink']) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const link = d.resumeLink ?? null;
  const url = link ? `${window.location.origin}/s/${link.linkToken}?resume=${link.token}` : '';
  const turnOn = async () => {
    setBusy(true);
    try {
      onChange(await api.post<NonNullable<Detail['resumeLink']>>(`/api/sessions/${d.session.id}/resume-link`, {}));
    } catch (e) {
      toast((e as Error).message || "Couldn't create the link", 'error');
    } finally {
      setBusy(false);
    }
  };
  const turnOff = async () => {
    setBusy(true);
    try {
      await api.del(`/api/sessions/${d.session.id}/resume-link`);
      onChange(null);
      toast('Link turned off');
    } catch (e) {
      toast((e as Error).message || "Couldn't turn the link off", 'error');
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copied');
    } catch {
      toast('Select the link and copy it', 'error');
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Let this participant continue"
      footer={
        link ? (
          <>
            <Button variant="secondary" onClick={turnOff} loading={busy}>
              Turn off link
            </Button>
            <Button onClick={copy}>Copy link</Button>
          </>
        ) : (
          <>
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button onClick={turnOn} loading={busy}>
              Create link
            </Button>
          </>
        )
      }
    >
      {link ? (
        <div className="space-y-3">
          <input
            readOnly
            value={url}
            onFocus={(e) => e.currentTarget.select()}
            aria-label="Continue link"
            data-testid="resume-link-url"
            className="block w-full rounded-[12px] bg-fill px-3 py-2 text-[14px] text-label outline-none focus:ring-4 focus:ring-brand-500/20"
          />
          <p className="text-[13px] leading-snug text-secondary">
            Send this only to {d.session.participantCode}. Whoever opens it picks this session up at the step where it stopped, in any browser. It works until{' '}
            {new Date(link.expiresAt).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })}, or until the session ends or you turn it off.
          </p>
        </div>
      ) : (
        <p className="text-[14px] leading-snug text-secondary">
          Create a personal link that lets this participant pick the session up where it stopped, on any device or browser. Completed steps and answers are kept and not repeated.
        </p>
      )}
    </Modal>
  );
}

// ── Share link ──────────────────────────────────────────────────────────────

function ShareDialog({ open, onClose, d, onChange }: { open: boolean; onClose: () => void; d: Detail; onChange: (token: string | null) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const url = d.shareToken ? `${window.location.origin}/share/${d.shareToken}` : '';
  const turnOn = async () => {
    setBusy(true);
    try {
      onChange((await api.post<{ token: string }>(`/api/sessions/${d.session.id}/share`, {})).token);
    } catch (e) {
      toast((e as Error).message || "Couldn't create the link", 'error');
    } finally {
      setBusy(false);
    }
  };
  const turnOff = async () => {
    setBusy(true);
    try {
      await api.del(`/api/sessions/${d.session.id}/share`);
      onChange(null);
      toast('Link turned off');
    } catch (e) {
      toast((e as Error).message || "Couldn't turn the link off", 'error');
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copied');
    } catch {
      toast('Select the link and copy it', 'error');
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Share this session"
      footer={
        d.shareToken ? (
          <>
            <Button variant="secondary" onClick={turnOff} loading={busy}>
              Turn off link
            </Button>
            <Button onClick={copy}>Copy link</Button>
          </>
        ) : (
          <>
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button onClick={turnOn} loading={busy}>
              Create link
            </Button>
          </>
        )
      }
    >
      {d.shareToken ? (
        <div className="space-y-3">
          <input
            readOnly
            value={url}
            onFocus={(e) => e.currentTarget.select()}
            aria-label="Share link"
            data-testid="share-url"
            className="block w-full rounded-[12px] bg-fill px-3 py-2 text-[14px] text-label outline-none focus:ring-4 focus:ring-brand-500/20"
          />
          <p className="text-[13px] leading-snug text-secondary">
            Anyone with this link can watch the recording, hear the audio and read the transcript, answers and notes of this one session, without signing in. They can't change anything, and they don't see the participant's personal details or any other session.
          </p>
        </div>
      ) : (
        <p className="text-[14px] leading-snug text-secondary">
          Create a link that lets anyone watch this one session without signing in. It includes the recording, audio, transcript, answers and notes. You can turn it off at any time.
        </p>
      )}
    </Modal>
  );
}

// ── Steps & tasks ───────────────────────────────────────────────────────────

function StepsPanel({ d, c, onChanged }: { d: Detail; c: PlayerClock; onChanged: () => void }) {
  const enters = useMemo(() => d.events.filter((e) => e.kind === 'step.enter' && e.stepId), [d.events]);
  let currentStep: string | null = null;
  for (const e of enters) {
    if (e.t > c.t) break;
    currentStep = e.stepId ?? null;
  }
  return <StepsBody d={d} currentStep={currentStep} seek={c.seek} onChanged={onChanged} />;
}

const StepsBody = memo(function StepsBody({ d, currentStep, seek, onChanged }: { d: Detail; currentStep: string | null; seek: (t: number) => void; onChanged: () => void }) {
  const toast = useToast();
  const enterT = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of d.events) if ((e.kind === 'step.enter' || e.kind === 'task.start') && e.stepId && !m.has(e.stepId)) m.set(e.stepId, e.t);
    return m;
  }, [d.events]);
  const override = async (stepId: string, outcome: TaskOutcome) => {
    try {
      await api.put(`/api/sessions/${d.session.id}/tasks/${stepId}`, { outcome });
      toast('Outcome updated');
      onChanged();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const seqOf = (stepId: string) => d.answers.find((a) => a.stepId === stepId && a.questionId === 'seq')?.value;
  return (
    <Panel>
      <div className="px-6 pb-2 pt-5">
        <h2 className="text-[17px] font-semibold tracking-[-0.015em] text-label">Steps</h2>
        <p className="mt-0.5 text-[13px] text-secondary">{d.shared ? 'Click a step to jump there.' : 'Click a step to jump there. Task outcomes can be corrected; your override is used in all results.'}</p>
      </div>
      <div className="px-3 pb-3">
        {d.steps.map((s, i) => {
          const r = d.taskResults.find((x) => x.stepId === s.id);
          const t = enterT.get(s.id);
          const isTask = s.type === 'task';
          const seq = isTask ? seqOf(s.id) : undefined;
          return (
            <div key={s.id} className={cn('flex items-center gap-4 rounded-[12px] px-3 py-2.5 transition-colors', currentStep === s.id ? 'bg-brand-500/[0.07]' : 'hover:bg-black/[0.025]')}>
              <span className="w-5 text-right text-[12px] tabular-nums text-tertiary">{i + 1}</span>
              <button className="min-w-0 flex-1 text-left disabled:cursor-default" disabled={t == null} onClick={() => t != null && seek(t)} aria-current={currentStep === s.id ? 'step' : undefined}>
                <div className="truncate text-[14px] font-medium text-label">{s.title}</div>
                <div className="truncate text-[12px] text-tertiary">
                  {stepKind(s)}
                  {t != null ? ` · ${clock(t)}` : ' · not reached'}
                  {r && ` · ${secs(r.durationMs)}`}
                  {seq != null && ` · SEQ ${seq}/7`}
                  {r?.completionScore != null && ` · Completion ${r.completionScore}/2`}
                  {r?.assistance && (r.assistance.general || r.assistance.direct) ? ` (${assistText(r.assistance)})` : ''}
                </div>
              </button>
              {isTask && (
                <div className="flex shrink-0 items-center gap-2">
                  {r && (
                    <span className="hidden text-[12px] text-tertiary md:inline" title={r.evidence}>
                      {r.source === 'researcher' ? 'Your override' : `by ${r.source}`}
                    </span>
                  )}
                  <span className="relative inline-flex items-center">
                    <Dot color={r ? OUTCOME_META[r.outcome].color : '#d1d1d6'} className="pointer-events-none absolute left-2.5" />
                    <select
                      value={r?.outcome ?? ''}
                      onChange={(e) => override(s.id, e.target.value as TaskOutcome)}
                      disabled={d.shared}
                      className="h-7 appearance-none rounded-full bg-fill pl-6 pr-3 text-[12px] font-medium text-label outline-none focus:ring-4 focus:ring-brand-500/20"
                      aria-label={`Outcome for ${s.title}`}
                    >
                      {!r && <option value="">No result</option>}
                      {(Object.keys(OUTCOME_META) as TaskOutcome[]).map((o) => (
                        <option key={o} value={o}>
                          {OUTCOME_META[o].label}
                        </option>
                      ))}
                    </select>
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {d.steps.some((s) => s.type === 'task' && (s as TaskStep).successCriteria) && (
        <details className="border-t border-separator px-6 py-3 text-[13px] text-secondary">
          <summary className="cursor-pointer text-[13px] font-medium text-label">Success criteria</summary>
          <ul className="mt-2 space-y-1.5">
            {d.steps
              .filter((s): s is TaskStep => s.type === 'task')
              .map((s) => (
                <li key={s.id}>
                  <span className="text-label">{s.title}:</span> {s.successCriteria}
                </li>
              ))}
          </ul>
        </details>
      )}
    </Panel>
  );
});

function assistText(a: { general: number; direct: number }) {
  const parts = [];
  if (a.general) parts.push(`${a.general} general prompt${a.general > 1 ? 's' : ''}`);
  if (a.direct) parts.push('direct cue');
  return parts.join(' + ');
}

function stepKind(s: Step) {
  return s.type === 'questionnaire' ? (s.instrument === 'custom' ? 'Questionnaire' : s.instrument.replace('_', '-')) : s.type.charAt(0).toUpperCase() + s.type.slice(1);
}

// ── Observed (hidden observation checklist) ─────────────────────────────────

/** What matched, in words: "Clicked “Design”", "Said “too much”". */
function hitText(h: ObservationHit): string {
  const q = h.detail ? `“${h.detail}”` : '';
  switch (h.rule) {
    case 'click_matches':
      return `Clicked ${q}`.trim();
    case 'hover_matches':
      return `Hovered over ${q}`.trim();
    case 'said_matches':
      return `Said ${q}`.trim();
    case 'url_matches':
      return `Opened ${h.detail}`.trim();
    case 'element_visible':
      return `On screen: ${h.detail}`;
    case 'text_visible':
      return `On screen: ${q}`;
    case 'custom_event':
      return `App event ${h.detail}`.trim();
    default:
      return h.detail;
  }
}

const ObservedPanel = memo(function ObservedPanel({ d, seek }: { d: Detail; seek: (t: number) => void }) {
  const items = d.observations ?? [];
  if (!items.length) return null;
  const seen = items.filter((o) => o.observed).length;
  const organic = items.filter((o) => o.organic).length;
  return (
    <Panel>
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-1 px-6 pb-2 pt-5" data-testid="observed-panel">
        <div>
          <h2 className="text-[17px] font-semibold tracking-[-0.015em] text-label">Observed</h2>
          <p className="mt-0.5 text-[13px] text-secondary">Your private checklist. The participant never saw it and the moderator was never told.</p>
        </div>
        <p className="text-[13px] text-secondary tabular-nums">
          <span className="font-medium text-label">{seen}</span> of {items.length} observed{seen > 0 && organic < seen ? ` · ${organic} before any hint` : ''}
        </p>
      </div>
      <ul className="px-3 pb-3">
        {items.map((o) => (
          <li key={o.id} className="flex items-start gap-3 rounded-[12px] px-3 py-2.5">
            {o.observed ? (
              <span className="mt-[3px] flex size-4 shrink-0 items-center justify-center rounded-full bg-sys-green text-white" aria-hidden>
                <Check className="size-2.5" strokeWidth={3.5} />
              </span>
            ) : (
              <span className="mt-[3px] flex size-4 shrink-0 items-center justify-center text-tertiary" aria-hidden>
                <Minus className="size-3.5" strokeWidth={2} />
              </span>
            )}
            <div className="min-w-0 flex-1">
              <div className={cn('text-[14px] font-medium', o.observed ? 'text-label' : 'text-secondary')} title={o.description}>
                {o.label}
                <span className="sr-only">{o.observed ? ': observed' : o.reached ? ': not observed' : ': not observed, its steps were not reached'}</span>
              </div>
              {o.hits.map((h) => (
                <div key={h.stepId} className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-[12px] text-secondary">
                  <button onClick={() => seek(Math.max(0, h.t - 1500))} className="tabular-nums text-brand-500 hover:underline" aria-label={`Jump to ${clock(h.t)}, ${o.label}`}>
                    {clock(h.t)}
                  </button>
                  <span className="min-w-0 truncate">
                    {h.stepTitle}
                    {hitText(h) && <span className="text-tertiary"> · {hitText(h)}</span>}
                  </span>
                  {h.afterAssist && <span className="shrink-0 rounded-full bg-fill px-1.5 py-px text-[11px] text-secondary">after a hint</span>}
                </div>
              ))}
              {!o.observed && <div className="mt-0.5 text-[12px] text-tertiary">{o.reached ? 'Not seen in this session' : 'The steps it is watched in were not reached'}</div>}
            </div>
          </li>
        ))}
      </ul>
    </Panel>
  );
});

// ── Participant ─────────────────────────────────────────────────────────────

function InfoRow({ label, children, pii }: { label: ReactNode; children: ReactNode; pii?: boolean }) {
  return (
    <div className="ml-6 flex items-baseline justify-between gap-6 border-t border-separator py-2.5 pr-6 text-[14px] first:border-t-0">
      <span className="inline-flex shrink-0 items-center gap-1.5 text-secondary">
        {label}
        {pii && (
          <span title="Personal information — left out of exports that exclude personal information">
            <Lock className="size-3 text-tertiary" strokeWidth={1.75} aria-hidden />
            <span className="sr-only">(personal information)</span>
          </span>
        )}
      </span>
      <span className="min-w-0 text-right text-label tabular-nums [overflow-wrap:anywhere]">{children}</span>
    </div>
  );
}

function fmtDay(v: string | number | undefined): string {
  if (v == null || v === '') return '';
  const dt = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00`) : new Date(v);
  return isNaN(dt.getTime()) ? String(v) : dt.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
}

const ParticipantPanel = memo(function ParticipantPanel({ d }: { d: Detail }) {
  const consent = d.session.consent;
  const info = d.session.participantInfo ?? null;
  const fields = d.participantFields?.length ? d.participantFields : (consent?.fields ?? []);
  const hasInfo = fields.length > 0 || (info != null && Object.keys(info).length > 0);
  const hasForm = consent != null && (consent.formVersion != null || consent.signature != null);
  if (!hasInfo && !hasForm) return null;
  // Values for fields that are no longer listed (e.g. removed later) still show, by id.
  const known = new Set(fields.map((f) => f.id));
  const extra = Object.keys(info ?? {}).filter((k) => !known.has(k));
  const sig = consent?.signature;
  const sigDate = fmtDay(sig?.date) || (consent ? fmtDay(consent.acceptedAt) : '');
  const yesNo = (v: boolean) => (v ? 'Yes' : <span className="text-tertiary">No</span>);
  return (
    <Panel>
      <div className="px-6 pb-2 pt-5">
        <h2 className="text-[17px] font-semibold tracking-[-0.015em] text-label">Participant</h2>
        {d.effectiveStatus === 'withdrawn' && <p className="mt-0.5 text-[13px] text-secondary">Withdrew from the study. Their personal information was deleted.</p>}
      </div>
      {hasInfo && (
        <div className="pb-2">
          {fields.map((f) => {
            const v = infoText(info?.[f.id], f.kind);
            return (
              <InfoRow key={f.id} label={f.label} pii={f.pii}>
                {v || <span className="text-tertiary">—</span>}
              </InfoRow>
            );
          })}
          {extra.map((k) => (
            <InfoRow key={k} label={k}>
              {infoText(info?.[k]) || <span className="text-tertiary">—</span>}
            </InfoRow>
          ))}
        </div>
      )}
      {consent && (
        <>
          <div className="border-t border-separator px-6 pb-1 pt-4 text-[12px] font-semibold text-secondary">Consent</div>
          <div className="pb-3">
            {consent.formVersion != null && (
              <InfoRow label="Consent form">
                Version {consent.formVersion}
                {consent.formHash && (
                  <span className="ml-2 font-mono text-[12px] text-tertiary" title={`Content hash ${consent.formHash}`}>
                    {consent.formHash.slice(0, 8)}
                  </span>
                )}
              </InfoRow>
            )}
            <InfoRow label="Signed" pii={sig?.mode === 'typed_name' && !!sig.name}>
              {sig?.mode === 'typed_name' && sig.name ? <span className="italic">{sig.name}</span> : 'Agreed by checkbox'}
              {sigDate && <span className="text-secondary"> · {sigDate}</span>}
            </InfoRow>
            <InfoRow label="Voice audio">{yesNo(consent.audio)}</InfoRow>
            <InfoRow label="Screen recording">{yesNo(consent.screen)}</InfoRow>
            <InfoRow label="Eye tracking">{consent.eyeTracking && consent.eyeTrackingEffective === false ? 'Agreed, not used (no gaze recorded)' : yesNo(consent.eyeTracking)}</InfoRow>
            {consent.ageConfirmed && <InfoRow label="Confirmed 18 or older">Yes</InfoRow>}
          </div>
        </>
      )}
    </Panel>
  );
});

// ── Answers ─────────────────────────────────────────────────────────────────

const AnswersPanel = memo(function AnswersPanel({ d }: { d: Detail }) {
  const prompts = useMemo(() => {
    const m = new Map<string, { prompt: string; max?: number }>();
    // stepQuestions covers every kind, incl. interview questions (ids like "<step>_q1").
    // Standard instruments in the session language (as the participant saw them).
    const lang = d.protocol?.moderation.language;
    for (const st of d.steps) {
      if (st.type === 'task') m.set(`${st.id}:seq`, { prompt: seqQuestion(lang).prompt, max: 7 });
      for (const q of stepQuestions(st, lang)) m.set(`${st.id}:${q.id}`, { prompt: q.prompt, max: q.scale?.max });
    }
    return m;
  }, [d.steps, d.protocol]);
  const titles = new Map(d.steps.map((s) => [s.id, s.title]));
  const groups = useMemo(() => {
    const g = new Map<string, typeof d.answers>();
    for (const a of d.answers) g.set(a.stepId, [...(g.get(a.stepId) ?? []), a]);
    return [...g.entries()];
  }, [d.answers]);
  const scores: ReactNode[] = [];
  if (d.scores.SUS != null) scores.push(<Score key="sus" label="SUS" value={d.scores.SUS.toFixed(1)} sub={susGrade(d.scores.SUS).adjective} />);
  if (d.scores.UMUX_LITE != null) scores.push(<Score key="umux" label="UMUX-Lite" value={d.scores.UMUX_LITE.toFixed(1)} />);
  if (d.scores.NASA_TLX != null) scores.push(<Score key="tlx" label="NASA-TLX" value={d.scores.NASA_TLX.toFixed(1)} sub="workload" />);
  if (d.scores.NPS != null) scores.push(<Score key="nps" label="Recommend" value={`${d.scores.NPS}/10`} sub={d.scores.NPS >= 9 ? 'Promoter' : d.scores.NPS >= 7 ? 'Passive' : 'Detractor'} />);
  if (!d.answers.length) return null;
  return (
    <Panel>
      <div className="px-6 pb-2 pt-5">
        <h2 className="text-[17px] font-semibold tracking-[-0.015em] text-label">Answers</h2>
      </div>
      {scores.length > 0 && <div className="flex flex-wrap gap-x-10 gap-y-3 px-6 pb-4 pt-2">{scores}</div>}
      <div className="divide-y divide-separator border-t border-separator">
        {groups.map(([stepId, as]) => {
          const compact = as.length > 3 && as.every((a) => a.value != null && !a.text);
          return (
            <div key={stepId} className="px-6 py-4">
              <div className="mb-2 text-[12px] font-semibold text-secondary">{titles.get(stepId) ?? stepId}</div>
              {compact ? (
                <div className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
                  {as.map((a) => {
                    const p = prompts.get(`${stepId}:${a.questionId}`);
                    return (
                      <div key={a.questionId} className="flex items-baseline justify-between gap-3 text-[13px]">
                        <span className="min-w-0 truncate text-secondary" title={p?.prompt}>
                          {p?.prompt ?? a.questionId}
                        </span>
                        <span className="shrink-0 font-medium tabular-nums text-label">
                          {a.value}
                          {p?.max ? <span className="text-tertiary">/{p.max}</span> : null}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="space-y-2.5">
                  {as.map((a) => {
                    const p = prompts.get(`${stepId}:${a.questionId}`);
                    return (
                      <div key={a.questionId} className="text-[14px]">
                        <div className="text-[13px] text-secondary">{p?.prompt ?? a.questionId}</div>
                        <div className="mt-0.5 text-label">
                          {a.value != null && (
                            <span className="mr-2 font-medium tabular-nums">
                              {a.value}
                              {p?.max ? <span className="text-tertiary">/{p.max}</span> : null}
                            </span>
                          )}
                          {!a.declined && a.choices?.join(', ')}
                          {a.declined && <span className="mr-2 text-secondary">Declined</span>}
                          {a.text && <span className="leading-relaxed">“{a.text}”</span>}
                        </div>
                        {a.wording && <div className="mt-0.5 text-[12px] text-tertiary">Wording: {a.wording}</div>}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Panel>
  );
});

function Score({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div>
      <div className="text-[12px] font-medium text-secondary">{label}</div>
      <div className="text-[28px] font-semibold leading-tight tracking-[-0.02em] text-label tabular-nums">{value}</div>
      {sub && <div className="text-[12px] text-tertiary">{sub}</div>}
    </div>
  );
}
