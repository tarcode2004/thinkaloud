// One session, run from the moderator's device: script, live status, remote control.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Check, ChevronLeft, ChevronRight, MoreHorizontal, Pause, Play, RotateCw, Square } from 'lucide-react';
import type { ModeratedLiveState, ModeratorCommand, ModeratorSessionDetail, TaskOutcome } from '@thinkaloud/shared';
import { ApiError } from '../lib/api.ts';
import { Button, cn, FullPageSpinner, Modal, Tabs } from '../ui/index.tsx';
import { clock, isEnded, modApi, OUTCOME_LABEL, usePageMeta, usePoll, useTick } from './lib.ts';
import { LinkGone } from './ModeratorApp.tsx';
import { OutcomeButtons, Script, type AnswerValue, type Send } from './Script.tsx';

type Feedback = { id: number; label: string; status: 'sending' | 'sent' | 'done' | 'failed'; message?: string; sentAt?: number };
type Status = 'live' | 'offline' | 'paused' | 'ended';

const STATUS: Record<Status, { label: string; dot: string; text: string }> = {
  live: { label: 'Live', dot: 'bg-sys-green', text: 'text-[#248a3d]' },
  offline: { label: 'Not connected', dot: 'bg-sys-orange', text: 'text-[#c93400]' },
  paused: { label: 'Paused', dot: 'bg-sys-orange', text: 'text-[#c93400]' },
  ended: { label: 'Ended', dot: 'bg-black/25', text: 'text-secondary' },
};

