// The script column of the moderator console: every step in order, the current one open with what
// to say, the hidden notes, task controls and the answers to record.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, EyeOff, Timer } from 'lucide-react';
import { stepQuestions, type ModeratedLiveState, type ModeratorCommand, type ModeratorSessionDetail, type Question, type Step, type TaskOutcome, type TaskStep } from '@thinkaloud/shared';
import { Button, cn, Textarea } from '../ui/index.tsx';
import { clock, OUTCOME_LABEL } from './lib.ts';

export type Send = (command: ModeratorCommand, label: string) => Promise<boolean>;
export type AnswerValue = { text?: string; value?: number; choices?: string[] };

interface ScriptProps {
  detail: ModeratorSessionDetail;
  /** -1 = intro … steps.length = closing. */
  currentIndex: number;
  /** Controls are off: the session has ended, or it is run by the AI moderator. */
  ended: boolean;
  /** Server clock, ticking. */
  now: number;
  send: Send;
  /** Answers as last reported, with the moderator's unsent-yet choices on top. */
  answers: Record<string, AnswerValue | undefined>;
  onAnswer: (stepId: string, questionId: string, value: AnswerValue) => void;
}

const TYPE_LABEL: Record<Step['type'], string> = {
  instruction: 'Instruction',
  question: 'Question',
  task: 'Task',
  questionnaire: 'Questionnaire',
  interview: 'Interview',
};