export function SessionConsole({ token, sid }: { token: string; sid: string }) {
  const { data, failing, gone, refresh } = usePoll(() => modApi.session(token, sid), 1500, `${token}/${sid}`);
  const overview = useStudyName(token);
  usePageMeta(overview ? `Moderator — ${overview}` : 'Moderator');
  const localNow = useTick(1000);

  const [fb, setFb] = useState<Feedback | null>(null);
  const seq = useRef(0);
  const [endedLocally, setEndedLocally] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [menu, setMenu] = useState(false);
  const [askOutcome, setAskOutcome] = useState(false);
  const [tab, setTab] = useState<'script' | 'activity'>('script');
  const [localAnswers, setLocalAnswers] = useState<Record<string, { v: AnswerValue; at: number }>>({});
  const [localNotes, setLocalNotes] = useState<{ text: string; at: number }[]>([]);
  const pendingSince = useRef<number | null>(null);

  const aiRun = !!data && !data.session.moderated;
  const ended = endedLocally || (!!data && (isEnded(data.session) || !!data.state?.ended));

  const send: Send = useCallback(
    async (command: ModeratorCommand, label: string) => {
      const id = ++seq.current;
      setFb({ id, label, status: 'sending' });
      try {
        await modApi.command(token, sid, command);
        setFb((f) => (f?.id === id ? { ...f, status: 'sent', sentAt: Date.now() } : f));
        refresh();
        return true;
      } catch (e) {
        const over = e instanceof ApiError && e.status === 409;
        if (over && !aiRun) setEndedLocally(true);
        setFb({ id, label, status: 'failed', message: over ? 'The session has ended.' : e instanceof ApiError && e.status === 404 ? 'This link or session is no longer available.' : 'Not sent. Check your connection and try again.' });
        return false;
      }
    },
    [token, sid, refresh, aiRun],
  );

  // A sent command is confirmed once a poll made after it shows nothing left in the queue.
  useEffect(() => {
    if (!data) return;
    if (data.pendingCommands > 0) pendingSince.current ??= data.receivedAt;
    else pendingSince.current = null;
    setFb((f) => (f && f.status === 'sent' && f.sentAt != null && data.receivedAt >= f.sentAt && data.pendingCommands === 0 ? { ...f, status: 'done' } : f));
  }, [data]);
  useEffect(() => {
    if (fb?.status !== 'done') return;
    const id = window.setTimeout(() => setFb((f) => (f === fb ? null : f)), 1600);
    return () => window.clearTimeout(id);
  }, [fb]);

  const onAnswer = useCallback(
    (stepId: string, questionId: string, v: AnswerValue) => {
      const key = `${stepId}::${questionId}`;
      setLocalAnswers((m) => ({ ...m, [key]: { v, at: Date.now() } }));
      void send({ type: 'answer', stepId, questionId, ...v }, 'Answer').then((ok) => {
        if (!ok) setLocalAnswers((m) => { const n = { ...m }; delete n[key]; return n; });
      });
    },
    [send],
  );
  // The moderator's own choice shows at once and gives way to the participant page's report after a few seconds.
  const answers = useMemo(() => {
    const out: Record<string, AnswerValue | undefined> = { ...(data?.state?.answers ?? {}) };
    for (const [k, a] of Object.entries(localAnswers)) if (localNow - a.at < 8000 || !(k in out)) out[k] = a.v;
    return out;
  }, [data?.state?.answers, localAnswers, localNow]);

  const state: ModeratedLiveState | null = data?.state ?? null;
  const stepCount = data?.steps.length ?? 0;
  const currentIndex = useMemo(() => {
    if (!data) return -1;
    const byId = state?.stepId ? data.steps.findIndex((s) => s.id === state.stepId) : -1;
    const i = byId >= 0 ? byId : state?.index ?? data.session.stepIndex ?? -1;
    return Math.max(-1, Math.min(stepCount, i));
  }, [data, state?.stepId, state?.index, stepCount]);

  // Next while a task is still running asks for the outcome first (inline, above the action bar).
  const currentStep = data && currentIndex >= 0 && currentIndex < stepCount ? data.steps[currentIndex] : null;
  const taskOpen = currentStep?.type === 'task' && state?.stepId === currentStep.id && (state.taskPhase === 'briefing' || state.taskPhase === 'active');
  useEffect(() => {
    if (!taskOpen) setAskOutcome(false);
  }, [taskOpen, currentIndex]);
  const onNext = useCallback(() => {
    if (taskOpen) setAskOutcome(true);
    else void send({ type: 'next' }, 'Next');
  }, [taskOpen, send]);
  const endAndNext = async (outcome: TaskOutcome | null) => {
    setAskOutcome(false);
    if (outcome && !(await send({ type: 'task_end', outcome }, OUTCOME_LABEL[outcome]))) return;
    void send({ type: 'next' }, 'Next');
  };

  // Laptop keys: → or Space = Next, ← = Back.
  const locked = ended || aiRun;
  const blocked = locked || confirmEnd || menu || askOutcome || !data;
  useEffect(() => {
    if (blocked) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;
      if (e.key === ' ' && (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY')) return;
      if (e.key === 'ArrowRight' || e.key === ' ') {
        e.preventDefault();
        onNext();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        void send({ type: 'prev' }, 'Back');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [blocked, send, onNext]);

  if (gone && !data) return <LinkGone />;
  if (!data) {
    return failing ? (
      <div className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center px-6 text-center">
        <h1 className="text-[22px] font-semibold tracking-[-0.015em]">Can't reach the server</h1>
        <p className="mt-2 text-[15px] leading-relaxed text-secondary">Check your connection. This page keeps trying.</p>
      </div>
    ) : (
      <FullPageSpinner />
    );
  }

  const { session } = data;
  const serverNow = localNow + (data.now - data.receivedAt);
  const status: Status = ended ? 'ended' : aiRun ? (session.live ? 'live' : 'offline') : !state || !session.live ? 'offline' : state.paused ? 'paused' : 'live';
  const st = STATUS[status];
  const elapsed = session.startedAt != null ? (session.endedAt ?? Math.max(serverNow, session.startedAt)) - session.startedAt : null;
  const waiting = !ended && pendingSince.current != null && localNow - pendingSince.current > 5000;
  const notes = [...data.notes];
  const pendingNotes = localNotes.filter((n) => localNow - n.at < 15000 && !data.notes.some((x) => x.text === n.text && x.at >= n.at - 60_000));

  const addNote = async (text: string) => {
    setLocalNotes((l) => [...l.filter((n) => Date.now() - n.at < 15000), { text, at: Date.now() }]);
    const ok = await send({ type: 'note', text }, 'Note');
    if (!ok) setLocalNotes((l) => l.filter((n) => n.text !== text));
    return ok;
  };

  const line: { text: string; tone: string } | null =
    fb?.status === 'failed' && !aiRun ? { text: fb.message ?? 'Not sent.', tone: 'text-[#d70015]' }
    : ended ? { text: 'The session has ended. Recording and answers are kept.', tone: 'text-secondary' }
    : aiRun ? { text: 'This session is run by the AI moderator. You can follow along here.', tone: 'text-secondary' }
    : waiting ? { text: 'Waiting for the participant’s page…', tone: 'text-[#c93400]' }
    : fb?.status === 'sending' ? { text: `${fb.label} · Sending…`, tone: 'text-secondary' }
    : fb?.status === 'sent' ? { text: `${fb.label} · Sent`, tone: 'text-secondary' }
    : fb?.status === 'done' ? { text: `${fb.label} · Done`, tone: 'text-[#248a3d]' }
    : status === 'offline' ? { text: 'Not connected. Commands apply when their page reconnects.', tone: 'text-secondary' }
    : null;

  return (
    <div className="pb-[148px]" data-testid="mod-console">
      {/* Header */}
      <header className="sticky top-0 z-20 border-b border-separator bg-white/72 backdrop-blur-xl backdrop-saturate-[1.8]">
        <div className="mx-auto max-w-[1180px] px-4 py-2.5 sm:px-6">
          <div className="flex items-center gap-2">
            <Link to="../.." relative="path" className="-ml-2 inline-flex h-11 shrink-0 items-center gap-0.5 rounded-full pl-1 pr-2.5 text-[15px] text-brand-500 hover:bg-brand-500/[0.08]" aria-label="Back to sessions">
              <ChevronLeft className="size-5" strokeWidth={1.75} />
              <span className="hidden sm:inline">Sessions</span>
            </Link>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate text-[17px] font-semibold tracking-[-0.01em] tabular-nums">{session.participantCode}</span>
                <span className={cn('inline-flex shrink-0 items-center gap-1.5 text-[13px] font-medium', st.text)} data-testid="mod-status" data-status={status} role="status">
                  <span className={cn('size-2 rounded-full', st.dot)} aria-hidden />
                  {st.label}
                </span>
                {failing && <span className="shrink-0 text-[12px] text-tertiary" role="status">Reconnecting…</span>}
              </div>
              <div className="truncate text-[12px] text-secondary">
                {[session.variantName && `Variant ${session.variantName}`, session.preview && 'Preview', !session.moderated && 'AI-moderated'].filter(Boolean).join(' · ')}
              </div>
            </div>
            {elapsed != null && <div className="shrink-0 text-right text-[17px] font-medium tabular-nums text-label" aria-label="Session time">{clock(elapsed)}</div>}
          </div>
          {state && !ended && (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-secondary">
              <Ind tone={state.recording ? 'on' : 'off'}>{state.recording ? 'Recording' : 'Not recording'}</Ind>
              <Ind tone={state.mic ? 'on' : 'off'}>{state.mic ? 'Microphone' : 'No microphone'}</Ind>
              <Ind tone={state.transcription === 'on' ? 'on' : state.transcription === 'connecting' ? 'mid' : 'off'}>
                {state.transcription === 'on' ? 'Transcribing' : state.transcription === 'connecting' ? 'Transcription connecting' : 'No transcription'}
              </Ind>
              <Ind tone={state.eyeTracking ? 'on' : 'none'}>{state.eyeTracking ? 'Eye tracking' : 'No eye tracking'}</Ind>
              <Ind tone={!state.appVisible ? 'none' : /error|fail|crash/i.test(state.appStatus) ? 'off' : /load|start|wait|connect/i.test(state.appStatus) ? 'mid' : 'on'}>
                <span>App {state.appVisible ? state.appStatus || 'visible' : 'hidden'}</span>
                {state.appVisible && state.appPath && <span className="ml-1.5 inline-block max-w-[40vw] truncate align-bottom font-mono text-[11px] text-tertiary sm:max-w-[320px]">{state.appPath}</span>}
              </Ind>
            </div>
          )}
        </div>
      </header>

      <div className="mx-auto max-w-[1180px] px-4 pt-4 sm:px-6 lg:pt-6">
        <div className="mb-4 flex justify-center lg:hidden">
          <Tabs tabs={[{ id: 'script', label: 'Script' }, { id: 'activity', label: 'Notes and activity' }]} value={tab} onChange={setTab} />
        </div>
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
          <main className={cn(tab !== 'script' && 'hidden lg:block')}>
            <Script detail={data} currentIndex={currentIndex} ended={locked} now={serverNow} send={send} answers={answers} onAnswer={onAnswer} />
          </main>
          <aside className={cn('space-y-4 lg:sticky lg:top-[108px] lg:max-h-[calc(100dvh-108px-150px)] lg:self-start lg:overflow-y-auto', tab !== 'activity' && 'hidden lg:block')}>
            <Panel title="Notes">
              <NoteInput onAdd={addNote} disabled={locked} />
              {(notes.length > 0 || pendingNotes.length > 0) && (
                <ul className="mt-3 space-y-2">
                  {notes.map((n, i) => (
                    <li key={`${n.at}-${i}`} className="flex gap-3 text-[14px] leading-snug">
                      <span className="w-10 shrink-0 text-right tabular-nums text-tertiary">{clock(n.t)}</span>
                      <span className="min-w-0 whitespace-pre-wrap break-words text-label">{n.text}</span>
                    </li>
                  ))}
                  {pendingNotes.map((n) => (
                    <li key={`p-${n.at}`} className="flex gap-3 text-[14px] leading-snug text-tertiary">
                      <span className="w-10 shrink-0 text-right">…</span>
                      <span className="min-w-0 whitespace-pre-wrap break-words">{n.text}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>

            {data.protocol.observations && data.protocol.observations.length > 0 && (
              <Panel title="Noticed on their own" hint="Ticked automatically">
                <ul className="space-y-2">
                  {data.protocol.observations.map((o) => {
                    const hit = data.observed.some((x) => x.id === o.id);
                    return (
                      <li key={o.id} className="flex items-start gap-2.5 text-[14px] leading-snug">
                        <span className={cn('mt-px flex size-[18px] shrink-0 items-center justify-center rounded-full', hit ? 'bg-sys-green text-white' : 'border border-black/15')} aria-hidden>
                          {hit && <Check className="size-3" strokeWidth={3} />}
                        </span>
                        <span className={hit ? 'text-label' : 'text-secondary'}>{o.label}<span className="sr-only">{hit ? ' (noticed)' : ' (not yet)'}</span></span>
                      </li>
                    );
                  })}
                </ul>
              </Panel>
            )}

            <Feed feed={data.feed} />
          </aside>
        </div>
      </div>

      {/* Action bar */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-separator bg-white/72 backdrop-blur-xl backdrop-saturate-[1.8]">
        <div className="mx-auto max-w-[1180px] px-4 pb-[max(12px,env(safe-area-inset-bottom))] pt-2 sm:px-6">
          {askOutcome && !locked && (
            <div className="mb-2 rounded-[18px] bg-surface p-3.5 shadow-[0_8px_40px_rgba(0,0,0,.14)] ring-1 ring-black/[0.06] animate-[ta-fade_.15s_ease-out]" role="group" aria-label="Task outcome" data-testid="mod-ask-outcome">
              <div className="mb-2.5 flex items-center justify-between gap-3">
                <div className="text-[15px] font-semibold tracking-[-0.01em]">No outcome recorded for this task.</div>
                <button type="button" onClick={() => setAskOutcome(false)} className="-my-2 inline-flex h-11 items-center px-2 text-[14px] text-brand-500">Cancel</button>
              </div>
              <OutcomeButtons selected={null} onPick={(o) => void endAndNext(o)} />
              <button type="button" onClick={() => void endAndNext(null)} className="mt-2 inline-flex h-11 w-full items-center justify-center rounded-[12px] text-[15px] font-medium text-secondary hover:bg-black/[0.04]" data-testid="mod-next-without-outcome">Move on without one</button>
            </div>
          )}
          <div className={cn('flex min-h-5 items-center justify-center text-center text-[12px] leading-tight', line?.tone)} role="status" aria-live="polite">{line?.text}</div>
          <div className="mt-1 flex items-center gap-2">
            <Button variant="secondary" className="h-[52px] shrink-0 px-4 text-[16px]" disabled={locked || (!!state && currentIndex <= -1)} onClick={() => void send({ type: 'prev' }, 'Back')} icon={<ChevronLeft className="size-5" strokeWidth={1.75} />} data-testid="mod-prev" aria-label="Back">
              <span className="hidden sm:inline">Back</span>
            </Button>
            <Button className="h-[52px] min-w-0 flex-1 text-[18px] font-semibold" disabled={locked} onClick={onNext} data-testid="mod-next">
              Next
              <ChevronRight className="size-5" strokeWidth={2} />
            </Button>
            <Button
              variant="secondary"
              className="h-[52px] shrink-0 px-4 text-[16px]"
              disabled={locked}
              onClick={() => void send({ type: state?.paused ? 'resume' : 'pause' }, state?.paused ? 'Resume' : 'Pause')}
              icon={state?.paused ? <Play className="size-5" strokeWidth={1.75} /> : <Pause className="size-5" strokeWidth={1.75} />}
              data-testid="mod-pause"
              aria-label={state?.paused ? 'Resume' : 'Pause'}
            >
              <span className="hidden sm:inline">{state?.paused ? 'Resume' : 'Pause'}</span>
            </Button>
            <div className="relative shrink-0">
              <Button variant="secondary" className="size-[52px] px-0" onClick={() => setMenu((m) => !m)} aria-label="More actions" aria-haspopup="menu" aria-expanded={menu} disabled={locked} data-testid="mod-more">
                <MoreHorizontal className="size-5" strokeWidth={1.75} />
              </Button>
              {menu && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setMenu(false)} aria-hidden />
                  <div className="absolute bottom-full right-0 z-20 mb-2 w-60 overflow-hidden rounded-[14px] bg-surface py-1 shadow-[0_8px_40px_rgba(0,0,0,.18)] ring-1 ring-black/[0.06] animate-[ta-fade_.15s_ease-out]" role="menu">
                    <MenuRow icon={<RotateCw className="size-[18px]" strokeWidth={1.75} />} onClick={() => { setMenu(false); void send({ type: 'reload_app' }, 'Reload the app'); }}>Reload the app</MenuRow>
                    <MenuRow danger icon={<Square className="size-[18px]" strokeWidth={1.75} />} onClick={() => { setMenu(false); setConfirmEnd(true); }} testId="mod-finish">End session</MenuRow>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      <Modal
        open={confirmEnd}
        onClose={() => setConfirmEnd(false)}
        title="End the session?"
        width="max-w-sm"
        footer={
          <>
            <Button variant="secondary" className="h-11 px-5" onClick={() => setConfirmEnd(false)}>Cancel</Button>
            <Button variant="danger" className="h-11 px-5" onClick={() => { setConfirmEnd(false); void send({ type: 'finish' }, 'End session'); }} data-testid="mod-finish-confirm">End session</Button>
          </>
        }
      >
        <p className="text-[15px] leading-relaxed text-secondary">The recording and answers so far are kept.</p>
      </Modal>
    </div>
  );
}

/** The study name comes from the overview; fetched once for the tab title. */
function useStudyName(token: string) {
  const [name, setName] = useState('');
  useEffect(() => {
    let alive = true;
    modApi.overview(token).then((o) => alive && setName(o.studyName), () => {});
    return () => {
      alive = false;
    };
  }, [token]);
  return name;
}

function Ind({ tone, children }: { tone: 'on' | 'mid' | 'off' | 'none'; children: ReactNode }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <span className={cn('size-1.5 shrink-0 rounded-full', tone === 'on' ? 'bg-sys-green' : tone === 'mid' ? 'bg-sys-orange' : tone === 'off' ? 'bg-sys-red' : 'bg-black/20')} aria-hidden />
      <span className="min-w-0">{children}</span>
    </span>
  );
}

function Panel({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="rounded-[18px] bg-surface p-4 ring-1 ring-black/[0.04]">
      <div className="mb-2.5 flex items-baseline justify-between gap-3">
        <h2 className="text-[15px] font-semibold tracking-[-0.01em]">{title}</h2>
        {hint && <span className="text-[12px] text-tertiary">{hint}</span>}
      </div>
      {children}
    </section>
  );
}

function MenuRow({ icon, children, onClick, danger, testId }: { icon: ReactNode; children: ReactNode; onClick: () => void; danger?: boolean; testId?: string }) {
  return (
    <button type="button" role="menuitem" onClick={onClick} className={cn('flex min-h-12 w-full items-center gap-3 px-4 text-left text-[16px] transition-colors hover:bg-black/[0.04]', danger ? 'text-[#d70015]' : 'text-label')} data-testid={testId}>
      {icon}
      {children}
    </button>
  );
}

function NoteInput({ onAdd, disabled }: { onAdd: (text: string) => Promise<boolean>; disabled: boolean }) {
  const [text, setText] = useState('');
  const submit = async () => {
    const t = text.trim();
    if (!t) return;
    setText('');
    if (!(await onAdd(t))) setText((cur) => cur || t);
  };
  return (
    <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        disabled={disabled}
        placeholder="Add a note"
        aria-label="Add a note"
        enterKeyHint="send"
        maxLength={2000}
        className="block h-11 min-w-0 flex-1 rounded-[10px] border border-black/10 bg-white px-3 text-[16px] text-label placeholder:text-tertiary focus:border-brand-500 focus:outline-none focus:ring-4 focus:ring-brand-500/15 disabled:bg-fill"
        data-testid="mod-note-input"
      />
      <Button type="submit" variant="secondary" className="h-11 px-4" disabled={disabled || !text.trim()}>Add</Button>
    </form>
  );
}

function Feed({ feed }: { feed: ModeratorSessionDetail['feed'] }) {
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const last = feed[feed.length - 1];
  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [feed.length, last?.at]);
  return (
    <Panel title="Activity">
      {feed.length === 0 ? (
        <p className="text-[14px] leading-relaxed text-secondary">Clicks, page changes and what is said appear here.</p>
      ) : (
        <div
          ref={box}
          onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}
          className="max-h-[46vh] space-y-1.5 overflow-y-auto overscroll-contain lg:max-h-[320px]"
          aria-label="Activity"
        >
          {feed.map((f, i) => {
            const speech = f.kind === 'transcript.participant' || f.kind === 'transcript.moderator';
            return (
              <div key={`${f.at}-${i}`} className="flex gap-3 text-[13px] leading-snug">
                <span className="w-10 shrink-0 text-right tabular-nums text-tertiary">{clock(f.t)}</span>
                {speech ? <span className="min-w-0 break-words border-l-2 border-black/10 pl-2 text-[14px] text-label">“{f.text}”</span> : <span className="min-w-0 break-words text-secondary">{f.text}</span>}
              </div>
            );
          })}
        </div>
      )}
    </Panel>
  );
}