export function Script(p: ScriptProps) {
  const { detail, currentIndex } = p;
  const [open, setOpen] = useState<Set<number>>(new Set());
  const currentRef = useRef<HTMLDivElement>(null);
  const first = useRef(true);

  // Follow the session: bring the current step into view when it changes (not on the very first paint).
  useEffect(() => {
    if (first.current) {
      first.current = false;
      if (currentIndex <= 0) return;
    }
    currentRef.current?.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }, [currentIndex]);

  const items: { index: number; title: string; kind: string; step: Step | null; text?: string }[] = [
    { index: -1, title: 'Introduction', kind: 'Intro', step: null, text: detail.protocol.intro },
    ...detail.steps.map((step, index) => ({ index, title: step.title, kind: TYPE_LABEL[step.type] ?? step.type, step })),
    { index: detail.steps.length, title: 'Closing', kind: 'Closing', step: null, text: detail.protocol.closing },
  ];
  let taskNo = 0;

  return (
    <div className="space-y-2.5">
      {items.map((it) => {
        const current = it.index === currentIndex;
        const done = it.index < currentIndex;
        const expanded = current || open.has(it.index);
        const n = it.step?.type === 'task' ? ++taskNo : 0;
        return (
          <div
            key={it.index}
            ref={current ? currentRef : undefined}
            className={cn('scroll-mt-28 rounded-[18px] bg-surface transition-shadow duration-300 ease-apple', current ? 'shadow-[0_1px_2px_rgba(0,0,0,.04),0_4px_20px_rgba(0,0,0,.05)] ring-2 ring-brand-500/70' : 'ring-1 ring-black/[0.04]')}
            data-testid="mod-step"
            data-state={current ? 'current' : done ? 'done' : 'next'}
            data-index={it.index}
          >
            <button
              type="button"
              className="flex min-h-[52px] w-full items-center gap-3 px-4 py-2.5 text-left sm:px-5"
              aria-expanded={expanded}
              disabled={current}
              onClick={() => setOpen((s) => { const n2 = new Set(s); if (n2.has(it.index)) n2.delete(it.index); else n2.add(it.index); return n2; })}
            >
              <span className={cn('flex size-6 shrink-0 items-center justify-center rounded-full text-[12px] font-semibold tabular-nums', current ? 'bg-brand-500 text-white' : done ? 'bg-sys-green/15 text-[#248a3d]' : 'bg-fill text-secondary')} aria-hidden>
                {done ? <Check className="size-3.5" strokeWidth={2.25} /> : it.index < 0 ? '·' : it.index >= detail.steps.length ? '·' : it.index + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className={cn('block truncate text-[16px] tracking-[-0.01em]', current ? 'font-semibold' : 'font-medium', done && !current && 'text-secondary')}>{it.title}</span>
                <span className="block text-[12px] text-tertiary">{n ? `Task ${n}` : it.kind}{current ? ' · Now' : ''}</span>
              </span>
              {!current && <ChevronDown className={cn('size-4 shrink-0 text-tertiary transition-transform duration-200 ease-apple', expanded && 'rotate-180')} strokeWidth={1.75} />}
            </button>
            {expanded && (
              <div className="space-y-5 border-t border-separator px-4 pb-5 pt-4 sm:px-5">
                {it.step ? <StepBody {...p} step={it.step} current={current} /> : <Say>{it.text || <Quiet>Nothing written for this part.</Quiet>}</Say>}
                {!current && (
                  <Button variant="secondary" className="h-11 px-5" disabled={p.ended} onClick={() => void p.send({ type: 'goto', index: it.index }, `Go to “${it.title}”`)}>
                    Go to this step
                  </Button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── Sections ─────────────────────────────────────────────────────────────────

function Label({ children, quiet }: { children: ReactNode; quiet?: boolean }) {
  return <div className={cn('mb-1.5 text-[13px] font-semibold', quiet ? 'text-tertiary' : 'text-secondary')}>{children}</div>;
}
const Quiet = ({ children }: { children: ReactNode }) => <span className="text-[14px] text-tertiary">{children}</span>;

function Say({ children, label = 'Say' }: { children: ReactNode; label?: string }) {
  return (
    <section>
      <Label>{label}</Label>
      <div className="whitespace-pre-wrap text-[17px] leading-[1.5] text-label">{children}</div>
    </section>
  );
}

function DontSay({ children }: { children: ReactNode }) {
  return (
    <section className="rounded-[12px] bg-fill px-3.5 py-3">
      <div className="mb-1 flex items-center gap-1.5 text-[12px] font-semibold text-tertiary">
        <EyeOff className="size-3.5" strokeWidth={1.75} />
        Don't say
      </div>
      <div className="whitespace-pre-wrap text-[14px] leading-relaxed text-secondary">{children}</div>
    </section>
  );
}

function StepBody(p: ScriptProps & { step: Step; current: boolean }) {
  const { step, current } = p;
  // The real questions of the step (ids as the server stores them), incl. SEQ and standard instruments.
  const questions = stepQuestions(step, 'en');
  switch (step.type) {
    case 'instruction':
      return (
        <>
          <Say>{step.script}</Say>
          {step.endWhenClosed ? <Quiet>The app opens its guided tour now. Let them go through it themselves; the activity list says when it has closed, then press Next.</Quiet> : step.showApp && <Quiet>The app is visible during this step{step.exploreSeconds ? ` (about ${step.exploreSeconds} s to look around)` : ''}.</Quiet>}
        </>
      );
    case 'question': {
      const q = questions[0] ?? step.question;
      return (
        <>
          <Say>{q.prompt}</Say>
          {q.intent && <DontSay>{q.intent}</DontSay>}
          <section>
            <Label>Record the answer</Label>
            <QuestionInput {...p} stepId={step.id} q={q} hidePrompt />
          </section>
        </>
      );
    }
    case 'task':
      return (
        <>
          <Say>{step.instruction}</Say>
          {step.successCriteria && <DontSay>{step.successCriteria}</DontSay>}
          {current && <TaskControls {...p} step={step} />}
          {step.probes && step.probes.length > 0 && (
            <section>
              <Label>Optional follow-ups, after the task</Label>
              <ul className="space-y-1.5 text-[15px] leading-relaxed text-label">
                {step.probes.map((x, i) => <li key={i} className="flex gap-2"><span className="text-tertiary">–</span><span>{x}</span></li>)}
              </ul>
            </section>
          )}
          {questions.length > 0 && <Questions {...p} stepId={step.id} questions={questions} label="Questions to record, after the task" />}
        </>
      );
    case 'questionnaire':
      return questions.length > 0 ? <Questions {...p} stepId={step.id} questions={questions} label="Ask and record" /> : <Quiet>This questionnaire has no questions.</Quiet>;
    case 'interview':
      return (
        <>
          {step.goal && <DontSay>{step.goal}</DontSay>}
          <section>
            <Label>Say</Label>
            <ol className="space-y-5">
              {questions.map((q, i) => (
                <li key={q.id} className="flex gap-3">
                  <span className="w-5 shrink-0 pt-0.5 text-right text-[15px] tabular-nums text-tertiary">{i + 1}</span>
                  <div className="min-w-0 flex-1">
                    <div className="whitespace-pre-wrap text-[17px] leading-[1.5] text-label">{q.prompt}</div>
                    <div className="mt-2"><QuestionInput {...p} stepId={step.id} q={q} hidePrompt /></div>
                  </div>
                </li>
              ))}
            </ol>
          </section>
        </>
      );
  }
}

function Questions(p: ScriptProps & { stepId: string; questions: Question[]; label: string }) {
  return (
    <section>
      <Label>{p.label}</Label>
      <div className="space-y-5">
        {p.questions.map((q) => <QuestionInput key={q.id} {...p} q={q} />)}
      </div>
    </section>
  );
}

// ── Task controls ────────────────────────────────────────────────────────────

const OUTCOMES: { outcome: Exclude<TaskOutcome, 'timeout'>; tone: string }[] = [
  { outcome: 'success', tone: 'text-[#248a3d]' },
  { outcome: 'partial', tone: 'text-[#c93400]' },
  { outcome: 'failure', tone: 'text-[#d70015]' },
  { outcome: 'abandoned', tone: 'text-secondary' },
];

function TaskControls({ detail, step, send, ended, now }: ScriptProps & { step: TaskStep }) {
  const state: ModeratedLiveState | null = detail.state && detail.state.stepId === step.id ? detail.state : null;
  const result = detail.taskResults.find((r) => r.stepId === step.id);
  const phase = state?.taskPhase ?? (result ? 'post' : null);
  const outcome = state?.taskOutcome ?? result?.outcome ?? null;
  const assists = state?.assists ?? { general: 0, direct: 0 };
  const score = assists.direct > 0 ? 0 : assists.general > 0 ? 1 : 2;
  // Which ladder lines were ticked off on this device (the server only keeps counts).
  const [said, setSaid] = useState<Set<string>>(new Set());
  const [pendingOutcome, setPendingOutcome] = useState<TaskOutcome | null>(null);
  useEffect(() => {
    setPendingOutcome(null);
  }, [phase, outcome]);

  const running = phase === 'active' && state?.taskStartedAt != null;
  const elapsed = running ? now - (state?.taskStartedAt ?? now) : phase === 'post' && result?.durationMs != null ? result.durationMs : null;
  const over = step.timeLimitSec != null && elapsed != null && elapsed > step.timeLimitSec * 1000;
  const ladder = step.assistance;
  const hasLadder = !!ladder && (ladder.generalPrompts.length > 0 || !!ladder.directCue);
  const helpText = assists.general + assists.direct === 0 ? 'No help given' : [assists.general && `${assists.general} general`, assists.direct && `${assists.direct} direct`].filter(Boolean).join(', ');
  const assist = (level: 'general' | 'direct', text: string | undefined, key: string) => {
    setSaid((s) => new Set(s).add(key));
    void send({ type: 'assist', level, ...(text ? { text } : {}) }, level === 'general' ? 'General hint' : 'Direct cue');
  };

  return (
    <section className="rounded-[14px] bg-canvas p-3.5 sm:p-4">
      {/* Timer */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex items-center gap-2">
          <Timer className={cn('size-[18px]', running ? 'text-brand-500' : 'text-tertiary')} strokeWidth={1.75} />
          <span className={cn('text-[28px] font-semibold leading-none tracking-[-0.02em] tabular-nums', over ? 'text-[#c93400]' : elapsed == null ? 'text-tertiary' : 'text-label')} aria-label="Task time">
            {elapsed == null ? '0:00' : clock(elapsed)}
          </span>
          {step.timeLimitSec != null && <span className="text-[13px] tabular-nums text-tertiary">of {clock(step.timeLimitSec * 1000)}</span>}
        </div>
        {phase === 'briefing' && (
          <>
            <span className="text-[13px] text-secondary">Starts with their first click</span>
            <Button variant="subtle" className="ml-auto h-11 px-5" disabled={ended} onClick={() => void send({ type: 'task_start' }, 'Start timer')} data-testid="mod-start-timer">Start timer</Button>
          </>
        )}
        {phase === 'post' && <span className="text-[13px] text-secondary">Stopped</span>}
      </div>
      {state?.ruleHit && <p className="mt-2 text-[13px] leading-relaxed text-[#248a3d]">Reached the goal automatically: {state.ruleHit}</p>}

      {/* Hints */}
      {phase !== 'post' && (
        <div className="mt-4">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <Label>If they are stuck</Label>
            <span className="text-[12px] tabular-nums text-secondary">
              {helpText} · score {score} of 2
            </span>
          </div>
          {hasLadder && ladder ? (
            <div className="overflow-hidden rounded-[12px] bg-surface ring-1 ring-black/[0.04]">
              {ladder.generalPrompts.map((text, i) => (
                <HintRow key={i} text={text} done={said.has(`g${i}`)} action="Said it" disabled={ended} onClick={() => assist('general', text, `g${i}`)} first={i === 0} />
              ))}
              {ladder.directCue && (
                <HintRow text={ladder.directCue} caption="Direct cue, last resort (score 0)" done={said.has('d')} action="Gave direct cue" disabled={ended} onClick={() => assist('direct', ladder.directCue, 'd')} first={ladder.generalPrompts.length === 0} />
              )}
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" className="h-11 bg-surface px-4" disabled={ended} onClick={() => assist('general', undefined, 'gx')}>Gave a general hint</Button>
              <Button variant="secondary" className="h-11 bg-surface px-4" disabled={ended} onClick={() => assist('direct', undefined, 'dx')}>Gave a direct cue</Button>
            </div>
          )}
          <p className="mt-1.5 text-[12px] text-tertiary">2 = no help, 1 = general hint, 0 = direct cue.</p>
        </div>
      )}

      {/* Outcome */}
      <div className="mt-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <Label>{phase === 'post' ? 'Recorded outcome' : 'How did it end?'}</Label>
          {phase === 'post' && <span className="text-[12px] tabular-nums text-secondary">{helpText} · score {score} of 2</span>}
        </div>
        <OutcomeButtons selected={pendingOutcome ?? (phase === 'post' ? outcome : null)} disabled={ended} testIds onPick={(o) => { setPendingOutcome(o); void send({ type: 'task_end', outcome: o }, OUTCOME_LABEL[o]).then((ok) => { if (!ok) setPendingOutcome(null); }); }} />
        {phase === 'post' && (
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
            <Button variant="secondary" className="h-11 bg-surface px-5" disabled={ended} onClick={() => void send({ type: 'task_reopen' }, 'Reopen task')}>Reopen task</Button>
            <span className="text-[12px] text-tertiary">{outcome === 'timeout' ? 'Time ran out. ' : ''}Tap another outcome to correct it.</span>
          </div>
        )}
      </div>
    </section>
  );
}

export function OutcomeButtons({ selected, onPick, disabled, testIds }: { selected: TaskOutcome | null; onPick: (o: TaskOutcome) => void; disabled?: boolean; testIds?: boolean }) {
  return (
    <div className="grid grid-cols-2 gap-2">
      {OUTCOMES.map(({ outcome: o, tone }) => (
        <button
          key={o}
          type="button"
          disabled={disabled}
          aria-pressed={selected === o}
          onClick={() => onPick(o)}
          className={cn(
            'min-h-12 rounded-[12px] px-3 py-2 text-[15px] font-medium transition-all duration-200 ease-apple focus:outline-none focus-visible:ring-4 focus-visible:ring-brand-500/30 active:scale-[0.98] disabled:opacity-50',
            selected === o ? 'bg-brand-500 text-white' : cn('bg-surface ring-1 ring-black/[0.06] hover:bg-white', tone),
          )}
          data-testid={testIds ? `mod-outcome-${o}` : undefined}
        >
          {OUTCOME_LABEL[o]}
        </button>
      ))}
    </div>
  );
}

function HintRow({ text, caption, done, action, onClick, disabled, first }: { text: string; caption?: string; done: boolean; action: string; onClick: () => void; disabled: boolean; first: boolean }) {
  return (
    <div className={cn('flex items-center gap-3 px-3.5 py-2.5', !first && 'border-t border-separator')}>
      <div className="min-w-0 flex-1">
        {caption && <div className="text-[12px] text-tertiary">{caption}</div>}
        <div className={cn('text-[15px] leading-snug', done ? 'text-secondary' : 'text-label')}>{text}</div>
      </div>
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        className={cn('inline-flex h-11 shrink-0 items-center gap-1.5 rounded-full px-4 text-[14px] font-medium transition-colors duration-200 ease-apple focus:outline-none focus-visible:ring-4 focus-visible:ring-brand-500/30 disabled:opacity-50', done ? 'bg-sys-green/12 text-[#248a3d]' : 'bg-fill text-label hover:bg-black/[0.07]')}
      >
        {done && <Check className="size-4" strokeWidth={2} />}
        {action}
      </button>
    </div>
  );
}

// ── Answers ──────────────────────────────────────────────────────────────────

const chip = (on: boolean) =>
  cn(
    'min-h-11 rounded-[10px] px-3 text-[15px] font-medium tabular-nums transition-all duration-200 ease-apple focus:outline-none focus-visible:ring-4 focus-visible:ring-brand-500/30 active:scale-[0.97] disabled:opacity-50',
    on ? 'bg-brand-500 text-white' : 'bg-fill text-label hover:bg-black/[0.07]',
  );

function QuestionInput({ q, stepId, answers, onAnswer, ended, hidePrompt }: ScriptProps & { q: Question; stepId: string; hidePrompt?: boolean }) {
  const a = answers[`${stepId}::${q.id}`];
  const set = (v: AnswerValue) => onAnswer(stepId, q.id, v);
  const options = q.options ?? [];
  return (
    <div>
      {!hidePrompt && <div className="mb-2 text-[16px] leading-snug text-label">{q.prompt}</div>}
      {!hidePrompt && q.intent && <div className="mb-2 text-[13px] leading-relaxed text-tertiary">Don't say: {q.intent}</div>}
      {q.kind === 'rating' && <Rating q={q} value={a?.value} onPick={(value) => set({ value })} disabled={ended} />}
      {q.kind === 'yes_no' && (
        <div className="flex gap-2" role="group" aria-label={q.prompt}>
          {(['Yes', 'No'] as const).map((o) => {
            const v = o === 'Yes' ? 1 : 0;
            return <button key={o} type="button" disabled={ended} aria-pressed={a?.value === v} onClick={() => set({ value: v, choices: [o] })} className={cn(chip(a?.value === v), 'flex-1')}>{o}</button>;
          })}
        </div>
      )}
      {(q.kind === 'single_choice' || q.kind === 'multi_choice') && (
        <div className="flex flex-wrap gap-2" role="group" aria-label={q.prompt}>
          {options.map((o) => {
            const sel = new Set(a?.choices ?? []);
            const on = sel.has(o);
            return (
              <button
                key={o}
                type="button"
                disabled={ended}
                aria-pressed={on}
                onClick={() => {
                  let next: string[];
                  if (q.kind === 'multi_choice') {
                    if (on) sel.delete(o);
                    else sel.add(o);
                    next = options.filter((x) => sel.has(x));
                  } else next = [o];
                  set({ choices: next, ...(next.length ? { value: options.indexOf(next[0]) } : {}) });
                }}
                className={cn(chip(on), 'text-left')}
              >
                {o}
              </button>
            );
          })}
        </div>
      )}
      {q.kind === 'number' && <NumberAnswer value={a?.value} onSave={(value) => set({ value })} disabled={ended} label={q.prompt} />}
      {q.kind === 'open' && <OpenAnswer value={a?.text} onSave={(text) => set({ text })} disabled={ended} label={q.prompt} />}
    </div>
  );
}

function Rating({ q, value, onPick, disabled }: { q: Question; value: number | undefined; onPick: (v: number) => void; disabled: boolean }) {
  const min = q.scale?.min ?? 1;
  const max = q.scale?.max ?? 5;
  const step = q.scale?.step && q.scale.step > 0 ? q.scale.step : 1;
  const pts: number[] = [];
  for (let v = min; v <= max + 1e-9 && pts.length < 101; v += step) pts.push(Math.round(v * 1000) / 1000);
  return (
    <div>
      <div className={cn('gap-1.5', pts.length <= 11 ? 'flex' : 'grid grid-cols-[repeat(auto-fill,minmax(44px,1fr))]')} role="radiogroup" aria-label={q.prompt}>
        {pts.map((v) => (
          <button key={v} type="button" role="radio" aria-checked={value === v} disabled={disabled} onClick={() => onPick(v)} className={cn(chip(value === v), 'min-w-0 flex-1 px-0')}>
            {v}
          </button>
        ))}
      </div>
      {(q.scale?.minLabel || q.scale?.maxLabel) && (
        <div className="mt-1 flex justify-between gap-4 text-[12px] text-tertiary">
          <span>{q.scale?.minLabel}</span>
          <span className="text-right">{q.scale?.maxLabel}</span>
        </div>
      )}
    </div>
  );
}

function NumberAnswer({ value, onSave, disabled, label }: { value: number | undefined; onSave: (v: number) => void; disabled: boolean; label: string }) {
  const [text, setText] = useState(value != null ? String(value) : '');
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (!dirty) setText(value != null ? String(value) : '');
  }, [value, dirty]);
  const save = () => {
    const n = Number(text);
    if (!dirty || text.trim() === '' || !Number.isFinite(n)) return;
    setDirty(false);
    if (n !== value) onSave(n);
  };
  return (
    <input
      type="number"
      inputMode="decimal"
      aria-label={label}
      value={text}
      disabled={disabled}
      onChange={(e) => { setText(e.target.value); setDirty(true); }}
      onBlur={save}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      placeholder="Number"
      className="block h-11 w-36 rounded-[10px] border border-black/10 bg-white px-3 text-[16px] tabular-nums text-label placeholder:text-tertiary focus:border-brand-500 focus:outline-none focus:ring-4 focus:ring-brand-500/15 disabled:bg-fill"
    />
  );
}

function OpenAnswer({ value, onSave, disabled, label }: { value: string | undefined; onSave: (v: string) => void; disabled: boolean; label: string }) {
  const [text, setText] = useState(value ?? '');
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (!dirty) setText(value ?? '');
  }, [value, dirty]);
  const save = () => {
    if (!dirty) return;
    setDirty(false);
    const t = text.trim();
    if (t && t !== (value ?? '')) onSave(t);
  };
  return (
    <div>
      <Textarea aria-label={label} value={text} disabled={disabled} onChange={(e) => { setText(e.target.value); setDirty(true); }} onBlur={save} placeholder="Answer in your words (optional — it is in the recording)" className="min-h-[72px] text-[16px]" />
      {dirty && text.trim() && <Button variant="secondary" className="mt-2 h-11 px-5" onClick={save}>Save answer</Button>}
    </div>
  );
}
