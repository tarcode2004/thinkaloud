// ─────────────────────────────────────────────────────────────────────────────
// SessionRunner — the single source of truth for the participant session.
// Owns the step state machine, validates every moderator tool call against the
// active step, evaluates deterministic success rules, watches app behaviour
// (probe), triggers neutral nudges/probes, and logs everything to EventQueue.
// The AI moderator only ever sees the CURRENT step via briefs (shared/moderator.ts).
// ─────────────────────────────────────────────────────────────────────────────
import {
  buildBrief,
  taskNumber,
  buildModeratorInstructions,
  describeScale,
  followUpBudget,
  isDontKnow,
  speakableText,
  languageName,
  meanLogprob,
  parseRecordAnswer,
  quietNeededMs,
  turnDecision,
  wrapUpDecision,
  isDirectQuestion,
  questionReplyOverdue,
  replyInstruction,
  resumeOrientation,
  skipReminderAllowed,
  stuckPromptAllowed,
  taskStartFallbackDue,
  DEFAULT_PACING,
  ANSWER_SILENCE_AFTER_REPROMPT_MS,
  ANSWER_SILENCE_MS,
  WRAP_SILENCE_MS,
  MODERATOR_TOOLS,
  nextAssistance,
  observationWatchList,
  questionnaireOnScreen,
  resumeFrom,
  stepQuestions,
  type AssistAction,
  type BriefContext,
  type ConsentRecord,
  type ElementDescriptor,
  type ModeratedLiveState,
  type ModeratorBrief,
  type ModeratorCommand,
  type Pacing,
  type PointBatchData,
  type Question,
  type RealtimeProvider,
  type SessionProgress,
  type StartSessionResponse,
  type Step,
  type SuccessRule,
  type TaskOutcome,
  type TaskStep,
} from '@thinkaloud/shared';
import { pApi, type SessionAuth } from './api.ts';
import { CaptionPacer } from './captionPacer.ts';
import { EventQueue, RrwebUploader } from './eventQueue.ts';
import { LevelMeter, MixedRecorder } from './media.ts';
import { ProbeBridge, type ProbeEvent } from './probeBridge.ts';
import { RealtimeClient, type FunctionCall, type RealtimeStatus } from './realtime.ts';
import { addressedToModerator, clickRuleMatches, describeElement, isReadingOf, urlMatches } from './rules.ts';
import { ObservationTracker, type ObservationContext } from './observations.ts';
import { isNoiseTranscript, wordCount } from './noise.ts';
import { apiUrl } from '../lib/api.ts';
import type { EyeTracker } from './eyetracking.ts';

export type RunnerMode = 'voice' | 'text' | 'manual';
export type OrbState = 'connecting' | 'listening' | 'user' | 'assistant' | 'thinking' | 'muted' | 'offline';
/**
 * What the participant should know about the conversation right now (shown as text next to the orb).
 * `heard`: they finished speaking and the moderator is preparing its reply; `slow`: that is taking
 * unusually long (so they don't repeat themselves); `your_turn`: the moderator is waiting for them.
 */
export type VoiceStatus = 'connecting' | 'muted' | 'offline' | 'paused' | 'on_hold' | 'speaking' | 'listening' | 'heard' | 'thinking' | 'slow' | 'your_turn' | 'idle';
/** They seem finished and have been quiet this long: the moderator asks "Is that all for this task?". */
const FINISH_ASK_QUIET_MS = 3500;
/** After this long without a reply, the status says so. */
const SLOW_REPLY_MS = 6000;
export type TaskPhase = 'briefing' | 'active' | 'post';
export type AppStatus = 'none' | 'loading' | 'ready' | 'crashed' | 'limited';
/** Quiet-phase classification of a participant utterance. */
export type TurnLabel = 'DONE' | 'DELIVERED' | 'SKIP' | 'STUCK' | 'ADDRESSED' | 'NO';

export interface Caption {
  id: string;
  role: 'moderator' | 'participant';
  text: string;
  final: boolean;
  /** Step index the caption belongs to. */
  step: number;
}

export interface AnswerValue {
  text?: string;
  value?: number;
  choices?: string[];
  /** "I don't know" / "not sure" / skipped on screen. */
  declined?: boolean;
  source: 'voice' | 'screen' | 'text';
}

export interface CardState {
  kind: 'question' | 'questionnaire';
  stepId: string;
  title?: string;
  questions: Question[];
  /** For one-at-a-time cards. */
  activeQuestionId?: string;
  submitted?: boolean;
}

export interface RunnerState {
  mode: RunnerMode;
  conn: RealtimeStatus | 'none';
  orb: OrbState;
  status: VoiceStatus;
  muted: boolean;
  /**
   * The participant paused the session (the Pause button, or by asking the moderator): nothing they
   * say is listened to, the moderator is silent and no task time or time limit runs until they resume.
   */
  paused: boolean;
  /** Voice mode, microphone muted, and the moderator is waiting for a spoken reply: the question is held (never skipped for silence). */
  micHint: boolean;
  /** -1 intro, steps.length closing */
  index: number;
  total: number;
  step: Step | null;
  /** The current step's position among the study's tasks ("Task 2 of 4"). */
  taskNo: { n: number; total: number } | null;
  taskPhase: TaskPhase | null;
  taskStartedAt: number | null;
  taskDeadline: number | null;
  appVisible: boolean;
  appStatus: AppStatus;
  card: CardState | null;
  answers: Record<string, AnswerValue>;
  captions: Caption[];
  /** Waiting for the moderator to react to a button press. */
  pendingAction: string | null;
  /** "I'm done" may have been pressed by accident: the participant can still go back to the task. */
  canResume: boolean;
  /** Text shown in manual (no-AI) mode. */
  manualPrompt: string | null;
  manualError: string | null;
  notice: string | null;
  exploreEndsAt: number | null;
  ended: boolean;
  recording: boolean;
  /** The app iframe: `key` changes to remount it (fresh renderer process); `src` null = unmounted. */
  appFrame: { key: number; src: string | null };
  engine: EngineState;
  /**
   * The connection as the participant should see it: `offline` = this device has no internet (the
   * session is paused and continues by itself); `voice` = only the moderator's voice connection
   * dropped and is being restored.
   */
  link: LinkState;
  /** A person moderates this session (no AI voice): the page records, transcribes and shows the task. */
  moderated: boolean;
  /** Moderated sessions: the speech-to-text connection. */
  transcription: 'on' | 'connecting' | 'off';
  /** Moderated sessions: a success rule of the current task matched (told to the moderator only). */
  ruleHit: string | null;
}

export type LinkState = 'ok' | 'offline' | 'voice';

/** Owner previews: which realtime backend moderates, and how fast it answers (for comparing). */
export interface EngineState {
  current: RealtimeProvider | null;
  /** Backends the server offers to this session (more than one only in owner previews). */
  available: RealtimeProvider[];
  switching: boolean;
  /** Participant finished speaking → moderator audible, per backend (last and median, ms). */
  replies: Partial<Record<RealtimeProvider, { last: number; median: number; n: number }>>;
}

/**
 * Continue a session after a page reload / reopened tab (resumeStore.ts, `GET …/resume`). Resuming is
 * at step granularity: completed steps are never repeated and saved answers are never asked again;
 * the step the participant was on starts again (a running task is announced again and keeps the time
 * already spent on it; a task whose outcome is recorded continues with its remaining questions).
 */
export interface RunnerResume {
  progress: SessionProgress;
  /** Step to continue at: the later of the server's record and this browser's own. */
  stepIndex: number;
  /** When the session began (server clock). */
  startedAt: number;
  /** Session clock (ms since the session began, by the server's clock) at the moment `at` (performance.now). */
  elapsedMs: number;
  at: number;
}

export interface RunnerOptions {
  auth: SessionAuth;
  start: StartSessionResponse;
  consent: ConsentRecord;
  mic: MediaStream | null;
  audioEl: HTMLAudioElement;
  eye?: EyeTracker | null;
  /** Called when the session finished normally. */
  onFinished: (redirectUrl: string | null) => void;
  /** Force manual mode (no AI) — e.g. realtime unavailable. */
  forceManual?: boolean;
  /** Eye-tracking calibration result (logged as eyetracking.calibrated at start). */
  calibration?: { errorPx: number; points: number } | null;
  /** The participant agreed to eye tracking but it is not used in this session (logged as eyetracking.disabled; no gaze is captured). */
  eyeDisabled?: { reason: 'poor_calibration' | 'skipped' | 'unavailable'; errorPx?: number; attempts?: number } | null;
  /** Set when this page continues a session that already began. */
  resume?: RunnerResume | null;
  /** The runner entered a step, or is still running (about every 20 s): keeps the resume record fresh. */
  onProgress?: (stepIndex: number) => void;
}

/** An open answer of at least this many words is an answer, whatever the model thinks of it. */
const SUBSTANTIVE_WORDS = 6;
/** A question whose reading was cut off still takes a spoken answer of at least this many words (the card shows it). */
const CUT_OFF_ANSWER_WORDS = 4;
/** Every question of the step is answered: the runner moves on after this much quiet (the model is not waited for). */
const ADVANCE_GRACE_MS = 2500;
/** Waiting on the model with nothing pending for this long: the runner acts itself. */
const STALL_MS = 12_000;
/** The server VAD says "speaking" but the local microphone has been quiet this long: not speaking. */
const SERVER_VAD_STUCK_MS = 4000;
/** A speech segment whose transcript never arrived stops counting as speech after this long. */
const SEGMENT_STALE_MS = 8000;

/** Silence nudges per task step (with backoff), then quiet. */
/** A step that waits for the app's guided tour goes on without it when it has not opened by then. */
const OVERLAY_MISSING_MS = 45_000;
const MAX_NUDGES = 3;
/** App interaction this recent means the participant is working: no nudge, silence clock restarts. */
const INTERACTION_GRACE_MS = 10_000;
/** After the nudge cap: one "keep going or move on?" check-in after this much silence + inactivity. */
const CHECK_IN_SILENCE_MS = 90_000;
const akey = (stepId: string, qid: string) => `${stepId}::${qid}`;

/**
 * The "I'm done" wrap-up window. Opened by the Done button, by a verbal "I'm done", when the
 * participant has delivered what a tell/explain task asked for, or when the model calls
 * set_task_outcome on its own. The outcome is only recorded once the participant has finished
 * talking (held tool output), so their answer is never cut off by "Thanks".
 */
interface WrapUp {
  source: 'button' | 'verbal' | 'delivered' | 'model';
  phase: 'asking' | 'listening' | 'judging';
  openedAt: number;
  /** When the listening window started (the question finished). */
  listenFrom: number;
  questionHeard: boolean;
  /** The "how did it go" question was requested (deferred while the participant is still talking). */
  askSent: boolean;
  /** Meaningful (non-noise) participant utterances in this window. */
  heard: string[];
  lastHeardAt: number;
  typed: boolean;
  /** A speech segment ended but its transcript has not arrived yet. */
  transcriptPending: boolean;
  judgeAt: number;
  judgeRequests: number;
  /** Held set_task_outcome calls, released when the participant has finished. */
  waiters: (() => void)[];
  ack: string;
  /** "How do you feel that went?" was asked a second time after a long silence. */
  reasked: boolean;
  /** When the question's audio started (performance.now): only speech from then on can answer it. */
  askAudibleAt: number;
  /** They replied with a question once and got a plain answer. */
  clarified?: boolean;
  /** moderation.taskWrapUp === false: "How do you feel that went?" is not asked; the outcome is judged at once. */
  noAsk?: boolean;
}

/**
 * The answer window outside quiet phases: every reply to the moderator (an interview answer, an
 * open or closed question, a post-task question, a question back). The realtime VAD never ends the
 * turn (create_response is off); the runner responds once the participant has finished, so a
 * thinking pause in the middle of an answer is never taken as its end.
 */
interface Turn {
  /** Only speech that started after this (performance.now) belongs to the turn. */
  listenFrom: number;
  heard: string[];
  lastHeardAt: number;
  typed: boolean;
  /** A speech segment of this turn ended but its transcript has not arrived yet. */
  transcriptPending: boolean;
  /** Nothing new to respond to (responded already, or nothing said yet). */
  responded: boolean;
  /** Open question re-read once after a long silence. */
  reprompted: boolean;
}

/** A participant utterance (performance.now times). */
interface Utterance {
  text: string;
  start: number;
  stepId: string | null;
  typed: boolean;
}

/**
 * Text from the tested website or the participant, quoted inside a system message to the model:
 * kept on one line, and it can never pose as one of the runner's own markers ([STEP], [EVENT], …).
 */
const quoteSafe = (text: string) => text.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\[\s*(STEP|EVENT|TRIGGER|ASSIST|APP)\s*\]/gi, '($1)');

/** A typed "I'm done" (English fast path; other wordings and languages go through the classifier). */
const TYPED_DONE = /^\s*(done|finished)\s*[.!]*\s*$|\b(i('| a)?m (done|finished)|i think i('| a)?m done|i found it|found it|that'?s it|done now)\b/i;

export const engineName = (p: RealtimeProvider | null | undefined) => (p === 'openai' ? 'OpenAI Realtime' : p === 'openrealtime' ? 'OpenRealtime' : 'the current voice');

export class SessionRunner {
  readonly queue: EventQueue;
  readonly bridge: ProbeBridge;
  private rrweb: RrwebUploader;
  private rt: RealtimeClient | null = null;
  /** Backend asked for (owner previews); undefined = the server's default. */
  private provider: RealtimeProvider | undefined;
  /** The next onReady is a deliberate backend switch (not a dropped connection). */
  private engineSwitch: { cutText: string | null; owed: boolean } | null = null;
  private replySamples = new Map<RealtimeProvider, number[]>();
  /** Server audio positions of each speech item (ms): how long the speech behind a transcript was. */
  private speechSpans = new Map<string, { start?: number; end?: number }>();
  /** The moderator's last turn, cut off by the server VAD (barge-in): resumed if that "speech" was noise. */
  private cutTurn: { full: string; heard: string; index: number; at: number } | null = null;
  /** The speech that cut `cutTurn` turned out to be noise: the rest is said as soon as nobody is talking. */
  private cutResumeReason: string | null = null;
  /** What of the intro was audible so far (it may be spread over cut-off turns). */
  private introHeardText = '';
  private introGateRejects = 0;
  /** The last moderator segment committed by the caption pacer (full text, and what was heard of it). */
  private lastCommit: { full: string; text: string } | null = null;
  /** Moderator captions revealed in step with the audible voice. */
  private pacer: CaptionPacer | null = null;
  private recorder: MixedRecorder | null = null;
  micMeter: LevelMeter | null = null;
  remoteMeter: LevelMeter | null = null;
  private steps: Step[];
  private state: RunnerState;
  private listeners = new Set<() => void>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private iframe: HTMLIFrameElement | null = null;
  private disposed = false;

  // per-step bookkeeping
  private skipped = new Set<string>();
  private followUpsUsed = 0;
  private followUpQuestionId: string | null = null;
  private heardSinceStep = false;
  private questionnaireSubmitted = false;
  private stepEnteredAt = 0;
  private briefDelivered = false;
  /** The moderator actually read the current task instruction (gates the 'briefed' task start). */
  private instructionHeard = false;
  private briefingHeardText = '';
  private exploreTimer: ReturnType<typeof setTimeout> | null = null;
  private exploreDone = false;
  /** `endWhenClosed`: when the app's overlay (its guided tour) was first seen, and polls without it since. */
  private overlaySeenAt = 0;
  private overlayGone = 0;
  private overlayDone = false;
  private overlayPollBusy = false;

  // task bookkeeping
  private taskWallStart = 0;
  private taskOutcome: { outcome: TaskOutcome; source: 'rule' | 'ai' | 'participant' } | null = null;
  private doneRequested = false;
  private taskEndedAt = 0;
  private ignoreNavUntil = 0;
  /** Only the runner's own start-path navigation is ignored by URL rules (not the participant's clicks). */
  private ignoreNavPath = '';
  private domPollBusy = false;
  private taskActivateTimer: ReturnType<typeof setTimeout> | null = null;

  // conversation / timing
  private quiet = false;
  /**
   * Last participant speech that was (or may still turn out to be) real. Segments reported by the
   * server VAD count while their transcript is outstanding; one that turns out to be noise stops
   * counting, so noise never resets the "participant has finished" clocks.
   */
  private confirmedSpeechAt = 0;
  private pendingSpeech = new Map<string, { start: number; stop?: number; prevInput: number; prevStop: number }>();
  private get lastUserSpeech(): number {
    let t = this.confirmedSpeechAt;
    const now = performance.now();
    for (const seg of this.pendingSpeech.values()) {
      if (seg.stop != null && now - seg.stop > SEGMENT_STALE_MS) continue;
      t = Math.max(t, seg.stop ?? seg.start);
    }
    return t;
  }
  private lastAssistantAudio = 0;
  private lastTrigger = 0;
  private nudgesThisTask = 0;
  private checkInDone = false;
  // Assistance ladder of the current task (TaskStep.assistance) and its soft time limit.
  private assistGeneral = 0;
  private assistDirect = false;
  private lastAssistTaskMs: number | null = null;
  private taskActivatedPerf = 0;
  /** Last click / navigation / typing in the app (performance.now). */
  private lastInteraction = 0;
  private lastAppAction = 0;
  private userSpeechStartT: number | null = null;
  private appFeed: string[] = [];
  private recentNavs: { path: string; at: number }[] = [];
  private recentDead: number[] = [];
  private recentPops: number[] = [];
  private recentErrors: number[] = [];
  /** Notable behaviour seen during the current task (by kind), asked about after the task. */
  private observed = new Map<string, string>();
  private behaviourProbeAsked = false;
  private lastClickDesc = '';
  private crashReported = false;
  private crashAt = 0;
  private crashNoticePending = false;
  private helloTimer: ReturnType<typeof setTimeout> | null = null;
  private transcriptLog: { role: string; text: string }[] = [];
  private closingSpoken = false;
  private closingAttempts = 0;
  private closingRequestedAt = 0;
  private closingCheck: ReturnType<typeof setTimeout> | null = null;
  /** Ends the session if the closing never gets said at all (a dead connection must not strand the participant). */
  private closingWatchdog: ReturnType<typeof setInterval> | null = null;
  private finishing = false;
  private gazeBuf: [number, number, number][] = [];
  private captionSeq = 0;
  private awaitingReplyUntil = 0;
  /** `${stepId}::${questionId}` of spoken questions the moderator has fully read out. */
  private askedQuestions = new Set<string>();
  /** Quiet-phase turn-taking decisions (debug / tests). */
  readonly turnChecks: { text: string; addressed: boolean; label: TurnLabel; via: string; verdict: string | null; at: number }[] = [];
  private wrap: WrapUp | null = null;
  private wrapTimer: ReturnType<typeof setInterval> | null = null;
  /** "You can skip" reminder given in this task / STUCK utterances heard. */
  private skipReminded = false;
  private stuckCount = 0;
  /** How often each question of the current step was read out (`stepId::qid`). */
  private askCounts = new Map<string, number>();
  /** Questions re-read once after a long silence (`stepId::qid`). */
  private silencePrompted = new Set<string>();
  /** Voice mode: a question's card appears when the moderator starts reading it (`stepId::qid`), not before. */
  private cardRevealed = new Set<string>();
  private cardRevealTimer: ReturnType<typeof setTimeout> | null = null;
  private lastDirectedAt = 0;
  private lastResponseStartAt = 0;
  private lastSpeechStopAt = 0;
  /** End of the participant's last utterance or typed message (performance.now). */
  private lastParticipantInput = 0;
  /** Quiet-phase classifications in flight for an utterance that answers the moderator. */
  private addressPending = 0;
  private lastAssistantAudioStart = 0;
  private nudgePending = false;
  /** When each realtime input item's speech started (performance.now). */
  private speechStarts = new Map<string, number>();
  private utterances: Utterance[] = [];
  /** Counts participant utterances (spoken or typed); `answerSeq`: its value when each answer was last stored. */
  private utterSeq = 0;
  private answerSeq = new Map<string, number>();
  /** When the last answer was stored, by any means (performance.now). */
  private lastAnswerAt = 0;
  /** A moderator response whose audio must not be heard (it re-asks an answered question). */
  private blockedRid: string | null = null;
  private reaskGuard: { key: string; q: Question } | null = null;
  private turn: Turn = { listenFrom: 0, heard: [], lastHeardAt: 0, typed: false, transcriptPending: false, responded: true, reprompted: false };
  /** When each spoken question (`stepId::qid`) had been read out completely (performance.now). */
  private questionHeardAt = new Map<string, number>();
  /** When each question (`stepId::qid`) was put to the participant: its card appeared (performance.now). */
  private questionPutAt = new Map<string, number>();
  /** What the participant has heard of each question so far (a reading may be spread over cut-off turns). */
  private questionHeardText = new Map<string, string>();
  /** A finished answer turn handed to the model: until it acts, the runner watches (re-ask guard, stall watchdog). */
  private owed: { at: number; key: string; q: Question | null; tries: number; substantive: boolean } | null = null;
  /** The last voice answer the runner stored (speech that was already under way then is appended to it). */
  private lastRecorded: { key: string; stepId: string; q: Question; at: number } | null = null;
  /** Every question of the current step is handled since (performance.now; 0 = not the case). */
  private completeSince = 0;
  private completeAsked = 0;
  private toolStreak = 0;
  private stallPrompted = new Set<string>();
  /**
   * The session stands still (0 = running): the device is offline and/or the participant paused it.
   * Task time, time limits, nudges, assistance and every silence clock wait until it is over (endPause).
   */
  private pausedAt = 0;
  private pausedWall = 0;
  private pauseReasons = new Set<'offline' | 'user'>();
  private offlineWall = 0;
  /** The participant's own pause (Pause button / pause_session). */
  private userPause: { wall: number; source: 'button' | 'voice' } | null = null;
  /** Exploration time left when the session was paused (ms; 0 = no exploration was running). */
  private exploreLeftMs = 0;
  /** When the moderator may speak up by itself (shared/pacing.ts). A plain object so tests can shorten the waits. */
  pacing: Pacing = { ...DEFAULT_PACING };
  /** A direct question from the participant that the moderator has not answered yet (performance.now). */
  private pendingQuestion: { text: string; at: number } | null = null;
  /** Last click / scroll / hover / pointer movement / navigation / key press in the app (performance.now). */
  private lastAppActivity = 0;
  /** "Finish early" was chosen: the session ends as completed, with its data kept. */
  private endedEarly: { source: 'button' | 'voice' } | null = null;
  /** The moderator was told to confirm "finish now?" (performance.now, and the utterance count then). */
  private finishEarlyAsk: { at: number; seq: number } | null = null;
  /** How often the runner had the rest of a cut-off intro said. */
  private introResumes = 0;
  /** What has been heard of the current instruction step's script. */
  private scriptHeardText = '';
  private mutedHoldLogged = new Set<string>();
  private taskStartPoll: ReturnType<typeof setInterval> | null = null;
  private voiceLost = false;
  private linkTimer: ReturnType<typeof setInterval> | null = null;
  private linkBusy = false;
  private restartFailures = 0;
  /** Quiet phases: a reply the moderator owes, sent once the participant has finished talking. */
  private replyDue: { since: number; last: string; send: () => void } | null = null;
  /** Local mic level: last time it heard voice (performance.now), and whether it ever did. */
  private localVoiceAt = 0;
  private meterAlive = false;
  /** After an explicit signal (the Done button) the local mic meter may overrule the server VAD's end-of-turn lag. */
  private relaxGateUntil = 0;
  /** A tell/explain task: the classifier thinks they gave the answer (never ends the task by itself). */
  private delivered: { text: string; at: number } | null = null;
  private finishReminded = false;
  /** When the moderator asked "Is that all for this task?" (performance.now; 0 = not asked / answered). */
  private finishAskedAt = 0;
  /** Instruction step without a question: complete_step requested after the script was read. */
  private instructionAdvanceAsked = false;
  /** Resumed session: the step to restore when it is entered (consumed by enterStep). */
  private resumeAt: { index: number; progress: SessionProgress; reentered: boolean } | null = null;
  private firstEntered = false;
  /** Time already spent on the current task before the page was reloaded (ms). */
  private taskPriorMs = 0;
  private ticks = 0;
  /** Hidden observation checklist (Protocol.observations): logged, never told to the moderator or the participant. */
  private obs: ObservationTracker;
  /** A hint (task.assist) or a moderator probe / follow-up question already happened in the current step. */
  private stepPrompted = false;
  private obsPollBusy = false;
  /** Moderated sessions: the listen-only speech-to-text connection, and the sync with the moderator console. */
  private stt: RealtimeClient | null = null;
  private sttRetries = 0;
  private sttRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private syncBusy = false;
  private syncAck = 0;
  private appPath: string | null = null;

  constructor(private opts: RunnerOptions) {
    this.steps = opts.start.steps;
    const resumed = opts.resume?.progress;
    // A resumed session continues its event and chunk numbering after what the server already has.
    this.queue = new EventQueue(opts.auth, resumed?.nextEventSeq ?? 1);
    this.rrweb = new RrwebUploader(opts.auth, resumed?.nextRrwebSeq ?? 1);
    const answers: Record<string, AnswerValue> = {};
    for (const a of resumed?.answers ?? []) {
      answers[akey(a.stepId, a.questionId)] = {
        ...(a.text != null ? { text: a.text } : {}),
        ...(a.value != null ? { value: a.value } : {}),
        ...(a.choices ? { choices: a.choices } : {}),
        ...(a.declined ? { declined: true } : {}),
        source: a.source,
      };
    }
    const moderated = Boolean(opts.start.moderated);
    const mode: RunnerMode = opts.forceManual || moderated ? 'manual' : opts.mic ? 'voice' : 'text';
    this.state = {
      mode,
      conn: mode === 'manual' ? 'none' : 'idle',
      orb: mode === 'manual' ? 'offline' : 'connecting',
      status: mode === 'manual' ? 'offline' : 'connecting',
      muted: false,
      paused: false,
      micHint: false,
      index: -1,
      total: this.steps.length,
      step: null,
      taskNo: null,
      taskPhase: null,
      taskStartedAt: null,
      taskDeadline: null,
      appVisible: false,
      appStatus: opts.start.appUrl ? (opts.start.appInstrumented ? 'loading' : 'limited') : 'none',
      card: null,
      answers,
      canResume: false,
      captions: [],
      pendingAction: null,
      manualPrompt: null,
      manualError: null,
      notice: null,
      exploreEndsAt: null,
      ended: false,
      recording: false,
      appFrame: { key: 0, src: opts.start.appUrl ?? null },
      engine: { current: null, available: [], switching: false, replies: {} },
      link: 'ok',
      moderated,
      transcription: 'off',
      ruleHit: null,
    };
    this.obs = new ObservationTracker(
      opts.start.protocol.observations,
      () => this.obsContext(),
      (hit) => void this.queue.push('observation', hit, { t: hit.t }),
      resumed?.observed,
    );
    this.bridge = new ProbeBridge({
      onHello: (path) => this.onProbeHello(path),
      onHeartbeat: (path) => this.onProbePath(path, false),
      onEvents: (evs) => this.onProbeEvents(evs),
      onRrweb: (evs) => {
        if (this.opts.consent.screen) this.rrweb.add(evs);
      },
    });
  }

  // ── store ──────────────────────────────────────────────────────────────────
  get snapshot(): RunnerState {
    return this.state;
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getSnapshot = () => this.state;
  private set(patch: Partial<RunnerState>) {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  /** Participant-safe outline of the session in its order: titles and kinds only, no hidden notes. */
  get outline(): { id: string; title: string; type: Step['type'] }[] {
    return this.steps.map((st) => ({ id: st.id, title: st.title, type: st.type }));
  }

  /** Webcam eye tracking is running in this session. */
  get eyeTracking() {
    return Boolean(this.opts.eye);
  }

  get protocol() {
    return this.opts.start.protocol;
  }
  get mod() {
    return this.opts.start.protocol.moderation;
  }
  private get step(): Step | null {
    return this.state.step;
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────
  async start() {
    const r = this.opts.resume;
    const { startedAt } = await pApi.begin(this.opts.auth).catch(() => ({ startedAt: r?.startedAt ?? Date.now() }));
    if (this.disposed) return; // left (or withdrew) while the session was starting
    if (r) {
      // The session clock carries on from the original start (the server's clock, not this device's).
      this.queue.begin(startedAt, r.elapsedMs + (performance.now() - r.at));
      this.queue.push(
        'session.resumed',
        {
          mode: this.state.mode,
          stepIndex: r.stepIndex,
          gapMs: Math.max(0, Math.round(this.queue.now() - (r.progress.lastActivityAt - startedAt))),
          count: r.progress.resumeCount + 1,
          audioTrack: r.progress.audioTrack,
        },
        { stepId: null },
      );
    } else {
      this.queue.begin(startedAt);
      this.queue.push('session.start', {
        mode: this.state.mode,
        ...(this.state.moderated ? { moderated: true } : {}),
        variantId: this.opts.start.variant.id,
        appUrl: this.opts.start.appUrl,
        appInstrumented: this.opts.start.appInstrumented,
        language: this.mod.language,
      });
    }
    if (this.opts.calibration && this.opts.eye) this.queue.push('eyetracking.calibrated', { errorPx: this.opts.calibration.errorPx, points: this.opts.calibration.points });
    // Agreed to, but not used (the calibration was too inaccurate, skipped or unavailable): on record, and no gaze is captured.
    if (this.opts.eyeDisabled && !this.opts.eye) this.queue.push('eyetracking.disabled', { ...this.opts.eyeDisabled });
    this.bridge.setConfig({
      sessionId: this.opts.auth.sessionId,
      recordScreen: Boolean(this.opts.consent.screen && this.protocol.consent.recordScreen),
      maskAllInputs: true,
      mouseSampleMs: 50,
    });
    // Selectors of the observation checklist: the probe tags clicks / hovers that are inside them.
    if (this.obs.active) this.bridge.setWatch(observationWatchList(this.protocol.observations));
    if (this.opts.mic) {
      this.micMeter = new LevelMeter(this.opts.mic);
      this.opts.mic.getAudioTracks().forEach((t) => {
        t.enabled = true;
        t.addEventListener('ended', this.onMicEnded);
      });
    }
    window.addEventListener('offline', this.onConnectivityEvent);
    window.addEventListener('online', this.onConnectivityEvent);
    if (navigator.onLine === false) void this.checkLink();
    this.timers.push(setInterval(() => this.tick(), 1000));
    this.timers.push(setInterval(() => this.flushAppFeed(), 3000));
    this.timers.push(setInterval(() => void this.pollDomRules(), 1500));
    if (this.steps.some((s) => s.type === 'instruction' && s.endWhenClosed)) this.timers.push(setInterval(() => void this.pollOverlay(), 1000));
    if (this.obs.active) this.timers.push(setInterval(() => void this.pollObservationDom(), 2000));
    this.timers.push(setInterval(() => this.flushGaze(), 1000));
    this.timers.push(setInterval(() => this.checkTurn(), 200));
    this.timers.push(setInterval(() => this.sampleMic(), 100));
    if (this.opts.eye?.running) {
      this.opts.eye.frameMs = 100; // ~10 fps is plenty for heatmaps; keeps CPU low next to the app + audio
      this.opts.eye.onGaze((x, y) => this.onGaze(x, y));
    }

    if (this.opts.consent.audio && this.protocol.consent.storeAudio) {
      // After a resume the recording is a new file (its own track), aligned by its own media.audio_start.
      this.recorder = new MixedRecorder(this.opts.auth, r?.progress.audioTrack ?? 'mixed');
      if (this.opts.mic) this.recorder.addStream(this.opts.mic);
    }

    if (this.state.mode === 'manual') {
      this.startRecorder();
      this.enterFirst();
      if (this.state.moderated) this.startModerated();
      return;
    }
    try {
      await this.connectRealtime();
    } catch (e) {
      if (this.disposed) return;
      console.warn('[runner] realtime unavailable, switching to manual mode', e);
      this.queue.push('session.error', { message: `Realtime unavailable: ${(e as Error).message}`, fallback: 'manual' });
      this.toManual('We could not connect the voice moderator, so this session continues on screen.');
      this.startRecorder();
      this.enterFirst();
    }
  }

  /** The first step of this page load: the intro — or, in a resumed session, the step the participant was on. */
  private enterFirst() {
    if (this.firstEntered) return;
    this.firstEntered = true;
    const r = this.opts.resume;
    // Reloaded during the intro: it simply starts again.
    if (!r || r.stepIndex < 0) return void this.enterStep(-1, 'announce');
    let index = Math.min(r.stepIndex, this.steps.length);
    // (The skipped questions the server reports belong to the step of its own record.)
    const forStep = (i: number): SessionProgress => (i === r.progress.stepIndex ? r.progress : { ...r.progress, skippedQuestionIds: [] });
    // Nothing is left to do in that step (its task ended and every question is answered): go on with the next one.
    if (index < this.steps.length && this.stepWasFinished(this.steps[index], forStep(index))) index++;
    this.resumeAt = { index, progress: forStep(index), reentered: index === r.stepIndex };
    const lang = languageName(this.mod.language);
    this.enterStep(
      index,
      'announce',
      `[EVENT] The participant's page was reloaded and the session now continues where it stopped. Every step before this one is finished: never go back to it and never repeat it. Answers that are already recorded stay recorded — do not ask those questions again. Say one short sentence in ${lang} like "Welcome back. Let's pick up where we left off." and then continue exactly according to this brief:`,
      index >= this.steps.length ? 'Welcome back.' : "Welcome back. Let's pick up where we left off.",
    );
  }

  /** Resume: was everything in `step` already done before the reload (so it must not be entered again)? */
  private stepWasFinished(step: Step, p: SessionProgress) {
    if (step.type === 'instruction' || (step.type === 'questionnaire' && questionnaireOnScreen(step))) return false;
    if (step.type === 'task' && !p.taskResults.some((x) => x.stepId === step.id)) return false;
    const qs = stepQuestions(step, this.mod.language);
    if (step.type !== 'task' && !qs.length) return false;
    return qs.every((q) => Boolean(this.state.answers[akey(step.id, q.id)]) || p.skippedQuestionIds.includes(q.id));
  }

  private startRecorder() {
    if (this.recorder && !this.recorder.started && this.recorder.start()) {
      this.queue.push('media.audio_start', { t: this.queue.now(), track: this.recorder.track });
      this.set({ recording: true });
    }
  }

  private toManual(notice: string) {
    this.rt?.close();
    this.rt = null;
    // An open "I'm done" wrap-up needs the moderator: drop it, so the Done button is back (not "Back to task").
    const wrapOpen = Boolean(this.wrap) && this.state.taskPhase !== 'post';
    this.endWrap();
    this.replyDue = null;
    if (wrapOpen) this.doneRequested = false;
    this.set({ mode: 'manual', conn: 'none', orb: 'offline', status: 'offline', notice, pendingAction: null, ...(wrapOpen ? { canResume: false } : {}) });
    // (Also at the intro, where there is no step object: the intro text must be on screen now.)
    if (this.stepEnteredAt > 0) this.refreshManualPrompt();
  }

  /**
   * The microphone went away mid-session (unplugged, Bluetooth headset off, permission revoked): the
   * moderator can no longer hear the participant. Say so on screen and carry on with typed replies.
   */
  private onMicEnded = () => {
    if (this.disposed || this.finishing || this.state.ended || this.state.mode !== 'voice') return;
    if (this.opts.mic?.getAudioTracks().some((t) => t.readyState === 'live')) return;
    this.queue.push('observation', { kind: 'mic_lost', note: 'The microphone track ended; the session continues with typed replies.' });
    this.replyDue = null;
    this.set({ mode: 'text', muted: false, notice: 'Your microphone stopped working. You can keep going by typing your replies below — the moderator can still talk to you.' });
    this.updateCard();
    this.updateOrb();
    this.rt?.addSystemItem(
      "[EVENT] The participant's microphone stopped working. From now on they reply by typing; treat a typed message exactly like a spoken reply. The screen already tells them. Do not comment on it unless they ask.",
    );
  };

  // ── connectivity ───────────────────────────────────────────────────────────
  //
  // `offline`: this device cannot reach the server. The participant is told so, the session is paused
  // (task time, time limits, nudges and assistance stand still), events stay queued (eventQueue.ts) and
  // when the server answers again the voice connection is rebuilt and the moderator picks up at the
  // same step (the reconnect re-brief in onRealtimeReady). navigator.onLine and the online / offline
  // events only trigger the check; the answer is whether the server can be reached.
  // `voice`: only the moderator's connection dropped while the server is reachable; it reconnects by
  // itself and, if it cannot, the session continues on screen as before.

  private onConnectivityEvent = () => void this.checkLink();

  private async reachable(): Promise<boolean> {
    if (navigator.onLine === false) return false;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    try {
      const res = await fetch(apiUrl(`/api/health?t=${Date.now()}`), { cache: 'no-store', signal: ctl.signal });
      return res.status < 500;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private setLink(link: LinkState) {
    if (this.disposed || this.state.ended || this.finishing || link === this.state.link) return;
    this.set({ link });
    if (link === 'offline' && !this.pauseReasons.has('offline')) {
      this.offlineWall = Date.now();
      this.beginPause('offline');
      this.queue.push('observation', { kind: 'connection_offline', note: 'The device is offline; the session is paused.' });
    }
    if (link === 'ok' && this.pauseReasons.has('offline')) {
      const ms = Date.now() - this.offlineWall;
      this.endPause('offline');
      this.queue.push('observation', { kind: 'connection_online', pausedMs: ms });
      void this.queue.flush();
    }
    if (link !== 'ok' && !this.linkTimer) this.linkTimer = setInterval(() => void this.checkLink(), 3000);
    if (link === 'ok' && this.linkTimer) {
      clearInterval(this.linkTimer);
      this.linkTimer = null;
    }
    this.updateOrb();
  }

  /** The session stands still from now on (offline, or paused by the participant). */
  private beginPause(reason: 'offline' | 'user') {
    this.pauseReasons.add(reason);
    if (this.pausedAt) return;
    this.pausedAt = performance.now();
    this.pausedWall = Date.now();
    // A running exploration countdown waits too.
    if (this.exploreTimer && this.state.exploreEndsAt) {
      clearTimeout(this.exploreTimer);
      this.exploreTimer = null;
      this.exploreLeftMs = Math.max(1000, this.state.exploreEndsAt - Date.now());
    }
  }

  /** The connection is back / the participant resumed: the clocks that stood still carry on from here. */
  private endPause(reason: 'offline' | 'user') {
    this.pauseReasons.delete(reason);
    if (!this.pausedAt || this.pauseReasons.size) return;
    const ms = Date.now() - this.pausedWall;
    const perf = performance.now() - this.pausedAt;
    this.pausedAt = 0;
    this.stepEnteredAt += perf;
    if (this.exploreLeftMs > 0 && this.step?.type === 'instruction' && !this.exploreDone) {
      this.set({ exploreEndsAt: Date.now() + this.exploreLeftMs });
      this.exploreTimer = setTimeout(() => this.onExploreOver(), this.exploreLeftMs);
    }
    this.exploreLeftMs = 0;
    if (this.step?.type === 'task' && this.state.taskPhase === 'active') {
      // The time offline is not task time (and does not eat into the time limit).
      this.taskWallStart += ms;
      this.taskActivatedPerf += perf;
      this.set({ taskStartedAt: this.taskWallStart, taskDeadline: this.state.taskDeadline ? this.state.taskDeadline + ms : null });
    }
    const now = performance.now();
    this.lastTrigger = now;
    this.lastInteraction = Math.max(this.lastInteraction, now);
    this.lastAppActivity = Math.max(this.lastAppActivity, now);
    this.confirmedSpeechAt = Math.max(this.confirmedSpeechAt, now);
    this.lastDirectedAt = now;
    this.pendingQuestion = null;
    if (this.completeSince) this.completeSince = now;
    const w = this.wrap;
    if (w) {
      w.openedAt += perf;
      w.listenFrom += perf;
      if (w.judgeAt) w.judgeAt += perf;
    }
  }

  /** Ask the server whether we are connected, and act on the answer (also runs every 3 s while not `ok`). */
  private async checkLink() {
    if (this.linkBusy || this.disposed || this.state.ended || this.finishing) return;
    this.linkBusy = true;
    try {
      const online = await this.reachable();
      if (this.disposed || this.state.ended || this.finishing) return;
      if (!online) return this.setLink('offline');
      const rt = this.rt;
      if (this.state.mode === 'manual' || !rt) return this.setLink('ok');
      if (this.voiceLost) {
        // Back online after the voice connection had been given up: rebuild it. onRealtimeReady
        // re-briefs the moderator ("Sorry, we had a short connection problem."), at the same step.
        if (this.state.link === 'ok') this.setLink('voice');
        try {
          await rt.restart();
        } catch (e) {
          if (this.disposed || this.rt !== rt) return;
          if (++this.restartFailures >= 3 && (await this.reachable())) {
            // The server answers but the voice service does not: on-screen mode, as for any lost voice.
            this.voiceLost = false;
            this.queue.push('session.error', { message: `Realtime connection failed: ${(e as Error).message}`, fallback: 'manual' });
            this.toManual('The voice connection was lost, so we continue on screen. Your progress is saved.');
            this.setLink('ok');
          }
        }
        return;
      }
      if (rt.status === 'connected') this.setLink('ok');
      else if (this.state.link === 'offline') this.setLink('voice'); // online again; the voice is reconnecting by itself
    } finally {
      this.linkBusy = false;
    }
  }

  /** The voice connection could not be restored. Offline → wait for the connection; otherwise on-screen mode. */
  private async onVoiceFailed(detail?: string) {
    const online = await this.reachable();
    if (this.disposed || this.state.ended || this.finishing || this.state.mode === 'manual') return;
    if (!online) {
      this.voiceLost = true;
      this.setLink('offline');
      return;
    }
    this.queue.push('session.error', { message: `Realtime connection failed: ${detail ?? ''}`, fallback: 'manual' });
    this.toManual('The voice connection was lost, so we continue on screen. Your progress is saved.');
    this.setLink('ok');
  }

  // ── pause / resume (the participant's own) ─────────────────────────────────
  //
  // "Pause" (the button, or the moderator's pause_session tool when they ask for a break): the
  // microphone is switched off — nothing is listened to, transcribed or recorded as their speech — the
  // moderator stops talking, and the session stands still exactly like an offline pause: task time, the
  // time limit and every silence / stuck / skip watchdog wait. "Resume" continues the same step and the
  // moderator says where we were ("Welcome back. We were on …").

  /** Can the session be paused right now (not while it is ending)? */
  get canPause() {
    return !this.disposed && !this.finishing && !this.state.ended && !this.state.paused && this.state.index < this.steps.length;
  }

  pause(source: 'button' | 'voice' = 'button', reason?: string): boolean {
    if (!this.canPause) return false;
    const rt = this.rt;
    // Whatever was being said or prepared stops; nothing is owed while paused.
    rt?.cancelClassifications();
    rt?.cancelResponse();
    // An open "I'm done" window is dropped: after the pause the task simply continues.
    if (this.wrap && this.state.taskPhase !== 'post') {
      this.endWrap();
      this.doneRequested = false;
      this.set({ canResume: false, pendingAction: null });
    }
    this.replyDue = null;
    this.pendingQuestion = null;
    this.cutTurn = null;
    this.cutResumeReason = null;
    this.owed = null;
    this.reaskGuard = null;
    this.beginPause('user');
    this.userPause = { wall: Date.now(), source };
    this.opts.mic?.getAudioTracks().forEach((t) => (t.enabled = false));
    this.opts.eye?.setSuspended(true);
    this.queue.push('session.paused', { source, stepIndex: this.state.index, ...(reason?.trim() ? { reason: reason.trim().slice(0, 200) } : {}) });
    this.set({ paused: true });
    this.updateOrb();
    void this.queue.flush();
    return true;
  }

  /** "Resume": the same step continues, and the moderator briefly says where we were. */
  resumeSession() {
    const u = this.userPause;
    if (!u || !this.state.paused || this.disposed || this.finishing || this.state.ended) return;
    const pausedMs = this.endUserPause('resume');
    this.resetTurn();
    this.updateCard();
    this.updateOrb();
    this.reorientAfterPause(pausedMs);
    this.focusAppSoon();
  }

  private endUserPause(via: 'resume' | 'finish_early'): number {
    const u = this.userPause;
    if (!u) return 0;
    const pausedMs = Date.now() - u.wall;
    this.userPause = null;
    this.pendingSpeech.clear();
    this.opts.mic?.getAudioTracks().forEach((t) => (t.enabled = !this.state.muted));
    this.set({ paused: false });
    this.endPause('user');
    this.queue.push('session.resumed_from_pause', { pausedMs, stepIndex: this.state.index, source: u.source, ...(via !== 'resume' ? { via } : {}) });
    return pausedMs;
  }

  /** After a pause: "Welcome back. We were on …" and the current task or question again. */
  private reorientAfterPause(pausedMs: number) {
    const rt = this.rt;
    if (!rt || this.state.mode === 'manual') return void this.refreshManualPrompt();
    // (A voice connection that dropped during the pause re-briefs the moderator itself when it is back.)
    if (rt.status !== 'connected' || this.state.index >= this.steps.length) return;
    const s = this.step;
    const o = resumeOrientation(this.briefCtx(), {
      introRest: this.state.index < 0 ? this.unheardIntro() : null,
      exploring: s?.type === 'instruction' && this.state.exploreEndsAt != null && !this.exploreDone,
    });
    // The question gets its full silence allowance again.
    const q = s ? this.nextQuestion() : null;
    if (s && q) this.silencePrompted.delete(akey(s.id, q.id));
    const lang = languageName(this.mod.language);
    rt.addSystemItem(
      `[EVENT] The participant paused the session for about ${Math.max(1, Math.round(pausedMs / 1000))} seconds and has now pressed "Resume". Nothing was said or done during the pause. The session continues at the same step: do not restart it and never repeat finished steps. Welcome them back in a few words, say where we were, and continue according to this brief:\n[STEP] ${JSON.stringify(this.brief())}`,
    );
    const said = o.text ? `${o.lead} ${o.text}` : o.lead;
    if (!o.text && o.where === 'other') {
      // Nothing to restate (e.g. follow-ups after a task): a short welcome, then the brief decides.
      this.lastDirectedAt = performance.now();
      rt.requestResponse();
      return;
    }
    this.directed(
      this.isEnglish()
        ? `The participant is back from a pause. Say exactly this, warmly and calmly, and nothing else:\n"${said}"`
        : o.text
          ? `The participant is back from a pause. In ${lang}: welcome them back in a few words and say where we were (in English that would be "${o.lead}"). Then say this text verbatim and nothing else:\n"${o.text}"`
          : `The participant is back from a pause. Say this in ${lang}, briefly and warmly, and nothing else:\n"${o.lead}"`,
    );
  }

  // ── finish early (keeps the data) ──────────────────────────────────────────
  //
  // "Finish early": the participant has to leave. The remaining steps are skipped and the session
  // ends as `completed` with `endedEarly` — the normal upload, flush and closing screen. Nothing is
  // deleted (that is "Withdraw"). From the button it ends at once; when the moderator ends it
  // (finish_early, after a spoken confirmation) the closing text is said first.

  async finishEarly(source: 'button' | 'voice' = 'button') {
    if (this.finishing || this.disposed || this.state.ended || this.endedEarly) return;
    const idx = this.state.index;
    // Already at the closing: that is simply the end of the session.
    if (idx >= this.steps.length) return void this.finish();
    this.endedEarly = { source };
    if (this.state.paused) this.endUserPause('finish_early');
    const s = this.step;
    const rt = this.rt;
    rt?.cancelClassifications();
    rt?.cancelResponse();
    this.replyDue = null;
    this.pendingQuestion = null;
    // A task that was running gets its record (time on task up to here; not finished).
    if (s?.type === 'task' && this.state.taskPhase === 'active') this.endTask('abandoned', 'participant', 'The participant finished the session early.');
    this.queue.push('session.finish_early', { source, stepIndex: idx, stepId: s?.id ?? (idx < 0 ? 'intro' : null), remainingSteps: this.steps.length - Math.max(0, idx) });
    if (source === 'voice' && rt && this.state.mode !== 'manual' && rt.status === 'connected') {
      // The moderator says goodbye with the closing text; the session ends when it has been said.
      this.enterStep(
        this.steps.length,
        'announce',
        '[EVENT] The participant has to leave and confirmed that they want to finish now. The remaining steps are skipped; everything recorded so far is kept. Say only the closing text below.',
        "Okay, we'll stop here.",
      );
      return;
    }
    await this.finish();
  }

  // ── keyboard focus for the tested app ──────────────────────────────────────

  /**
   * Give the app's iframe keyboard focus, so arrow keys / Page Down / space scroll it without a click
   * inside it first. Called when a step shows the app and after the participant used one of our own
   * controls. Never while they are typing in one of our fields, and never under a dialog.
   */
  focusApp() {
    const frame = this.iframe;
    if (this.disposed || !frame || !this.state.appVisible || this.state.paused || this.state.ended) return;
    const a = document.activeElement as HTMLElement | null;
    if (a && a !== frame && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || a.isContentEditable)) return;
    if (document.querySelector('[role="dialog"]')) return;
    try {
      frame.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
    this.bridge.focus();
  }

  /** …once React has shown the app (the hidden app layer is inert and cannot take focus). */
  focusAppSoon() {
    for (const ms of [80, 650]) setTimeout(() => this.focusApp(), ms);
  }

  private async connectRealtime() {
    const rt = new RealtimeClient({
      getToken: async () => {
        const t = await pApi.realtimeToken(this.opts.auth, this.provider);
        this.set({ engine: { ...this.state.engine, current: t.provider ?? null, available: t.providers ?? (t.provider ? [t.provider] : []) } });
        return t;
      },
      mic: this.opts.mic,
      audioEl: this.opts.audioEl,
      // Never start speaking while the participant is talking.
      canSpeak: () => !this.participantTalking(performance.now() < this.relaxGateUntil),
      handlers: {
        onStatus: (s, detail) => {
          const prev = this.state.conn;
          this.set({ conn: s });
          this.updateOrb();
          if (s === 'reconnecting' && prev === 'connected') {
            this.queue.push('observation', { kind: 'realtime_dropped', note: 'Voice connection dropped; reconnecting.' });
            // Only the voice, or the whole connection? (navigator.onLine alone is not trusted: the server is asked.)
            if (this.state.link === 'ok') this.setLink('voice');
            void this.checkLink();
          }
          if (s === 'connected' && this.state.link === 'voice') this.setLink('ok');
          if (s === 'failed') void this.onVoiceFailed(detail);
        },
        onReady: (reconnected) => this.onRealtimeReady(reconnected),
        onRemoteStream: (stream) => {
          this.remoteMeter?.dispose();
          this.remoteMeter = new LevelMeter(stream);
          if (this.recorder) {
            this.recorder.addStream(stream);
            this.startRecorder();
          }
        },
        onFunctionCall: (call) => this.handleToolCall(call),
        onUserSpeechStart: (itemId, audioMs) => {
          if (itemId) this.noteSpeechSpan(itemId, { start: audioMs });
          // Paused: the microphone is off; whatever the server thinks it hears is not the participant.
          if (this.state.paused) return;
          const at = performance.now();
          this.userSpeechStartT = this.queue.now();
          if (itemId) {
            // Until its transcript says otherwise this may be the participant; noise is un-counted then.
            this.pendingSpeech.set(itemId, { start: at, prevInput: this.lastParticipantInput, prevStop: this.lastSpeechStopAt });
            this.speechStarts.set(itemId, at);
            if (this.speechStarts.size > 200) this.speechStarts.delete(this.speechStarts.keys().next().value!);
          } else this.confirmedSpeechAt = at;
          // (Whether the participant has replied is decided by the transcript: noise is not a reply.)
          if (this.wrap) this.wrap.transcriptPending = true;
          if (!this.quiet) this.turn.transcriptPending = true;
          this.queue.push('speech.start', { who: 'participant' });
          this.updateOrb();
        },
        onUserSpeechStop: (itemId, audioMs) => {
          if (itemId) this.noteSpeechSpan(itemId, { end: audioMs });
          if (this.state.paused && !(itemId && this.pendingSpeech.has(itemId))) return;
          const at = performance.now();
          const seg = itemId ? this.pendingSpeech.get(itemId) : undefined;
          if (seg) seg.stop = at;
          else this.confirmedSpeechAt = at;
          this.lastSpeechStopAt = at;
          this.lastParticipantInput = at;
          this.queue.push('speech.stop', { who: 'participant' });
          this.updateOrb();
        },
        onUserTranscriptDelta: (itemId, delta) => this.caption('participant', itemId, delta, false, true),
        onUserTranscript: (itemId, text, logprobs) => this.onUserTranscript(itemId, text, logprobs),
        onAssistantTranscriptDelta: (rid, delta) => this.pacer?.delta(rid, delta),
        onAssistantTranscript: (rid, text, phase) => {
          this.pacer?.done(rid, text, phase);
          this.guardReask(rid, text);
        },
        onAssistantAudioStart: (rid) => {
          this.pacer?.audioStart(rid);
          this.sampleReply();
          this.owed = null; // the model reacted to the turn it was handed
          this.toolStreak = 0;
          if (rid && rid === this.blockedRid) {
            // This reply re-asks a question the participant has answered: it is not played.
            this.blockedRid = null;
            rt.stopAudio();
          }
          this.lastAssistantAudio = performance.now();
          this.lastAssistantAudioStart = this.lastAssistantAudio;
          this.pendingQuestion = null; // the moderator is replying
          // The moderator reacts to the Done button: it is no longer "pending".
          if (this.state.pendingAction === 'done' && this.wrap) this.set({ pendingAction: null });
          if (this.wrap?.phase === 'asking' && this.wrap.askSent && this.wrap.askAudibleAt === Infinity) this.wrap.askAudibleAt = this.lastAssistantAudio;
          this.revealCard();
          this.queue.push('speech.start', { who: 'moderator' });
          this.updateOrb();
        },
        onAssistantAudioStop: (rid, cleared, byClient) => {
          // Commit what was audible first (the step logic below reads the committed transcript).
          const speaking = cleared && !byClient ? (this.pacer?.speakingText() ?? '') : '';
          const cut = this.pacer?.audioStop(rid, cleared);
          // We cut it off ourselves: tell the server what was heard (its own VAD interruptions it truncates itself).
          if (cut && byClient) rt.truncate(cut.seg.itemId, cut.playedMs);
          // The server's VAD cut it off: if that turns out to be noise, the moderator carries on.
          const lc = this.lastCommit;
          const heard = lc && lc.full === cut?.seg.full ? lc.text : '';
          this.cutTurn = cut && cleared && !byClient && cut.seg.full.trim() ? { full: cut.seg.full.trim(), heard, index: this.state.index, at: performance.now() } : null;
          // Cut before its first word was out: all of it is still to be said.
          if (!cut && speaking && lc && lc.full.trim() === speaking && !lc.text.trim()) this.cutTurn = { full: speaking, heard: '', index: this.state.index, at: performance.now() };
          this.cutResumeReason = null;
          this.lastAssistantAudio = performance.now();
          this.queue.push('speech.stop', { who: 'moderator' });
          this.updateOrb();
          // A new answer window starts when the moderator's turn has been heard completely; if the
          // participant cut in, their words from the start of that turn belong to it.
          this.openTurn(cleared ? this.lastAssistantAudioStart : performance.now());
          this.onModeratorFinishedSpeaking();
        },
        onResponseStart: () => {
          this.lastResponseStartAt = performance.now();
          this.updateOrb();
        },
        onResponseDone: (status, rid) => {
          if (status === 'cancelled' && rid) this.pacer?.cancelled(rid);
          this.updateOrb();
          // In text-only output there is no audio stop event.
          if (!rt.assistantAudioPlaying) this.onModeratorFinishedSpeaking();
        },
        onError: (message, code) => this.queue.push('session.error', { message, code, source: 'realtime' }),
      },
    });
    this.rt = rt;
    this.pacer?.dispose();
    this.pacer = new CaptionPacer({
      show: (id, text, final) => {
        if (text) this.caption('moderator', id, text, final, false);
      },
      commit: (seg, text, truncated, late) => {
        this.lastCommit = { full: seg.full, text };
        this.onAssistantTranscript(seg.id, text, seg.phase, truncated);
        if (late && !this.rt?.assistantAudioPlaying) this.onModeratorFinishedSpeaking();
      },
      level: () => (this.remoteMeter ? this.remoteMeter.raw() : null),
    });
    await rt.connectWithRetry();
  }

  private onRealtimeReady(reconnected: boolean) {
    const rt = this.rt!;
    rt.updateSession({
      instructions: buildModeratorInstructions(this.protocol, this.steps),
      tools: MODERATOR_TOOLS,
      tool_choice: 'auto',
    });
    // Transcription confidence (used to drop noise). Separate update: an unsupported field must not
    // reject the instructions above.
    rt.updateSession({ include: ['item.input_audio_transcription.logprobs'] });
    this.applyTurnDetection(true);
    this.queue.push('observation', { kind: 'voice_engine', provider: this.state.engine.current, transport: rt.transport, model: rt.model });
    const switched = this.engineSwitch;
    this.engineSwitch = null;
    if (!reconnected) {
      this.enterFirst();
      return;
    }
    if (switched) {
      this.resumeAfterSwitch(switched);
      return;
    }
    this.queue.push('observation', { kind: 'realtime_reconnected' });
    this.voiceLost = false;
    this.restartFailures = 0;
    if (this.state.link !== 'ok') this.setLink('ok');
    // What was half-said or half-heard on the old connection is gone: the moderator picks up from the brief.
    this.pendingSpeech.clear();
    this.cutTurn = null;
    this.cutResumeReason = null;
    this.owed = null;
    this.reaskGuard = null;
    this.replyDue = null;
    this.pendingQuestion = null;
    this.resetTurn();
    if (this.state.index >= this.steps.length) {
      // Reconnected during the closing: just say it (again, if it was cut off).
      if (!this.closingSpoken) this.sayClosing();
      return;
    }
    // Paused by the participant: the moderator stays silent; "Resume" re-orients it at the same step.
    if (this.state.paused) return;
    const recent = this.transcriptLog
      .slice(-8)
      .map((l) => `${l.role}: ${quoteSafe(l.text)}`)
      .join('\n');
    rt.addSystemItem(
      `[EVENT] The connection dropped briefly and was restored. Recent conversation:\n${recent || '(none)'}\nSay one short sentence in ${languageName(this.mod.language)} like "Sorry, we had a short connection problem." and then continue exactly where you left off according to this brief (do not restart earlier steps):\n[STEP] ${JSON.stringify(this.brief())}`,
    );
    rt.requestResponse();
  }

  /**
   * Owner previews: hang up and continue the session on another realtime backend, at any point. The
   * moderator is stopped first (its cut-off turn is re-said by the new one); the new backend gets the
   * moderator instructions, the current step and the recent conversation.
   */
  async switchEngine(provider: RealtimeProvider) {
    const rt = this.rt;
    const e = this.state.engine;
    if (!rt || this.state.mode === 'manual' || e.switching || provider === e.current || !e.available.includes(provider)) return;
    const from = e.current;
    const speaking = rt.assistantAudioPlaying || rt.responding;
    // What the moderator is saying right now: the new engine says it again (in full).
    const cutText = rt.assistantAudioPlaying ? (this.pacer?.speakingText() ?? null) : null;
    // A reply was being prepared, or is owed (they spoke last): the new engine gives it.
    const owed = (speaking && !cutText) || (this.lastParticipantInput > this.lastAssistantAudio && !this.isQuietPhase());
    this.set({ engine: { ...e, switching: true } });
    if (speaking) {
      rt.cancelResponse();
      // Let the audio-stop bookkeeping (captions, answer window) run before hanging up.
      for (let i = 0; i < 30 && rt.assistantAudioPlaying; i++) await new Promise((r) => setTimeout(r, 50));
    }
    this.queue.push('observation', { kind: 'voice_engine_switch', from, to: provider });
    this.provider = provider;
    this.engineSwitch = { cutText, owed };
    try {
      await rt.restart();
    } catch (err) {
      console.warn('[runner] voice engine switch failed', err);
      this.queue.push('session.error', { message: `Switching to ${provider} failed: ${(err as Error).message}`, source: 'realtime' });
      this.provider = from ?? undefined;
      this.engineSwitch = { cutText, owed };
      try {
        await rt.restart();
        this.set({ notice: `Could not switch the voice to ${engineName(provider)}; staying on ${engineName(from)}.` });
      } catch (err2) {
        this.engineSwitch = null;
        this.queue.push('session.error', { message: `Realtime reconnect failed: ${(err2 as Error).message}`, fallback: 'manual' });
        this.toManual('The voice connection was lost, so we continue on screen. Your progress is saved.');
      }
    } finally {
      this.set({ engine: { ...this.state.engine, switching: false } });
      this.updateOrb();
    }
  }

  private resumeAfterSwitch({ cutText, owed }: { cutText: string | null; owed: boolean }) {
    const rt = this.rt!;
    if (this.state.index >= this.steps.length) {
      if (!this.closingSpoken) this.sayClosing();
      return;
    }
    const recent = this.transcriptLog
      .slice(-16)
      .map((l) => `${l.role}: ${quoteSafe(l.text)}`)
      .join('\n');
    rt.addSystemItem(
      `[EVENT] The session continues on a different voice system (the researcher is comparing them). The conversation so far:\n${recent || '(none yet)'}\nDo not mention the switch and do not apologise. Continue exactly where the session is according to this brief (do not restart earlier steps):\n[STEP] ${JSON.stringify(this.brief())}`,
    );
    // Nothing is said unless a turn was cut off or a reply is owed: the participant may be working.
    if (cutText) this.directed(`Say this again, verbatim and nothing else: "${cutText}"`);
    else if (owed) rt.requestResponse();
  }

  private noteSpeechSpan(itemId: string, part: { start?: number; end?: number }) {
    const cur = this.speechSpans.get(itemId) ?? {};
    if (part.start != null) cur.start = part.start;
    if (part.end != null) cur.end = part.end;
    this.speechSpans.set(itemId, cur);
    if (this.speechSpans.size > 200) this.speechSpans.delete(this.speechSpans.keys().next().value!);
  }

  /**
   * The server's VAD cut the moderator off, and that "speech" was noise (or nothing): carry on with
   * the interrupted turn, from the start of the sentence it was cut in — any turn: the intro, a task
   * instruction, a question. If someone is talking right now it is retried from the tick.
   */
  private resumeCutTurn() {
    const c = this.cutTurn;
    const rt = this.rt;
    const reason = this.cutResumeReason;
    if (!c || !reason) return;
    if (!rt || c.index !== this.state.index || performance.now() - c.at > 45_000 || this.lastAssistantAudioStart > c.at) {
      this.cutTurn = null;
      this.cutResumeReason = null;
      return;
    }
    if (rt.responding || rt.assistantAudioPlaying || (rt.userSpeaking && performance.now() >= this.relaxGateUntil) || this.pausedAt) return;
    this.cutTurn = null;
    this.cutResumeReason = null;
    // A remainder of a word or two ("…tariffs?") makes no sense on its own: say that sentence again.
    const heard = c.heard.trim().split(/\s+/).filter(Boolean);
    let rest = resumeFrom(c.full, heard.join(' '));
    while (rest && rest.split(/\s+/).length < 4 && heard.length) {
      heard.pop();
      rest = resumeFrom(c.full, heard.join(' '));
    }
    if (!rest) return;
    this.queue.push('observation', { kind: 'resumed_after_noise', reason, note: rest.slice(0, 300) });
    this.lastDirectedAt = performance.now();
    rt.requestResponse(
      `${buildModeratorInstructions(this.protocol, this.steps)}\n\n# NOW\nYou were interrupted by background noise, not by the participant. Continue your interrupted turn: say exactly this and nothing else: "${rest}"`,
      'none',
    );
  }

  /** The part of the intro the participant has not heard yet (from the first unheard sentence), or null. */
  private unheardIntro(): string | null {
    const intro = speakableText(this.protocol.intro, this.mod.language).trim();
    if (!intro) return null;
    const sentences = intro.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g)?.map((x) => x.trim()).filter(Boolean) ?? [intro];
    const first = sentences.findIndex((x) => !isReadingOf(this.introHeardText, x, 0.8));
    return first < 0 ? null : sentences.slice(first).join(' ');
  }

  /** Reply latency: the participant spoke (or typed) last and the moderator just became audible. */
  private sampleReply() {
    const p = this.state.engine.current;
    if (!p || !this.lastParticipantInput || this.lastParticipantInput <= this.lastAssistantAudio) return;
    const ms = Math.round(performance.now() - this.lastParticipantInput);
    if (ms > 30_000) return;
    const all = [...(this.replySamples.get(p) ?? []), ms].slice(-50);
    this.replySamples.set(p, all);
    const sorted = [...all].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    this.set({ engine: { ...this.state.engine, replies: { ...this.state.engine.replies, [p]: { last: ms, median, n: all.length } } } });
  }

  private applyTurnDetection(force = false) {
    if (!this.rt || !this.opts.mic) return;
    const quiet = this.isQuietPhase();
    if (!force && quiet === this.quiet) return;
    this.quiet = quiet;
    const tr = this.rt.transcription;
    this.rt.updateSession({
      audio: {
        input: {
          // Always re-send the language-pinned transcription settings with the turn detection, so a
          // partial update can never fall back to auto language detection.
          ...(tr ? { transcription: tr } : {}),
          noise_reduction: { type: 'near_field' },
          // The VAD never auto-responds: the runner decides when the participant has finished (quiet
          // phases: when they address the moderator; everywhere else: the answer window — a thinking
          // pause mid-answer is not the end of the turn). Speech still interrupts the moderator.
          turn_detection: { type: 'semantic_vad', eagerness: 'low', create_response: false, interrupt_response: true },
        },
      },
    });
  }

  /** Phases where the participant works and the moderator should not respond to every utterance. */
  private isQuietPhase() {
    const s = this.step;
    if (!s) return false;
    // Includes the "I'm done" answer window: the runner (not VAD) decides when they have finished.
    if (s.type === 'task') return this.state.taskPhase === 'active';
    if (s.type === 'instruction') return (s.exploreSeconds ?? 0) > 0 && this.state.exploreEndsAt != null && !this.exploreDone;
    if (s.type === 'questionnaire') return questionnaireOnScreen(s) && !this.questionnaireSubmitted;
    return false;
  }

  private updateOrb() {
    let orb: OrbState;
    const rt = this.rt;
    if (this.state.mode === 'manual') orb = 'offline';
    else if (!rt || rt.status === 'connecting' || rt.status === 'reconnecting' || rt.status === 'idle') orb = 'connecting';
    else if (rt.assistantAudioPlaying) orb = 'assistant';
    else if (this.state.muted) orb = 'muted';
    else if (rt.userSpeaking) orb = 'user';
    else if (rt.responding) orb = 'thinking';
    else orb = 'listening';
    if (this.state.paused && orb !== 'offline') orb = 'muted';
    const status = this.state.paused ? 'on_hold' : this.state.link === 'offline' && this.state.mode !== 'manual' ? 'paused' : this.voiceStatus(orb);
    // Muted while the moderator waits for a spoken reply: say so on screen (the question is held, not skipped).
    const micHint =
      this.state.mode === 'voice' && this.state.muted && !this.state.paused && !this.state.ended && Boolean(rt) && this.state.index < this.steps.length && (Boolean(this.wrap) || !this.quiet);
    if (orb !== this.state.orb || status !== this.state.status || micHint !== this.state.micHint) this.set({ orb, status, micHint });
  }

  /** When the current wait for the moderator's reply started (0 = not waiting). */
  private replyWaitFrom = 0;

  private voiceStatus(orb: OrbState): VoiceStatus {
    if (orb === 'connecting' || orb === 'muted' || orb === 'offline') return orb;
    if (orb === 'assistant') return (this.replyWaitFrom = 0), 'speaking';
    if (orb === 'user') return (this.replyWaitFrom = 0), 'listening';
    const rt = this.rt!;
    const now = performance.now();
    // The participant spoke (or typed) last and the moderator has not answered yet.
    const spokeLast = this.lastParticipantInput > this.lastAssistantAudio;
    const t = this.turn;
    const w = this.wrap;
    const pending = w
      ? w.transcriptPending || w.phase === 'judging' || (w.phase === 'listening' && w.heard.length > 0)
      : this.quiet
        ? Boolean(this.replyDue) || this.addressPending > 0 || (now < this.awaitingReplyUntil && spokeLast && now - this.lastSpeechStopAt < 10_000)
        : t.transcriptPending || (t.heard.length > 0 && !t.responded);
    if ((rt.responding && spokeLast) || (pending && spokeLast)) {
      if (!this.replyWaitFrom) this.replyWaitFrom = this.lastParticipantInput || now;
      return now - this.replyWaitFrom >= SLOW_REPLY_MS ? 'slow' : 'heard';
    }
    this.replyWaitFrom = 0;
    if (rt.responding) return 'thinking';
    // Outside quiet phases the moderator is waiting for them (shown once its turn has settled).
    if (!this.quiet && !this.state.ended && now - this.lastAssistantAudio > 700) return 'your_turn';
    return 'idle';
  }

  // ── captions / transcripts ─────────────────────────────────────────────────
  private caption(role: Caption['role'], id: string, text: string, final: boolean, append: boolean) {
    const cid = `${role}:${id}`;
    const caps = [...this.state.captions];
    const i = caps.findIndex((c) => c.id === cid);
    if (i >= 0) caps[i] = { ...caps[i], text: append ? caps[i].text + text : text, final };
    else caps.push({ id: cid, role, text, final, step: this.state.index });
    this.set({ captions: caps.slice(-8) });
  }

  private onUserTranscript(itemId: string, text: string, logprobs?: unknown) {
    if (this.state.paused) {
      // Paused: nothing is listened to. Only words that were already being said when the pause began
      // can still arrive — they are kept in the transcript, and never acted on.
      const before = this.pendingSpeech.get(itemId);
      this.pendingSpeech.delete(itemId);
      this.dropCaption(itemId);
      if (before && before.start < this.pausedAt && text.trim()) {
        this.transcriptLog.push({ role: 'participant', text });
        this.queue.push('transcript.participant', { text, itemId, endT: this.queue.now(), source: 'voice', beforePause: true });
      } else this.rt?.deleteItem(itemId);
      return;
    }
    this.caption('participant', itemId, text, true, false);
    if (this.wrap) this.wrap.transcriptPending = false;
    this.turn.transcriptPending = false;
    const seg = this.pendingSpeech.get(itemId);
    this.pendingSpeech.delete(itemId);
    const startP = this.speechStarts.get(itemId) ?? seg?.start ?? this.lastUserSpeech;
    const startT = this.speechStarts.has(itemId) ? Math.round(this.queue.now() - (performance.now() - startP)) : (this.userSpeechStartT ?? undefined);
    const span = this.speechSpans.get(itemId);
    const durationMs = span?.start != null && span.end != null && span.end >= span.start ? span.end - span.start : null;
    const avgLogprob = meanLogprob(logprobs);
    if (!text.trim() || isNoiseTranscript({ text, language: this.mod.language, avgLogprob, durationMs, prompt: this.rt?.transcription?.prompt })) {
      // Background noise, a recogniser artefact ("Thank you.", the transcription prompt echoed back) or a
      // mis-transcribed fragment: logged for the researcher, but never an answer, never a turn, and
      // removed from the model's conversation. It also stops counting as "the participant spoke": the
      // clocks that wait for them to finish run on from their last real words.
      if (seg) {
        if (seg.stop != null && this.lastParticipantInput === seg.stop) this.lastParticipantInput = seg.prevInput;
        if (seg.stop != null && this.lastSpeechStopAt === seg.stop) this.lastSpeechStopAt = seg.prevStop;
      }
      if (text.trim()) {
        this.queue.push('transcript.participant', { text, itemId, startT, endT: this.queue.now(), source: 'voice', noise: true, ...(avgLogprob != null ? { avgLogprob: Math.round(avgLogprob * 100) / 100 } : {}), ...(durationMs != null ? { durationMs } : {}) });
        this.dropCaption(itemId);
        // (The VAD never auto-responds, so nothing was started for it.)
        this.rt?.deleteItem(itemId);
      } else this.dropCaption(itemId);
      // If it cut the moderator off, the moderator carries on (now, or as soon as nobody is talking).
      if (this.cutTurn) {
        this.cutResumeReason = text.trim() ? 'noise' : 'nothing was said';
        this.resumeCutTurn();
      }
      this.updateOrb();
      return;
    }
    if (seg) this.confirmedSpeechAt = Math.max(this.confirmedSpeechAt, seg.stop ?? performance.now());
    else this.confirmedSpeechAt = Math.max(this.confirmedSpeechAt, this.lastSpeechStopAt);
    this.cutTurn = null; // they really spoke: the model replies to them (it knows where it was cut off)
    this.cutResumeReason = null;
    this.heardSinceStep = true;
    this.transcriptLog.push({ role: 'participant', text });
    this.queue.push('transcript.participant', { text, itemId, startT, endT: this.queue.now(), source: 'voice', ...(avgLogprob != null ? { avgLogprob: Math.round(avgLogprob * 100) / 100 } : {}) });
    this.obs.onSaid(text);
    this.noteUtterance(text, startP, false);
    this.noteQuestion(text);
    if (this.wrap) return this.onWrapUtterance(text, false, startP);
    // In quiet phases the moderator responds only when addressed.
    if (this.quiet && this.rt) {
      // Answering something the moderator asked: keep showing "Got it" while the classifier decides.
      const awaiting = performance.now() < this.awaitingReplyUntil;
      if (awaiting) this.addressPending++;
      void this.respondIfAddressed(text).finally(() => {
        if (awaiting) this.addressPending--;
        this.updateOrb();
      });
      return;
    }
    // Still talking when their answer was stored (they paused, then went on): it belongs to that answer.
    if (this.appendToRecorded(text, startP)) return;
    this.onTurnUtterance(text, startP, false);
  }

  private noteUtterance(text: string, start: number, typed: boolean) {
    this.utterSeq++;
    this.utterances.push({ text, start, stepId: this.step?.id ?? (this.state.index < 0 ? 'intro' : 'closing'), typed });
    if (this.utterances.length > 120) this.utterances.shift();
  }

  /** A question put to the moderator must get a reply (watched in checkTurn; cleared when the moderator speaks). */
  private noteQuestion(text: string) {
    if (this.state.index >= this.steps.length || this.wrap) return;
    if (isDirectQuestion(text, this.mod.language)) this.pendingQuestion = { text, at: performance.now() };
  }

  /** A reply to something the participant said to the moderator while working (rule 3: practical questions get a direct answer). */
  private replyToParticipant(text: string, overdue = false) {
    const rt = this.rt;
    if (!rt) return;
    const s = this.step;
    const task = s?.type === 'task' && this.state.taskPhase !== 'post' ? s : null;
    this.lastDirectedAt = performance.now();
    rt.requestResponse(
      `${buildModeratorInstructions(this.protocol, this.steps)}\n\n# NOW\n${replyInstruction(quoteSafe(text), { assistance: Boolean(task?.assistance), overdue, task: Boolean(task) })}`,
    );
  }

  private dropCaption(itemId: string) {
    const cid = `participant:${itemId}`;
    if (this.state.captions.some((c) => c.id === cid)) this.set({ captions: this.state.captions.filter((c) => c.id !== cid) });
  }

  /**
   * Quiet phases (active task, exploration, on-screen questionnaire): what is this utterance?
   * Decided by the model itself in a silent out-of-band check (works in any language, and it hears
   * the audio); falls back to punctuation / English keywords on timeout. During a task it also
   * recognises "I'm done" (→ wrap-up), a delivered tell/explain answer (→ wrap-up without asking),
   * skip requests, and a participant who is stuck or frustrated.
   */
  private async respondIfAddressed(text: string) {
    const rt = this.rt;
    if (!rt) return;
    const step = this.step;
    const stepId = step?.id;
    const awaiting = performance.now() < this.awaitingReplyUntil;
    this.awaitingReplyUntil = 0;
    const onScreenForm = step?.type === 'questionnaire';
    const task = step?.type === 'task' ? step : null;
    if (onScreenForm && awaiting) {
      this.turnChecks.push({ text, addressed: true, label: 'ADDRESSED', via: 'reply', verdict: null, at: this.queue.now() });
      this.replyWhenFinished(text, () => rt.requestResponse());
      return;
    }
    // Reply to "Is that all for this task?": a yes ends the task, a no lets them carry on.
    const finishReply = Boolean(task) && this.finishAskedAt > 0 && performance.now() - this.finishAskedAt < 60_000;
    if (finishReply) {
      this.finishAskedAt = 0;
      const en = this.isEnglish();
      const t = text.trim().toLowerCase();
      const no = en && /^(no|nope|not yet|nah|wait|hold on|one (sec|second|moment)|i('| a)?m not|actually)\b|\b(keep going|not (done|finished)|still)\b/.test(t);
      const yes = !no && en && /^(yes|yeah|yep|yup|sure|i think so|i guess|correct|right|ok(ay)?,? (that'?s|i'?m)|that'?s (all|it))\b|\b(i('| a)?m (done|finished)|that'?s (all|it))\b/.test(t);
      if (yes || no) {
        this.turnChecks.push({ text, addressed: true, label: yes ? 'DONE' : 'ADDRESSED', via: 'finish-check', verdict: null, at: this.queue.now() });
        if (this.rt !== rt || this.step?.id !== stepId || !this.quiet || this.wrap || this.state.taskPhase === 'post') return;
        if (yes) return this.startWrapUp('verbal');
        this.delivered = null;
        this.replyWhenFinished(text, () => this.directed(en ? `Say exactly this: "Okay, take your time." Nothing else.` : `In ${languageName(this.mod.language)}, say only a short "Okay, take your time." Nothing else.`));
        return;
      }
    }
    const quoted = quoteSafe(text).replace(/"/g, "'");
    const prompt = task
      ? `You are a silent turn-taking classifier for a usability-test moderator — you are NOT talking to anyone. The participant is working on this task (they were told: "${task.instruction.replace(/"/g, "'")}") and thinking aloud. Their most recent utterance (it may be in any language) was transcribed as: "${quoted}".${finishReply ? ' The moderator had just asked whether that is all for this task: a yes in any form ("yes", "that\'s it", "ja") is DONE; a no or "not yet" is ADDRESSED.' : awaiting ? ' The moderator had just asked them something.' : ''}
Classify it with exactly one label:
DONE — they say they have finished the task or found what they were looking for ("I'm done", "I think that's it", "found it", "fertig"), in any language.
DELIVERED — ONLY if (a) the task asks them to tell, explain or describe something to the moderator AND in this utterance they state their final answer to it as an answer to the moderator (e.g. "The main claim is that…", "It costs 89 dollars."), or (b) they say they have just reached what the task asked for without saying they are finished (e.g. "Okay, it's in the cart now.", "And that's the booking confirmed."). Thinking aloud is NOT DELIVERED: describing what they see, reading text aloud, a plan, a guess about where to look, a half sentence, a question (e.g. "Do I click done?" is ADDRESSED) — when in doubt, answer NO.
SKIP — they want to skip, stop or give up on the task.
STUCK — thinking aloud that they cannot find or do not see something in the product, are lost, or sound frustrated or irritated. A question or request put to the moderator is never STUCK.
ADDRESSED — any question or request to the moderator: how to scroll, click or use the keyboard or the mouse, where the task text is, to hear the task or a name from it again ("whose post again?"), what the moderator meant, whether the moderator can hear them, to pause, wait or take a break, having to leave — or a reply to something the moderator just asked.
NO — thinking aloud, describing what they see or do, reading text aloud, talking to themselves, or noise.
Reply with exactly one word: DONE, DELIVERED, SKIP, STUCK, ADDRESSED or NO.`
      : `You are a silent turn-taking classifier for a usability-test moderator — you are NOT talking to anyone. The participant is ${
          onScreenForm ? 'filling in an on-screen questionnaire' : 'exploring the app and thinking aloud'
        }. Their most recent utterance (it may be in any language) was transcribed as: "${quoted}".
Answer YES if they are addressing the moderator and expect a reply or an action: answering a question the moderator just asked, a question to the moderator, a request for help or to repeat something, saying they are done / finished / want to skip, stop or give up${
          onScreenForm ? ', or saying a rating or answer for one of the on-screen items' : ''
        }. Answer NO if they are thinking aloud, describing what they see or do, reading text aloud, or asking themselves a question.
Reply with exactly one word: YES or NO.`;
    const verdict = await rt.classify(prompt, 4000);
    let label: TurnLabel | null = null;
    let via: string = 'model';
    const m = verdict ? /^\W*(DONE|DELIVERED|SKIP|STUCK|ADDRESSED|NO|YES)\b/i.exec(verdict) : null;
    if (m) {
      const v = m[1].toUpperCase();
      label = v === 'YES' ? 'ADDRESSED' : (v as TurnLabel);
      if (!task && (label === 'DONE' || label === 'DELIVERED' || label === 'SKIP' || label === 'STUCK')) label = 'ADDRESSED';
    } else {
      via = 'fallback';
      const en = (this.mod.language ?? 'en').toLowerCase().startsWith('en');
      if (task && en && /\b(i('| a)?m (done|finished)|i think i('| a)?m done|i found it|found it|that'?s it|done now)\b/i.test(text)) label = 'DONE';
      else label = /[?？؟¿]/.test(text) || (en && addressedToModerator(text)) ? 'ADDRESSED' : 'NO';
    }
    if (label === 'NO' && awaiting) {
      label = 'ADDRESSED';
      via = `${via}+reply`;
    }
    // A question put to the moderator ("How do I scroll?", "Whose post again?") is answered — it is
    // never thinking aloud, and never a reason for a skip reminder.
    if ((label === 'NO' || label === 'STUCK') && isDirectQuestion(text, this.mod.language)) {
      label = 'ADDRESSED';
      via = `${via}+question`;
    }
    // Being stuck is usually said while thinking aloud: the moderator stays quiet the first time (unless
    // it is a reply to the moderator) and reminds them once that they can skip if it happens again — but
    // not before a sensible share of the task's time has passed.
    const mayRemind = label === 'STUCK' && this.stuckCount + 1 >= 2 && this.skipReminderOk();
    const stuckReply = label === 'STUCK' && (awaiting || mayRemind);
    const addressed = label === 'STUCK' ? stuckReply : label !== 'NO';
    this.turnChecks.push({ text, addressed, label, via, verdict, at: this.queue.now() });
    if (this.turnChecks.length > 50) this.turnChecks.shift();
    // Stale (step changed, wrap-up already open, connection replaced)?
    if (this.rt !== rt || this.step?.id !== stepId || !this.quiet || this.wrap || this.state.taskPhase === 'post') return;
    switch (label) {
      case 'DONE':
        return this.startWrapUp('verbal');
      case 'DELIVERED':
        // Never ends the task by itself (it may be ongoing narration). If they go quiet after it, the
        // moderator asks once whether that is all; a yes ends the task.
        this.delivered = { text, at: performance.now() };
        return;
      case 'STUCK':
        this.stuckCount++;
        if (mayRemind) return this.replyWhenFinished(text, () => (this.skipReminderOk() ? this.remindSkip() : undefined));
        if (awaiting) this.replyWhenFinished(text, () => rt.requestResponse());
        return;
      case 'SKIP':
        this.replyWhenFinished(text, () => rt.requestResponse());
        return;
      case 'ADDRESSED':
        // A reply to something the moderator asked goes to the model as it is; anything else they say
        // to the moderator gets the "answer practical questions directly" turn.
        this.replyWhenFinished(text, () => (awaiting || onScreenForm ? rt.requestResponse() : this.replyToParticipant(text)));
        return;
      default:
        // Still talking after a reply was due: the reply waits for the end of this utterance too.
        if (this.replyDue) this.replyDue.last = text;
        return;
    }
  }

  /** Quiet phases: reply once the participant has finished this utterance (never into a thinking pause). */
  private replyWhenFinished(last: string, send: () => void) {
    this.replyDue = { since: performance.now(), last, send };
  }

  /** Is the participant talking right now? `relaxed`: the local mic meter may overrule the server VAD's end-of-turn lag. */
  private participantTalking(relaxed = false): boolean {
    const rt = this.rt;
    if (!rt) return false;
    const now = performance.now();
    if (relaxed && this.meterAlive && now - this.localVoiceAt > 400) return false;
    // The server's VAD still reports speech, but this microphone has been quiet for seconds (its
    // end-of-turn lag, or steady room noise it cannot let go of): nobody is talking. Without this the
    // moderator's next line — a task briefing, the rest of the intro — waited for as long as the VAD did.
    if (rt.userSpeaking && this.meterAlive && now - this.localVoiceAt > SERVER_VAD_STUCK_MS) return false;
    return rt.userSpeaking || now - this.lastSpeechStopAt < 300;
  }

  private sampleMic() {
    const lvl = this.micMeter && !this.state.muted ? this.micMeter.raw() : 0;
    if (lvl > 0.04) {
      this.localVoiceAt = performance.now();
      this.meterAlive = true;
    }
  }

  /** May "you can skip this one" be said now (once per task, not early in it, never over an open question)? */
  private skipReminderOk() {
    const s = this.step;
    if (s?.type !== 'task' || this.state.taskPhase !== 'active') return false;
    return skipReminderAllowed(
      { taskElapsedMs: this.taskElapsedMs(), timeLimitSec: s.timeLimitSec, questionPending: Boolean(this.pendingQuestion), paused: Boolean(this.pausedAt), alreadyReminded: this.skipReminded },
      this.pacing,
    );
  }

  /** Stuck or frustrated: tell them once per task that skipping is fine. */
  private remindSkip() {
    this.skipReminded = true;
    this.lastTrigger = performance.now();
    this.queue.push('observation', { kind: 'skip_reminder' });
    const en = (this.mod.language ?? 'en').toLowerCase().startsWith('en');
    this.directed(
      en
        ? `The participant seems stuck or frustrated. Briefly acknowledge it and say once, kindly and neutrally: "If you'd like, you can skip this one — just say so or press Skip." Nothing else. No hints, no apology for the design.`
        : `The participant seems stuck or frustrated. In ${languageName(this.mod.language)}, briefly and kindly say once that they can skip this task if they like, by saying so or pressing "Skip". Nothing else. No hints, no apology for the design.`,
    );
  }

  /** A moderator utterance as it was actually heard (cut at the interruption point when `truncated`). */
  private onAssistantTranscript(rid: string, text: string, phase?: string, truncated = false) {
    if (!text) return;
    this.caption('moderator', rid, text, true, false);
    this.transcriptLog.push({ role: 'moderator', text });
    if (this.state.index < 0) this.introHeardText += ' ' + text;
    if (this.step?.type === 'instruction') this.scriptHeardText = `${this.scriptHeardText} ${text}`.slice(-8000);
    this.queue.push('transcript.moderator', { text, responseId: rid, ...(phase ? { phase } : {}), ...(truncated ? { truncated: true } : {}) });
    // Which question was actually read out, completely and audibly (an interrupted reading does not
    // count). Only speech that starts after this moment can answer it.
    const cur = this.step && this.state.index >= 0 ? this.nextQuestion() : null;
    const ck = cur ? akey(this.step!.id, cur.id) : '';
    // A reading interrupted by noise is finished in a second turn: together they are the reading.
    const soFar = cur ? `${this.questionHeardText.get(ck) ?? ''} ${text}`.trim() : '';
    if (cur) this.questionHeardText.set(ck, soFar.slice(-4000));
    if (cur && (this.isReadingOfQuestion(text, cur, truncated) || (soFar !== text && !cur.translateTo && isReadingOf(soFar, cur.prompt, 0.9)))) {
      const k = ck;
      this.askedQuestions.add(k);
      this.askCounts.set(k, (this.askCounts.get(k) ?? 0) + 1);
      this.questionHeardAt.set(k, performance.now());
    }
    if (this.wrap?.phase === 'asking' && /[?？؟]/.test(text)) this.wrap.questionHeard = true;
    // The moderator asked something during a quiet phase: the next utterance is the answer.
    this.awaitingReplyUntil = /[?？؟]/.test(text) && this.quiet ? performance.now() + 60_000 : 0;
    if (this.step?.type === 'task' && this.state.taskPhase === 'briefing') {
      // (A reading interrupted by noise is finished in a second turn: together they are the reading.)
      this.briefingHeardText = `${this.briefingHeardText} ${text}`.slice(-6000);
      if (isReadingOf(text, (this.step as TaskStep).instruction) || isReadingOf(this.briefingHeardText, (this.step as TaskStep).instruction, 0.85)) this.instructionHeard = true;
    }
    // Follow-up accounting: a question that isn't a reading of the current prompt counts as a follow-up.
    if (this.completeSince && /[?？؟]/.test(text)) this.completeAsked = performance.now();
    if (/[?？؟]/.test(text) && this.step && this.state.index >= 0) {
      const q = this.nextQuestion();
      const prompts = [q?.prompt, this.step.type === 'task' ? (this.step as TaskStep).instruction : undefined].filter(Boolean) as string[];
      const isPrompt = prompts.some((p) => isReadingOf(text, p));
      const countable = this.step.type !== 'task' || this.state.taskPhase === 'post';
      if (!isPrompt && countable && this.briefDelivered) {
        this.followUpsUsed++;
        this.stepPrompted = true; // a moderator follow-up: what happens next in this step is no longer unprompted
        if (this.step.type === 'task' && !q && this.observed.size && !this.behaviourProbeAsked) {
          this.behaviourProbeAsked = true;
          this.queue.push('moderator.probe', { reason: [...this.observed.keys()].join(','), observed: [...this.observed.values()], text, phase: 'post_task' });
        }
      }
    }
    if (this.state.index >= this.steps.length && isReadingOf(text, this.protocol.closing)) this.closingSpoken = true;
  }

  /** Was `text` (a moderator line as heard) a complete reading of `q`? */
  private isReadingOfQuestion(text: string, q: Question, truncated: boolean) {
    // Translated live (standard instrument without a stored translation): any question the moderator asks while it is current.
    if (q.translateTo) return /[?？؟]/.test(text) && !truncated;
    return isReadingOf(text, q.prompt, truncated ? 0.9 : 0.6);
  }

  // ── step machine ───────────────────────────────────────────────────────────
  private questionQueue(): Question[] {
    const s = this.step;
    if (!s) return [];
    if (s.type === 'task') return this.state.taskPhase === 'post' ? stepQuestions(s, this.mod.language) : [];
    return stepQuestions(s, this.mod.language);
  }

  private isHandled(q: Question) {
    const s = this.step!;
    return Boolean(this.state.answers[akey(s.id, q.id)]) || this.skipped.has(q.id);
  }

  private queueAnswered() {
    return this.questionQueue().filter((q) => this.isHandled(q)).length;
  }

  private nextQuestion(): Question | null {
    return this.questionQueue().find((q) => !this.isHandled(q)) ?? null;
  }

  private remainingFollowUps(): number {
    const s = this.step;
    const budget = followUpBudget(this.mod, s ?? undefined);
    if (s?.type === 'interview') {
      const q = this.nextQuestion();
      if (q && q.id !== this.followUpQuestionId) {
        this.followUpQuestionId = q.id;
        this.followUpsUsed = 0;
      }
    }
    return Math.max(0, budget - this.followUpsUsed);
  }

  private briefCtx(): BriefContext {
    const queue = this.questionQueue();
    return {
      protocol: this.protocol,
      steps: this.steps,
      index: this.state.index,
      taskPhase: this.state.taskPhase ?? undefined,
      remainingFollowUps: this.remainingFollowUps(),
      nextQuestion: this.step && this.step.type !== 'instruction' ? this.nextQuestion() : undefined,
      answeredCount: queue.filter((q) => this.isHandled(q)).length,
      exploreLeftSec: this.state.exploreEndsAt ? Math.max(0, (this.state.exploreEndsAt - Date.now()) / 1000) : undefined,
      timesAsked: (() => {
        const q = this.step && this.step.type !== 'instruction' ? this.nextQuestion() : null;
        return q ? this.askCounts.get(akey(this.step!.id, q.id)) ?? 0 : 0;
      })(),
      taskEndedAs: this.step?.type === 'task' && this.state.taskPhase === 'post' ? this.taskOutcome?.outcome : undefined,
      taskElapsedSec: this.state.taskStartedAt ? (Date.now() - this.state.taskStartedAt) / 1000 : undefined,
      taskTimeLeftSec: this.state.taskDeadline ? Math.max(0, (this.state.taskDeadline - Date.now()) / 1000) : null,
      taskOutcomeSet: Boolean(this.taskOutcome),
      questionnaireSubmitted: this.questionnaireSubmitted,
      appVisible: this.state.appVisible,
      observedBehaviour: this.step?.type === 'task' && this.state.taskPhase === 'post' && !this.behaviourProbeAsked ? [...this.observed.values()] : undefined,
    };
  }

  brief(): ModeratorBrief {
    return buildBrief(this.briefCtx());
  }

  /**
   * Enter step `index` (-1 intro, steps.length closing).
   * mode 'announce' → inject the brief as a system item + ask for a response (runner-initiated).
   * mode 'return' → the caller (a tool handler) returns the brief as tool output.
   */
  private enterStep(index: number, mode: 'announce' | 'return', prefix?: string, ack?: string): ModeratorBrief {
    const prev = this.step;
    if (prev) this.queue.push('step.exit', { index: this.state.index, type: prev.type }, { stepId: prev.id });
    this.clearStepTimers();
    const step = index >= 0 && index < this.steps.length ? this.steps[index] : null;
    this.skipped = new Set();
    this.followUpsUsed = 0;
    this.followUpQuestionId = null;
    this.heardSinceStep = false;
    this.questionnaireSubmitted = false;
    this.exploreDone = false;
    this.overlaySeenAt = 0;
    this.overlayGone = 0;
    this.overlayDone = false;
    this.stepEnteredAt = performance.now();
    this.briefDelivered = false;
    this.instructionHeard = false;
    this.briefingHeardText = '';
    this.taskOutcome = null;
    this.doneRequested = false;
    this.nudgesThisTask = 0;
    this.checkInDone = false;
    this.assistGeneral = 0;
    this.assistDirect = false;
    this.lastAssistTaskMs = null;
    this.observed = new Map();
    this.behaviourProbeAsked = false;
    this.stepPrompted = false;
    this.endWrap();
    this.skipReminded = false;
    this.stuckCount = 0;
    this.askCounts = new Map();
    this.questionHeardAt = new Map();
    this.questionPutAt = new Map();
    this.questionHeardText = new Map();
    this.owed = null;
    this.lastRecorded = null;
    this.completeSince = 0;
    this.completeAsked = 0;
    this.toolStreak = 0;
    this.stallPrompted = new Set();
    this.cutTurn = null;
    this.cutResumeReason = null;
    this.silencePrompted = new Set();
    this.cardRevealed = new Set();
    this.replyDue = null;
    this.delivered = null;
    this.finishReminded = false;
    this.finishAskedAt = 0;
    this.instructionAdvanceAsked = false;
    this.taskPriorMs = 0;
    this.pendingQuestion = null;
    this.scriptHeardText = '';
    this.exploreLeftMs = 0;
    this.mutedHoldLogged = new Set();
    // Anything said before this step's first moderator line is not a reply to it.
    this.resetTurn();
    this.queue.stepId = step?.id ?? (index < 0 ? 'intro' : 'closing');
    const showApp = Boolean(step && this.opts.start.appUrl && (step.type === 'task' || ((step.type === 'instruction' || step.type === 'interview') && step.showApp)));
    this.set({
      index,
      step,
      taskNo: step?.type === 'task' ? taskNumber(this.steps, step) : null,
      taskPhase: step?.type === 'task' ? 'briefing' : null,
      taskStartedAt: null,
      taskDeadline: null,
      appVisible: showApp,
      card: null,
      pendingAction: null,
      canResume: false,
      exploreEndsAt: null,
      manualError: null,
      ruleHit: null,
    });
    // Resumed session: restore what the server knows about this step (see RunnerResume).
    const restored = this.resumeAt?.index === index ? this.resumeAt.progress : null;
    const reentered = Boolean(restored && this.resumeAt?.reentered);
    this.resumeAt = null;
    let taskAlreadyEnded = false;
    if (restored && step) {
      for (const qid of restored.skippedQuestionIds) this.skipped.add(qid);
      const done = step.type === 'task' ? restored.taskResults.find((x) => x.stepId === step.id) : undefined;
      if (done) {
        // The outcome is recorded: the task is not run again, only its remaining questions are asked.
        taskAlreadyEnded = true;
        this.taskWallStart = done.startedAt;
        this.taskEndedAt = done.endedAt;
        this.taskOutcome = { outcome: done.outcome, source: done.source === 'researcher' ? 'ai' : done.source };
        this.set({ taskPhase: 'post', appVisible: false });
      } else if (step.type === 'task' && restored.currentTask?.stepId === step.id) {
        this.taskPriorMs = restored.currentTask.activeMs;
      }
    }
    this.queue.push('step.enter', {
      index,
      type: step?.type ?? (index < 0 ? 'intro' : 'closing'),
      title: step?.title ?? (index < 0 ? 'Introduction' : 'Closing'),
      ...(reentered ? { resumed: true } : {}),
    });
    this.opts.onProgress?.(index);

    if (step?.type === 'task' && !taskAlreadyEnded) {
      // No start page = continue wherever the participant currently is in the app.
      if (this.opts.start.appUrl && step.startPath?.trim()) this.navigateApp(step.startPath.trim());
      // Task becomes active when the moderator finished reading it, on first interaction, or — when the
      // reading was never recognised — ~25 s after the step began. That fallback never overtakes a
      // briefing that is still being read (a late or long reading used to start the task clock, and
      // with it the stuck timers, while the participant was still listening).
      // A person moderates: they read the task out; its clock starts with the participant's first click or
      // key press in the app, or when the moderator starts it.
      if (this.state.moderated) void 0;
      else if (this.state.mode === 'manual') this.taskActivateTimer = setTimeout(() => this.activateTask('timeout'), 0);
      else
        this.taskStartPoll = setInterval(() => {
          if (this.step !== step || this.state.taskPhase !== 'briefing') return this.stopTaskStartPoll();
          if (this.pausedAt) return;
          const rt = this.rt;
          const now = performance.now();
          const busy = Boolean(rt && (rt.assistantAudioPlaying || rt.responding));
          if (taskStartFallbackDue({ sinceStepMs: now - this.stepEnteredAt, moderatorBusy: busy, sinceModeratorMs: now - Math.max(this.lastAssistantAudio, this.lastDirectedAt) })) this.activateTask('timeout');
        }, 500);
    }
    if (showApp) this.focusAppSoon();
    if (showApp && (step?.type === 'instruction' || step?.type === 'interview') && step.startPath?.trim()) this.navigateApp(step.startPath.trim());
    if (step?.type === 'instruction' && (step.exploreSeconds ?? 0) > 0 && this.state.mode === 'manual' && !this.state.moderated) this.startExplore();
    this.updateCard();
    this.applyTurnDetection();
    if (this.state.mode === 'manual') {
      this.refreshManualPrompt();
      return this.brief();
    }
    const brief = this.brief();
    if (mode === 'announce' && this.rt && index >= this.steps.length) {
      this.rt.cancelResponse();
      this.rt.addSystemItem(`${prefix ? `${prefix}\n` : ''}[STEP] ${JSON.stringify(brief)}`);
      this.sayClosing(ack);
      this.briefDelivered = true;
      return brief;
    }
    if (mode === 'announce' && this.rt && step?.type === 'task' && !this.isEnglish() && brief.task_number && (this.state.taskNo?.total ?? 0) > 1) {
      // English briefs say "Task two of four." themselves; other languages get it as a translated transition.
      ack = `${ack ? `${ack} ` : ''}Task ${brief.task_number}.`;
    }
    if (mode === 'announce' && this.rt) {
      this.rt.addSystemItem(`${prefix ? `${prefix}\n` : ''}[STEP] ${JSON.stringify(this.withAck(brief, ack))}`);
      // Verbatim text known: dictate this turn (no improvisation, no tool calls, no double reading).
      // Other languages: the first task also says once how to finish (English has it in the text).
      const finishHint =
        step?.type === 'task' && !this.isEnglish() && this.state.taskNo?.n === 1
          ? `\nThen add one short sentence in ${languageName(this.mod.language)}: when they are finished they can just say so or press the "I'm done" button.`
          : '';
      if (brief.say_verbatim) this.directed(this.sayWithAck(ack, brief.say_verbatim, 'Say the following text verbatim, completely and only once, and nothing else') + finishHint);
      else this.rt.requestResponse();
      this.briefDelivered = true;
    } else this.briefDelivered = true;
    return brief;
  }

  /** "Say "<ack>"" — or its equivalent in the session language. */
  /**
   * Dictate "<ack> <text>". In English the acknowledgement is part of the verbatim text (the model
   * reliably says it then); other languages get the ack as an instruction to translate.
   */
  private sayWithAck(ack: string | undefined, text: string, how: string) {
    if (!ack) return `${how}:\n"${text}"`;
    if (this.isEnglish()) return `${how}:\n"${ack} ${text}"`;
    return `${this.ackPhrase(ack)}, then — ${how.charAt(0).toLowerCase()}${how.slice(1)}:\n"${text}"`;
  }

  /** The brief as announced: in English the dictated acknowledgement is part of the verbatim text. */
  private withAck(b: ModeratorBrief, ack?: string): ModeratorBrief {
    return ack && b.say_verbatim && this.isEnglish() ? { ...b, say_verbatim: `${ack} ${b.say_verbatim}` } : b;
  }

  private isEnglish() {
    return (this.mod.language ?? 'en').toLowerCase().startsWith('en');
  }

  private ackPhrase(ack: string) {
    const lang = this.mod.language?.toLowerCase().split(/[-_]/)[0] ?? 'en';
    return lang === 'en' ? `Say "${ack}"` : `Say a short, natural ${languageName(this.mod.language)} equivalent of "${ack}"`;
  }

  private sayClosing(ack?: string) {
    this.closingAttempts++;
    this.closingRequestedAt = performance.now();
    if (!this.closingWatchdog) {
      this.closingWatchdog = setInterval(() => {
        if (this.finishing || this.disposed) return this.stopClosingWatchdog();
        // On-screen mode has its own Finish button; a long closing text that is still playing is fine.
        if (this.state.mode === 'manual' || this.rt?.assistantAudioPlaying) return;
        if (performance.now() - Math.max(this.closingRequestedAt, this.lastAssistantAudio) < 30_000) return;
        this.queue.push('observation', { kind: 'closing_timeout', note: 'The closing was not said within 30 s; the session was ended anyway.' });
        void this.finish();
      }, 5000);
    }
    this.directed(`The session is over. ${this.sayWithAck(ack, this.protocol.closing, 'Say exactly the following text, verbatim, and nothing else')}`);
  }

  private stopClosingWatchdog() {
    if (this.closingWatchdog) clearInterval(this.closingWatchdog);
    this.closingWatchdog = null;
  }

  private clearStepTimers() {
    if (this.cardRevealTimer) clearTimeout(this.cardRevealTimer);
    this.cardRevealTimer = null;
    if (this.exploreTimer) clearTimeout(this.exploreTimer);
    if (this.taskActivateTimer) clearTimeout(this.taskActivateTimer);
    this.exploreTimer = null;
    this.taskActivateTimer = null;
    this.stopTaskStartPoll();
  }

  private stopTaskStartPoll() {
    if (this.taskStartPoll) clearInterval(this.taskStartPoll);
    this.taskStartPoll = null;
  }

  /** Called whenever the moderator stops talking. */
  private onModeratorFinishedSpeaking() {
    const s = this.step;
    const w = this.wrap;
    if (w?.phase === 'asking' && w.questionHeard) {
      w.phase = 'listening';
      w.listenFrom = performance.now();
    }
    // Only a finished reading of the instruction starts the task. A leftover line from the previous
    // step (or an interrupted reading) must not start the clock; the 25 s timeout is the fallback.
    if (s?.type === 'task' && this.state.taskPhase === 'briefing' && this.instructionHeard && performance.now() - this.stepEnteredAt > 1500) this.activateTask('briefed');
    if (s?.type === 'instruction' && (s.exploreSeconds ?? 0) > 0 && !this.state.exploreEndsAt && !this.exploreDone && performance.now() - this.stepEnteredAt > 1500) this.startExplore();
    // An instruction without a question: once it has been read the runner goes on to the next step
    // itself (one turn: the next step's text). Only when the reading was not recognised is the model
    // asked to move on (complete_step) — that costs a round-trip of silence.
    if (s?.type === 'instruction' && !(s.exploreSeconds ?? 0) && !s.script.includes('?') && this.briefDelivered && !this.instructionAdvanceAsked && this.rt && performance.now() - this.stepEnteredAt > 1500) {
      this.instructionAdvanceAsked = true;
      if (isReadingOf(this.scriptHeardText, s.script, 0.85) && !this.participantTalking()) {
        this.queue.push('observation', { kind: 'step_summary', note: 'The instructions were read to the participant.' });
        this.queue.push('observation', { kind: 'auto_advance', reason: 'instruction read' });
        this.advance('[EVENT] The instructions of the previous step have been read. Continue with the next step below.');
      } else this.rt.requestResponse();
    }
    if (this.state.index >= this.steps.length && !this.closingSpoken && this.closingAttempts > 0 && !this.closingCheck) {
      // The closing turn said something else (e.g. finished an interrupted sentence): ask once more,
      // then end the session regardless — it must never hang at the very end.
      this.closingCheck = setTimeout(() => {
        this.closingCheck = null;
        const rt = this.rt;
        if (this.finishing || this.closingSpoken || this.state.index < this.steps.length) return;
        if (rt?.responding || rt?.assistantAudioPlaying || performance.now() - this.closingRequestedAt < 4000) return; // still on its way
        if (this.closingAttempts < 2) this.sayClosing();
        else void this.finish();
      }, 2500);
    }
    if (this.state.index >= this.steps.length && this.closingSpoken) {
      // Fallback if the model never calls end_session.
      setTimeout(() => {
        if (!this.finishing && this.state.index >= this.steps.length && !this.rt?.assistantAudioPlaying) void this.finish();
      }, 1500);
    }
  }

  private startExplore() {
    const s = this.step;
    if (s?.type !== 'instruction' || !s.exploreSeconds) return;
    const ends = Date.now() + s.exploreSeconds * 1000;
    this.set({ exploreEndsAt: ends });
    this.applyTurnDetection();
    this.exploreTimer = setTimeout(() => this.onExploreOver(), s.exploreSeconds * 1000);
  }

  /** Instruction steps with `endWhenClosed`: ends the step once the app's own overlay has opened and closed. */
  private async pollOverlay() {
    const s = this.step;
    if (this.overlayPollBusy || this.overlayDone || this.pausedAt || this.disposed || s?.type !== 'instruction' || !s.endWhenClosed || !this.state.appVisible || !this.bridge.connected) return;
    this.overlayPollBusy = true;
    try {
      const open = await this.bridge.query({ selector: s.endWhenClosed }, 900);
      if (this.disposed || this.step !== s || this.overlayDone) return;
      const now = performance.now();
      if (open) {
        this.overlayGone = 0;
        if (!this.overlaySeenAt) {
          this.overlaySeenAt = now;
          this.queue.push('observation', { kind: 'overlay_opened', selector: s.endWhenClosed });
        }
        return;
      }
      // (An unanswered query also reads as "not there": wait for a second one.)
      if (this.overlaySeenAt && ++this.overlayGone < 2) return;
      if (!this.overlaySeenAt && now - this.stepEnteredAt < OVERLAY_MISSING_MS) return;
      this.overlayDone = true;
      this.queue.push('observation', this.overlaySeenAt ? { kind: 'overlay_closed', selector: s.endWhenClosed, openMs: Math.round(now - this.overlaySeenAt) } : { kind: 'overlay_missing', selector: s.endWhenClosed });
      // A person moderating decides when to go on.
      if (this.state.moderated || this.exploreDone) return;
      if (this.exploreTimer) clearTimeout(this.exploreTimer);
      this.exploreTimer = null;
      this.onExploreOver();
    } finally {
      this.overlayPollBusy = false;
    }
  }

  private onExploreOver() {
    this.exploreDone = true;
    this.applyTurnDetection();
    if (this.state.mode === 'manual') {
      this.refreshManualPrompt();
      return;
    }
    // Wait until nobody is talking, then advance deterministically.
    const go = () => {
      if (this.disposed || this.step?.type !== 'instruction') return;
      // The voice was lost while waiting: on screen the participant moves on with Continue.
      if (this.state.mode === 'manual') return this.refreshManualPrompt();
      if (this.rt?.userSpeaking || this.rt?.assistantAudioPlaying) return void setTimeout(go, 800);
      this.advance('[EVENT] The exploration time is over. Briefly thank the participant neutrally ("Thanks."), then continue with the next step below.', 'Thanks.');
    };
    go();
  }

  /** Runner-initiated advance to the next step (announces the brief). */
  private advance(prefix?: string, ack?: string) {
    this.enterStep(this.state.index + 1, 'announce', prefix, ack);
  }

  private activateTask(reason: 'briefed' | 'interaction' | 'timeout' | 'manual') {
    const s = this.step;
    if (s?.type !== 'task' || this.state.taskPhase !== 'briefing') return;
    if (this.taskActivateTimer) clearTimeout(this.taskActivateTimer);
    this.stopTaskStartPoll();
    // A task that was running before a reload keeps the time already spent on it (the time the page
    // was gone does not count) — but always leaves at least 30 s before the time limit.
    const prior = Math.max(0, s.timeLimitSec ? Math.min(this.taskPriorMs, s.timeLimitSec * 1000 - 30_000) : this.taskPriorMs);
    this.taskPriorMs = 0;
    this.taskWallStart = Date.now() - prior;
    const deadline = s.timeLimitSec ? this.taskWallStart + s.timeLimitSec * 1000 : null;
    this.set({ taskPhase: 'active', taskStartedAt: this.taskWallStart, taskDeadline: deadline });
    this.taskActivatedPerf = performance.now();
    this.lastAppActivity = Math.max(this.lastAppActivity, this.taskActivatedPerf);
    this.confirmedSpeechAt = Math.max(this.confirmedSpeechAt, performance.now());
    this.focusAppSoon();
    this.queue.push('task.start', { startedAt: this.taskWallStart, timeLimitSec: s.timeLimitSec ?? null, startPath: s.startPath ?? null, trigger: reason, ...(prior ? { resumed: true, priorMs: prior } : {}) });
    this.applyTurnDetection();
    this.refreshManualPrompt();
  }

  /** End the active task (rule / timeout / skip / AI judgement). */
  private endTask(outcome: TaskOutcome, source: 'rule' | 'ai' | 'participant', evidence?: string, by?: 'moderator') {
    const s = this.step;
    if (s?.type !== 'task' || this.state.taskPhase === 'post') return;
    if (this.state.taskPhase === 'briefing') this.activateTask('interaction');
    const endedAt = Date.now();
    this.taskEndedAt = endedAt;
    this.taskOutcome = { outcome, source };
    this.queue.push('task.end', {
      outcome,
      source,
      startedAt: this.taskWallStart,
      endedAt,
      durationMs: endedAt - this.taskWallStart,
      ...(evidence ? { evidence } : {}),
      ...(by ? { by } : {}),
    });
    this.followUpsUsed = 0;
    const viaDone = Boolean(this.wrap && this.wrap.source !== 'delivered' && this.wrap.source !== 'model') && this.state.canResume;
    // (With a person moderating, the app stays on screen while they talk about the task.)
    this.set({ taskPhase: 'post', appVisible: this.state.moderated ? this.state.appVisible : false, taskDeadline: null, pendingAction: null, canResume: viaDone });
    this.doneRequested = false;
    this.endWrap();
    this.replyDue = null;
    // Thinking aloud during the task is never an answer to the post-task questions.
    this.resetTurn();
    this.applyTurnDetection();
    this.updateCard();
    this.refreshManualPrompt();
  }

  /**
   * The runner ended the task (rule, timeout, skip button). If the step still has something to
   * ask (post-task questions, or follow-ups when `allowProbes`), the moderator acknowledges and
   * asks it; otherwise the runner moves on to the next step itself (one acknowledgement + the next
   * step's text — no improvised filler, no redundant tool calls).
   */
  private announceTaskEnd(text: string, ack: string, allowProbes = true, summary?: string) {
    if (!this.rt) return;
    this.rt.cancelResponse();
    if (!this.nextQuestion() && !(allowProbes && this.postTaskProbesAvailable())) {
      this.queue.push('observation', { kind: 'step_summary', note: summary ?? text.split('. ')[0] });
      this.advance(`[EVENT] ${text} This task is finished; move on to the next step below.`, ack);
      return;
    }
    const b = this.brief();
    this.rt.addSystemItem(`[EVENT] ${text}\n[STEP] ${JSON.stringify(this.withAck(b, ack))}`);
    // The runner knows exactly what must be said next: direct it (no improvisation, no tools).
    if (b.say_verbatim) this.directed(this.sayWithAck(ack, b.say_verbatim, 'Say this verbatim and nothing else (the question exactly as written)'));
    else this.rt.requestResponse();
  }

  /** Follow-up probes the post-task brief would offer (researcher probes or observed behaviour). */
  private postTaskProbesAvailable() {
    const s = this.step;
    if (s?.type !== 'task') return false;
    const mod = this.mod;
    if (mod.style === 'unmoderated' || mod.probingLevel === 'none' || this.remainingFollowUps() <= 0) return false;
    return (s.probes ?? []).some((p) => p.trim()) || this.observed.size > 0;
  }

  /** A response whose content the runner dictates (full rules + a NOW section, tools disabled). */
  private directed(now: string) {
    this.lastDirectedAt = performance.now();
    this.rt?.requestResponse(`${buildModeratorInstructions(this.protocol, this.steps)}\n\n# NOW\n${now}\nDo not continue, finish or repeat any earlier (interrupted) sentence of yours.`, 'none');
  }

  /** The moderator started speaking while a question is current: that is its reading — show its card. */
  private revealCard() {
    const s = this.step;
    if (!s || this.state.index < 0 || (s.type === 'questionnaire' && questionnaireOnScreen(s))) return;
    const q = this.nextQuestion();
    if (!q) return;
    const k = akey(s.id, q.id);
    if (this.cardRevealed.has(k)) return;
    this.cardRevealed.add(k);
    this.updateCard();
  }

  /** The question's card is on screen from now on: the participant can read it, so speech from here on can answer it. */
  private notePut(k: string) {
    if (!this.questionPutAt.has(k)) this.questionPutAt.set(k, performance.now());
  }

  private updateCard() {
    const s = this.step;
    let card: CardState | null = null;
    // A person moderates: they ask the questions and record the answers; nothing is asked on screen.
    if (s && !this.state.moderated) {
      if (s.type === 'questionnaire' && questionnaireOnScreen(s)) {
        card = { kind: 'questionnaire', stepId: s.id, title: s.title, questions: stepQuestions(s, this.mod.language), submitted: this.questionnaireSubmitted };
      } else {
        // Every question gets an on-screen card (open ones too): the question text, an optional typed
        // answer and an "I'm not sure" control — so the participant always sees what is being asked.
        // With a voice moderator it appears when the moderator starts reading the question (nobody
        // answers a question that has not been asked yet).
        const q = this.nextQuestion();
        const k = q ? akey(s.id, q.id) : '';
        const shown = q && (this.state.mode !== 'voice' || this.cardRevealed.has(k) || this.askedQuestions.has(k) || Boolean(this.state.answers[k]));
        if (q && shown) {
          card = { kind: 'question', stepId: s.id, questions: [q], activeQuestionId: q.id };
          this.notePut(k);
        }
        else if (this.state.card && this.state.card.stepId === s.id && this.state.card.kind === 'question') {
          // keep the last answered card visible until the next one appears or the step changes (shows the recorded answer)
          card = this.state.card;
        }
        if (q && !shown && !this.cardRevealTimer) {
          // Fallback: the reading never started (e.g. a dropped response) — show it anyway.
          this.cardRevealTimer = setTimeout(() => {
            this.cardRevealTimer = null;
            const cur = this.nextQuestion();
            if (cur && this.step === s) {
              this.cardRevealed.add(akey(s.id, cur.id));
              this.updateCard();
            }
          }, 8000);
        }
      }
    }
    this.set({ card });
  }

  private refreshManualPrompt() {
    if (this.state.mode !== 'manual') return;
    const s = this.step;
    if (this.state.moderated) {
      // The moderator does the talking; the screen only says where we are (the task itself is in the panel).
      const text = this.state.index < 0 ? 'Your moderator will get you started.' : !s ? 'That’s everything. Thank you for taking part.' : s.type === 'task' ? s.instruction : 'Your moderator will take you through this part.';
      return void this.set({ manualPrompt: text });
    }
    const b = this.brief();
    let text = b.say_verbatim ?? '';
    if (!text && s?.type === 'questionnaire') text = 'Please answer the questions below and press Submit.';
    if (s?.type === 'task' && this.state.taskPhase === 'active') text = (s as TaskStep).instruction;
    if (s?.type === 'task' && this.state.taskPhase === 'post' && !this.nextQuestion()) text = 'Thanks. Press Continue when you are ready.';
    if (s?.type === 'instruction' && (s.exploreSeconds ?? 0) > 0 && !this.exploreDone) text = s.script;
    this.set({ manualPrompt: text || null });
  }

  // ── answer windows (runner-owned turn-taking) ──────────────────────────────
  private resetTurn() {
    this.turn = { listenFrom: performance.now(), heard: [], lastHeardAt: 0, typed: false, transcriptPending: false, responded: true, reprompted: false };
  }

  /** The moderator finished a turn: what the participant says from `from` on is the reply to it. */
  private openTurn(from: number) {
    this.turn = { listenFrom: from, heard: [], lastHeardAt: 0, typed: false, transcriptPending: Boolean(this.rt?.userSpeaking), responded: true, reprompted: false };
  }

  /** A (non-noise) utterance outside quiet phases. */
  private onTurnUtterance(text: string, start: number, typed: boolean) {
    const t = this.turn;
    // Started before the moderator's last turn was over (e.g. thinking aloud while a task ended): not a reply to it.
    if (!typed && start < t.listenFrom - 50) {
      this.queue.push('observation', { kind: 'turn_ignored', note: 'speech started before the moderator finished; not treated as a reply', text: text.slice(0, 200) });
      return;
    }
    t.heard.push(text);
    t.lastHeardAt = performance.now();
    t.typed = typed;
    t.transcriptPending = false;
    t.responded = false;
    this.owed = null; // they are talking again: the turn is handed over anew when they have finished
  }

  /** The question the participant may be answering aloud right now (none during tasks or on-screen forms). */
  private openSpokenQuestion(): Question | null {
    const s = this.step;
    if (!s || this.state.index < 0 || s.type === 'instruction') return null;
    if (s.type === 'questionnaire' && questionnaireOnScreen(s)) return null;
    if (s.type === 'task' && this.state.taskPhase !== 'post') return null;
    return this.nextQuestion();
  }

  private turnInput(closed: boolean) {
    const t = this.turn;
    return {
      heard: t.heard,
      typed: t.typed,
      now: performance.now(),
      listenFrom: t.listenFrom,
      lastHeardAt: t.lastHeardAt,
      lastUserSpeech: this.lastUserSpeech,
      userSpeaking: Boolean(this.rt?.userSpeaking),
      transcriptPending: t.transcriptPending,
      closed,
    };
  }

  /** Runs every 200 ms: replies that are due, the finish reminder, and the answer window. */
  private checkTurn() {
    // Time-based status changes ("Still thinking", "Your turn") need a re-check even without events.
    if (!this.disposed) this.updateOrb();
    const rt = this.rt;
    if (!rt || this.disposed || this.finishing || this.state.ended || this.pausedAt) return;
    const now = performance.now();
    for (const [id, seg] of this.pendingSpeech) if (seg.stop != null && now - seg.stop > SEGMENT_STALE_MS) this.pendingSpeech.delete(id);
    this.watchCutTurn(now);
    if (this.cutResumeReason) this.resumeCutTurn();
    if (this.progressTick(now)) return;
    if (this.state.mode !== 'voice') return;
    const s = this.step;
    // Quiet phases: a reply that is due waits until the participant has finished their utterance.
    const due = this.replyDue;
    if (due) {
      if (rt.assistantAudioPlaying || rt.responding || this.participantTalking()) return;
      const need = quietNeededMs(due.last, { closed: /[?？؟]["'”’)]*\s*$/.test(due.last.trim()) });
      if (now - this.lastUserSpeech < need && now - due.since < 10_000) return;
      this.replyDue = null;
      due.send();
      return;
    }
    if (this.answerOverdueQuestion(now)) return;
    if (this.continueIntro(now)) return;
    // A tell/explain task: they seem to have given their answer and gone quiet → remind them once how to finish.
    if (this.quiet && this.delivered && !this.finishReminded && !this.wrap && s?.type === 'task' && this.state.taskPhase === 'active') {
      const lastActivity = Math.max(this.lastUserSpeech, this.lastInteraction, this.lastAssistantAudio, this.delivered.at);
      if (!this.participantTalking() && !rt.assistantAudioPlaying && !rt.responding && now - lastActivity >= FINISH_ASK_QUIET_MS) this.askIfFinished();
      return;
    }
    if (this.quiet || this.wrap || this.state.index >= this.steps.length) return;
    if (rt.assistantAudioPlaying || rt.responding) return;
    const q = this.openSpokenQuestion();
    const d = turnDecision(this.turnInput(Boolean(q && q.kind !== 'open')));
    if (d.state === 'finished') {
      if (!this.turn.responded) this.respondToTurn(q);
      return;
    }
    // Silence is never an answer: re-read the question once, then move on without an answer.
    if (d.state === 'silent' && q && s) {
      const k = akey(s.id, q.id);
      const heardAt = this.questionHeardAt.get(k);
      if (heardAt == null || this.turn.listenFrom < heardAt - 50 || this.state.answers[k]) return;
      // Muted: they cannot answer aloud. The question is held (the screen says the microphone is muted
      // and that they can unmute or type) — never re-read into a muted microphone, never skipped for silence.
      if (this.state.muted) {
        if (d.quietMs >= ANSWER_SILENCE_MS && !this.mutedHoldLogged.has(k)) {
          this.mutedHoldLogged.add(k);
          this.queue.push('observation', { kind: 'muted_hold', questionId: q.id, note: 'The microphone is muted; the question is held instead of being skipped for silence.' });
        }
        return;
      }
      if (!this.silencePrompted.has(k)) {
        if (d.quietMs >= ANSWER_SILENCE_MS) this.repromptQuestion(q);
      } else if (d.quietMs >= ANSWER_SILENCE_AFTER_REPROMPT_MS) this.giveUpQuestion(q);
    }
  }

  /**
   * A direct question from the participant is never left unanswered: when no reply has started within
   * ~6 s (the classifier took it for thinking aloud, a response was dropped, the model stayed silent),
   * the runner asks for the reply itself.
   */
  private answerOverdueQuestion(now: number): boolean {
    const pq = this.pendingQuestion;
    const rt = this.rt;
    if (!pq || !rt) return false;
    if (this.wrap || this.state.index >= this.steps.length || this.lastAssistantAudioStart > pq.at) {
      this.pendingQuestion = null;
      return false;
    }
    if (!questionReplyOverdue({ now, askedAt: Math.max(pq.at, this.lastUserSpeech), moderatorSpokeAt: this.lastAssistantAudioStart }, this.pacing)) return false;
    if (rt.assistantAudioPlaying || this.participantTalking()) return false;
    // A reply that is being prepared gets a little longer before it is replaced — and outside the quiet
    // phases it is never replaced (it may be recording their answer; the stall watchdog covers that).
    if (rt.responding && (!this.quiet || now - pq.at < this.pacing.questionReplyMs * 2)) return false;
    this.pendingQuestion = null;
    this.replyDue = null;
    this.queue.push('observation', { kind: 'question_watchdog', text: pq.text.slice(0, 200), waitedMs: Math.round(now - pq.at) });
    if (rt.responding) rt.cancelResponse();
    this.turn.responded = true;
    this.replyToParticipant(pq.text, true);
    return true;
  }

  /**
   * The introduction was cut off (room noise, someone talking in the background, a question that got
   * its answer) and nobody is saying anything: the rest of it is said after a couple of seconds
   * instead of waiting for the participant to speak into the silence.
   */
  private continueIntro(now: number): boolean {
    const rt = this.rt;
    if (!rt || this.state.index >= 0 || !this.briefDelivered || this.introResumes >= 2 || rt.status !== 'connected') return false;
    if (rt.assistantAudioPlaying || rt.responding || this.participantTalking()) return false;
    const t = this.turn;
    if ((t.heard.length > 0 && !t.responded) || t.transcriptPending || this.pendingSpeech.size) return false;
    // Only once the intro has started and been interrupted; a reading that never began is the stall watchdog's.
    if (!this.introHeardText.trim() || !this.lastAssistantAudio) return false;
    if (now - Math.max(this.lastAssistantAudio, this.lastUserSpeech, this.lastDirectedAt) < this.pacing.introResumeMs) return false;
    const rest = this.unheardIntro();
    if (!rest) return false;
    this.introResumes++;
    this.cutTurn = null;
    this.cutResumeReason = null;
    this.queue.push('observation', { kind: 'intro_continued', n: this.introResumes, note: rest.slice(0, 300) });
    this.directed(`You were cut off before the participant had heard the whole introduction. Carry on with it: say exactly this and nothing else: "${rest}"`);
    return true;
  }

  /**
   * The server's VAD cut the moderator off, but nothing came of that "speech": no transcript within a
   * few seconds, or the server still reports speech while the local microphone has long been quiet
   * (steady room noise). The moderator carries on instead of leaving dead air.
   */
  private watchCutTurn(now: number) {
    const c = this.cutTurn;
    const rt = this.rt;
    if (!c || !rt || this.cutResumeReason) return;
    const localQuiet = this.meterAlive && now - this.localVoiceAt > 1500;
    if (rt.userSpeaking) {
      // Server VAD stuck on noise: after 3 s of a quiet local microphone, it no longer holds the moderator back.
      if (localQuiet && now - c.at > 3000) {
        this.relaxGateUntil = now + 4000;
        this.cutResumeReason = 'no speech at the microphone';
      }
      return;
    }
    if (this.pendingSpeech.size && now - this.lastSpeechStopAt < 4000) return; // its transcript is on the way
    if (now - Math.max(c.at, this.lastSpeechStopAt) > 2500) this.cutResumeReason = 'no transcript';
  }

  /**
   * Deterministic progress, every 200 ms: the session never waits on the model with nothing pending.
   *  - Every question of the step is handled → the runner advances after a short quiet grace (longer
   *    while a follow-up the moderator asked is still unanswered).
   *  - A finished answer turn was handed to the model and nothing came of it for ~12 s → the runner
   *    records the answer itself (open questions) or asks the model once more, then lets go.
   *  - A question that was never read out completely, with nobody talking for ~12 s → it is read (once).
   * Returns true when it acted.
   */
  private progressTick(now: number): boolean {
    const rt = this.rt;
    const s = this.step;
    if (!rt || !s || this.state.mode === 'manual' || rt.status !== 'connected' || this.wrap || this.state.index < 0 || this.state.index >= this.steps.length) return false;
    const t = this.turn;
    const talking = rt.assistantAudioPlaying || this.participantTalking() || (t.heard.length > 0 && !t.responded) || (t.transcriptPending && now - this.lastUserSpeech < 4000);
    if (this.stepComplete()) {
      if (!this.completeSince) {
        this.completeSince = now;
        this.completeAsked = 0;
      }
      if (talking) return false;
      const last = Math.max(this.completeSince, this.lastAssistantAudio, this.lastUserSpeech);
      // A follow-up the moderator asked is in the air: they get the time any question gets.
      const followUpOpen = this.completeAsked > 0 && this.lastUserSpeech < this.completeAsked;
      const need = followUpOpen ? ANSWER_SILENCE_MS : rt.responding ? STALL_MS : ADVANCE_GRACE_MS;
      if (now - last < need && this.toolStreak < 3) return false;
      this.autoAdvance(rt.responding ? 'stalled after all answers' : 'all answered');
      return true;
    }
    this.completeSince = 0;
    if (this.quiet || talking) return false;
    const idleFor = now - Math.max(this.lastAssistantAudio, this.lastUserSpeech, this.lastAnswerAt, this.lastDirectedAt, this.stepEnteredAt);
    const o = this.owed;
    if (o) {
      if (now - o.at < STALL_MS || idleFor < STALL_MS) return false;
      const q = o.q && this.openSpokenQuestion()?.id === o.q.id ? o.q : null;
      const answered = q ? this.answerState(s, q) === 'answered' : false;
      if (q && answered && q.kind === 'open') {
        this.queue.push('observation', { kind: 'stall_recovered', action: 'record', questionId: q.id });
        this.recordTurnAnswer(q, 'stall');
        return true;
      }
      if (o.tries < 1) {
        o.tries++;
        o.at = now;
        this.queue.push('observation', { kind: 'stall_recovered', action: 'retry', ...(q ? { questionId: q.id } : {}) });
        rt.cancelResponse();
        this.lastDirectedAt = now;
        if (q && answered) {
          const said = quoteSafe(this.saidSince(s.id, o.key).join(' ')).replace(/"/g, "'").trim();
          rt.requestResponse(
            `${buildModeratorInstructions(this.protocol, this.steps)}\n\n# NOW\nThe participant answered question_id "${q.id}". Their complete answer turn: "${said}". Call record_answer for question_id "${q.id}" now (declined: true if they did not know or did not really answer). Do not ask the question again.`,
            { type: 'function', name: 'record_answer' },
          );
        } else rt.requestResponse();
        return true;
      }
      this.owed = null;
      return false;
    }
    if (this.state.mode !== 'voice' || rt.responding) return false;
    const q = this.openSpokenQuestion();
    if (!q) return false;
    const k = akey(s.id, q.id);
    if (this.questionHeardAt.has(k) || this.stallPrompted.has(k) || this.state.answers[k] || idleFor < STALL_MS) return false;
    this.askAgain(q, 'question not read out');
    return true;
  }

  /** The participant finished their turn: let the moderator respond (record the answer, or reply). */
  private respondToTurn(q: Question | null, typed = false) {
    const rt = this.rt;
    const s = this.step;
    const t = this.turn;
    if (!rt) return;
    t.responded = true;
    const k = s && q ? akey(s.id, q.id) : '';
    this.queue.push('observation', { kind: 'turn_end', ...(q ? { questionId: q.id } : {}), waitedMs: Math.round(performance.now() - Math.max(this.lastUserSpeech, t.lastHeardAt)), ...(typed ? { typed: true } : {}) });
    // A reply to a follow-up on the answer just stored (the next question has not been put yet): their
    // words are added to that answer here, whether or not the model records it again.
    const r = this.lastRecorded;
    if (s && r && r.stepId === s.id && r.q.kind === 'open' && (!q || !this.questionPutAt.has(k))) {
      const prev = this.state.answers[r.key];
      const all = this.saidSince(s.id, r.key).join(' ').replace(/\s+/g, ' ').trim().slice(0, 4000);
      if (prev?.text && prev.source !== 'screen' && all.length > prev.text.length && all.startsWith(prev.text.slice(0, 40))) {
        this.queue.push('observation', { kind: 'answer_continued', questionId: r.q.id });
        this.storeAnswer(s.id, r.q, { ...prev, text: all, declined: undefined });
      }
    }
    this.owed = { at: performance.now(), key: k, q, tries: 0, substantive: false };
    this.reaskGuard = null;
    if (s && q && this.answerState(s, q) === 'answered') {
      // Everything they have said since the question was put to them (not only the last utterance).
      const all = this.saidSince(s.id, k).join(' ');
      const said = quoteSafe(all).replace(/\s+/g, ' ').replace(/"/g, "'").trim();
      const last = (t.heard[t.heard.length - 1] ?? '').trim();
      const substantive = q.kind === 'open' && wordCount(all) >= SUBSTANTIVE_WORDS && !/[?？؟]["'”’)]*$/.test(last);
      this.owed.substantive = substantive;
      // A real answer to an open question with nothing left to probe: the runner stores their words
      // itself and moves on. The model is not asked whether it is an answer (it once re-asked instead).
      if (substantive && !this.followUpPossible(q)) return this.recordTurnAnswer(q, 'turn');
      if (substantive) this.reaskGuard = { key: k, q };
      const instr = buildModeratorInstructions(this.protocol, this.steps);
      this.lastDirectedAt = performance.now();
      if ((this.askCounts.get(k) ?? 0) >= 2) {
        // "Never ask the same question more than twice": record what they said.
        rt.requestResponse(
          `${instr}\n\n# NOW\nYou have already asked question "${q.id}" twice. Do not ask it again. Their complete answer turn: "${said}". Call record_answer for question_id "${q.id}" now with what the participant said in their own words (declined: true if they did not know, did not see it or did not really answer).`,
          { type: 'function', name: 'record_answer' },
        );
        return;
      }
      rt.requestResponse(
        `${instr}\n\n# NOW\nThe participant has finished their turn. Their complete answer turn (everything they said after you asked question_id "${q.id}"): "${said}". ${
          substantive
            ? `They HAVE answered the question: call record_answer for question_id "${q.id}" now, without saying anything first. Do NOT ask the question again, do not rephrase it and never offer answer options or a scale.`
            : `If it answers the question, call record_answer for question_id "${q.id}" now with their complete answer in their own words (declined: true if they do not know or did not see it), without saying anything first. If instead they asked you something (what the question means, to repeat it, how the session works, how to scroll, pause, unmute or use a button of the study tool), answer it plainly, directly and briefly — never with a counter-question — re-read the question if they asked for that, exactly as written and without adding answer options — and do not record anything.`
        } Never use anything they said before you asked the question.`,
      );
      return;
    }
    rt.requestResponse();
  }

  /** What the participant has said (noise excluded) since question `k` was put to them — its card appeared. */
  private saidSince(stepId: string, k: string): string[] {
    const from = this.questionPutAt.get(k);
    if (from == null) return [];
    return this.utterances.filter((u) => u.stepId === stepId && u.start >= from - 300).map((u) => u.text);
  }

  /**
   * Can the current question take an answer by voice?
   *   unasked  — not put to the participant yet;
   *   cut      — its reading was cut off and nothing that could be an answer was said since;
   *   silent   — read out completely, nothing said since;
   *   answered — they said something after it was put. A reading that was cut off (by them, or by
   *              noise) still counts when the answer is real: the question is on screen, they can read it.
   */
  private answerState(s: Step, q: Question): 'unasked' | 'cut' | 'silent' | 'answered' {
    const k = akey(s.id, q.id);
    if (!this.questionPutAt.has(k)) return 'unasked';
    const said = this.saidSince(s.id, k);
    const heard = this.questionHeardAt.has(k);
    if (!said.length) return heard ? 'silent' : 'cut';
    if (heard || q.kind !== 'open') return 'answered';
    return wordCount(said.join(' ')) >= CUT_OFF_ANSWER_WORDS ? 'answered' : 'cut';
  }

  /** May the moderator still ask a follow-up in this step (after `q`)? */
  private followUpPossible(q?: Question | null) {
    const s = this.step;
    if (!s || s.type === 'questionnaire' || s.type === 'instruction') return false;
    if (this.mod.style === 'unmoderated' || this.mod.probingLevel === 'none') return false;
    if (s.type === 'task' && !this.nextQuestion()) return this.postTaskProbesAvailable();
    return q?.allowFollowUp !== false && followUpBudget(this.mod, s) - this.followUpsUsed > 0;
  }

  /** Every question of the current step is handled (answered, declined or skipped): nothing is left to ask. */
  private stepComplete(): boolean {
    const s = this.step;
    if (!s || this.state.index < 0 || this.state.index >= this.steps.length) return false;
    if (s.type === 'instruction' || (s.type === 'questionnaire' && questionnaireOnScreen(s))) return false;
    if (s.type === 'task' && this.state.taskPhase !== 'post') return false;
    if (s.type !== 'task' && !this.questionQueue().length) return false;
    return !this.nextQuestion();
  }

  /**
   * The runner stores the participant's own words as the answer to open question `q` (no model call)
   * and moves on: a substantive answer is an answer, and a question that has one is never asked again.
   */
  private recordTurnAnswer(q: Question, via: 'turn' | 'reask' | 'stall') {
    const s = this.step;
    if (!s || !this.rt) return;
    const k = akey(s.id, q.id);
    const text = this.saidSince(s.id, k).join(' ').replace(/\s+/g, ' ').trim().slice(0, 4000);
    if (!text) return;
    const declined = wordCount(text) <= 10 && isDontKnow(text);
    this.queue.push('observation', { kind: 'answer_recorded_by_system', questionId: q.id, via });
    const prev = this.state.answers[k];
    this.storeAnswer(s.id, q, { ...(prev ?? {}), text, declined: declined ? true : undefined, source: this.turn.typed || this.state.mode === 'text' ? 'text' : 'voice' });
    this.lastRecorded = { key: k, stepId: s.id, q, at: performance.now() };
    this.continueAfterAnswer(
      'Thanks.',
      `[EVENT] The participant answered question_id "${q.id}" ("${quoteSafe(q.prompt)}"); the system recorded their own words. Do not call record_answer for it, never ask it again and do not comment on the answer.`,
    );
  }

  /**
   * An answer was stored without the model (on screen, or by the runner): say the acknowledgement and
   * the next question — or, when the step has nothing left, go on to the next step.
   */
  private continueAfterAnswer(ack: string, event: string) {
    const rt = this.rt;
    if (!rt || this.state.mode === 'manual') return;
    this.turn.responded = true;
    this.turn.heard = [];
    this.owed = null;
    this.reaskGuard = null;
    rt.cancelResponse();
    if (this.stepComplete() && !this.followUpPossible()) return this.autoAdvance('all answered', ack, event);
    const b = this.brief();
    rt.addSystemItem(`${event} Start with a brief neutral acknowledgement in the session language (like "${ack}") and go straight on with the brief below. Never narrate (no "noted", "I have what I need").\n[STEP] ${JSON.stringify(this.withAck(b, ack))}`);
    // The next text is known: dictate it (no improvisation, no tool calls). Otherwise the model follows the brief.
    if (b.say_verbatim && this.nextQuestion()) this.directed(this.sayWithAck(ack, b.say_verbatim, b.translate_to ? `Say this, translated faithfully into ${String(b.translate_to)}, and nothing else` : 'Say this verbatim and nothing else (the question exactly as written)'));
    else rt.requestResponse();
  }

  /** Nothing is left to ask in this step: the runner goes on by itself — the model is not waited for. */
  private autoAdvance(reason: string, ack?: string, event?: string) {
    const rt = this.rt;
    if (!rt || !this.step || this.state.mode === 'manual') return;
    // Acknowledge unless the moderator already spoke after the participant's last answer.
    const acked = this.lastAssistantAudioStart > Math.max(this.lastParticipantInput, this.lastAnswerAt);
    this.queue.push('observation', { kind: 'auto_advance', reason });
    rt.cancelResponse();
    this.advance(
      `${event ? `${event} ` : '[EVENT] '}Every question of this step is answered and recorded. Do not call record_answer or complete_step for it and do not ask anything else about it. Continue with the next step below.`,
      ack ?? (acked ? undefined : 'Thanks.'),
    );
  }

  /** Speech that was already under way when their (open) answer was stored, or that follows it before the moderator's next words, belongs to that answer. */
  private appendToRecorded(text: string, start: number): boolean {
    const r = this.lastRecorded;
    const s = this.step;
    if (!r || !s || s.id !== r.stepId || r.q.kind !== 'open' || performance.now() - r.at > 30_000) return false;
    if (!(start < r.at || this.lastAssistantAudioStart < r.at)) return false;
    const prev = this.state.answers[r.key];
    if (!prev || prev.source === 'screen' || !prev.text) return false;
    this.queue.push('observation', { kind: 'answer_continued', questionId: r.q.id });
    this.storeAnswer(s.id, r.q, { ...prev, text: `${prev.text} ${text}`.slice(0, 4000), declined: undefined });
    return true;
  }

  /**
   * The model's reply (its transcript, as soon as it is generated) reads the question again although
   * the participant has just given a substantive answer: that reply is not played; the runner stores
   * the answer and goes on.
   */
  private guardReask(rid: string, text: string) {
    const g = this.reaskGuard;
    const s = this.step;
    const rt = this.rt;
    if (!g || !s || !rt) return;
    if (akey(s.id, g.q.id) !== g.key || this.state.answers[g.key] || this.openSpokenQuestion()?.id !== g.q.id) return void (this.reaskGuard = null);
    if (!isReadingOf(text, g.q.prompt, 0.6)) return;
    this.reaskGuard = null;
    this.queue.push('observation', { kind: 'reask_blocked', questionId: g.q.id, note: text.slice(0, 200) });
    if (rt.assistantAudioPlaying) rt.stopAudio();
    else this.blockedRid = rid.split(':')[0]; // (transcript ids are `response:item`)
    this.recordTurnAnswer(g.q, 'reask');
  }

  /** Is the participant still in the middle of their answer (talking, in a thinking pause, transcript on its way)? */
  private answerStillOpen(q: Question) {
    if (!this.rt) return false;
    const d = turnDecision(this.turnInput(q.kind !== 'open'));
    return d.state === 'wait' && (this.turn.heard.length > 0 || Boolean(this.rt.userSpeaking));
  }

  /** Long silence after a question: read it once more, gently. */
  private repromptQuestion(q: Question) {
    const s = this.step!;
    this.silencePrompted.add(akey(s.id, q.id));
    this.queue.push('observation', { kind: 'answer_silence_reprompt', questionId: q.id });
    this.turn.responded = true;
    this.directed(
      this.sayWithAck(
        'Take your time.',
        speakableText(q.prompt, this.mod.language),
        q.translateTo ? `Ask this question again, translated faithfully into ${q.translateTo}, and nothing else` : 'Say the question again, verbatim and only once, and nothing else',
      ),
    );
  }

  /** Still no answer after the re-prompt: leave the question unanswered and move on (never record silence as an answer). */
  private giveUpQuestion(q: Question) {
    const rt = this.rt;
    const s = this.step;
    if (!rt || !s) return;
    this.skipped.add(q.id);
    this.queue.push('observation', { kind: 'question_skipped', questionId: q.id, reason: 'no answer (silence after the question was asked twice)' });
    this.updateCard();
    this.resetTurn();
    const ack = "Okay, let's continue.";
    if (!this.nextQuestion() && !(s.type === 'task' && this.postTaskProbesAvailable())) {
      this.queue.push('observation', { kind: 'step_summary', note: `No answer to "${q.id}".` });
      this.advance(`[EVENT] The participant did not answer question "${q.id}" (silence). It stays unanswered. Move on to the next step below.`, ack);
      return;
    }
    const b = this.brief();
    rt.cancelResponse();
    rt.addSystemItem(`[EVENT] The participant did not answer question "${q.id}" (silence after it was asked twice). It stays unanswered — do not ask it again and do not record an answer for it.\n[STEP] ${JSON.stringify(this.withAck(b, ack))}`);
    if (b.say_verbatim) this.directed(this.sayWithAck(ack, b.say_verbatim, 'Say this verbatim and nothing else'));
    else rt.requestResponse();
  }

  /**
   * They seem to have finished (gave what a tell/explain task asked for, or said they reached the
   * goal) and went quiet: ask once whether that is all. A yes ends the task (wrap-up, "Back to task"
   * still works); anything else lets them carry on. Neutral wording: never implies success.
   */
  private askIfFinished() {
    this.finishReminded = true;
    this.finishAskedAt = performance.now();
    this.lastTrigger = performance.now();
    this.queue.push('observation', { kind: 'finish_check', note: this.delivered?.text.slice(0, 200) });
    this.directed(
      this.isEnglish()
        ? `Say exactly this, kindly and neutrally: "Is that all for this task, or would you like to keep going?" Nothing else — never comment on what they said.`
        : `In ${languageName(this.mod.language)}, ask once, briefly and kindly, whether that is all for this task or whether they would like to keep going. Nothing else — never comment on what they said.`,
    );
  }

  // ── tool handling ──────────────────────────────────────────────────────────
  private async handleToolCall(call: FunctionCall): Promise<{ output: unknown; respond: boolean }> {
    let res: { output: Record<string, unknown>; respond: boolean };
    try {
      res = await this.runTool(call.name, call.args);
    } catch (e) {
      res = { output: { ok: false, error: (e as Error).message, hint: 'Call get_current_step.' }, respond: true };
    }
    const out = res.output as { ok?: boolean; error?: string; already_recorded?: string };
    this.toolStreak++;
    // The model acted on what they said (skipped, paused, recorded, asked for help): not an unanswered question.
    if (out.ok !== false && call.name !== 'log_observation' && call.name !== 'get_current_step') this.pendingQuestion = null;
    this.queue.push('moderator.tool', { name: call.name, args: call.args, ok: out.ok !== false, ...(out.error ? { error: out.error } : {}), ...(out.already_recorded ? { duplicate: true } : {}) });
    this.updateOrb();
    return res;
  }

  private err(error: string, hint?: string) {
    return { output: { ok: false, error, hint: hint ?? 'Follow the current brief.', current: this.brief() }, respond: true };
  }

  private async runTool(name: string, args: Record<string, unknown>): Promise<{ output: Record<string, unknown>; respond: boolean }> {
    if (this.state.ended || this.finishing) return { output: { ok: false, error: 'Session already ended.' }, respond: false };
    // Paused by the participant: nothing moves and the moderator stays silent until they press Resume.
    if (this.state.paused) return { output: { ok: false, error: 'The session is paused by the participant.', hint: 'Say nothing and call no tools. The system tells you when they are back.' }, respond: false };
    const s = this.step;
    switch (name) {
      case 'get_current_step':
        return { output: this.brief(), respond: true };

      case 'complete_step': {
        const idx = this.state.index;
        if (idx >= this.steps.length) return this.err('There is no next step.', 'Say the closing text verbatim if you have not yet, then call end_session.');
        if (idx < 0) {
          if (!this.heardSinceStep) return this.err('The participant has not replied yet.', 'Wait silently for the participant to reply to the intro.');
          // An intro cut off by the participant (or by noise) must still be heard in full: it may carry
          // the recording / consent check. Enforced twice at most (a translated intro can't be matched).
          const unheard = this.unheardIntro();
          if (unheard && this.introGateRejects < 2) {
            this.introGateRejects++;
            return this.err(
              'You were cut off: the participant has not heard the whole introduction yet.',
              `Do not skip it and do not call complete_step yet. If they asked or said something, reply in one short sentence; then say the rest of the introduction verbatim: "${unheard}" Then wait for their reply.`,
            );
          }
        } else if (s) {
          const block = this.completionBlocker(s);
          if (block) return this.err(block.error, block.hint);
        }
        if (s) this.queue.push('observation', { kind: 'step_summary', note: String(args.summary ?? '').slice(0, 1000) });
        if (idx + 1 >= this.steps.length) {
          const brief = this.enterStep(idx + 1, 'return');
          // Deterministic closing: the model must say exactly the closing text, nothing else, no tools.
          this.sayClosing();
          return { output: { ...brief, your_job: 'Say the closing text verbatim now. The session ends automatically afterwards; do not call any tool.' }, respond: false };
        }
        // The runner announces the next step itself — its text is dictated in one turn (no tool calls,
        // no deliberation over a tool result): the briefing starts as soon as the model can speak.
        // (Handing the brief back as the tool result cost a second, slower model round-trip.)
        this.enterStep(idx + 1, 'announce', '[EVENT] The previous step is complete. Continue with the next step below.');
        return { output: { ok: true, note: 'Step completed. The next step follows in the next instruction: say exactly what it tells you. Do not call any tool first.' }, respond: false };
      }

      case 'record_answer':
        return this.toolRecordAnswer(args);

      case 'set_task_outcome': {
        if (s?.type !== 'task') return this.err('The current step is not a task.');
        if (this.state.taskPhase === 'post') {
          // Redundant call (a rule, the time limit or a button already decided): ignored, outcome unchanged.
          return { output: { ...this.brief(), ignored: true, note: 'Ignored: the system already recorded the outcome of this task. Never call set_task_outcome after a task has ended. Continue with this brief.' }, respond: true };
        }
        const outcome = String(args.outcome);
        if (!['success', 'partial', 'failure'].includes(outcome)) return this.err('outcome must be success, partial or failure.');
        // Never cut the participant off: hold the outcome (and the "Thanks") until they have finished.
        if (this.state.mode !== 'manual' && this.rt) {
          // Only an explicit completion signal ("done", the button) ends a task — never the model on its
          // own (a tell/explain answer may still be ongoing narration).
          if (!this.wrap)
            return {
              output: { ok: false, error: 'The participant has not said they are done.', hint: 'Do not end the task yourself. Stay quiet and let them continue; the system tells you when to call set_task_outcome.' },
              respond: false,
            };
          const w = this.wrap;
          if (w.phase !== 'judging') await new Promise<void>((r) => w.waiters.push(r));
          if (this.step !== s || this.snapshot.taskPhase === 'post' || this.state.ended)
            return { output: { ...this.brief(), ignored: true, note: 'The task already ended meanwhile. Continue with this brief.' }, respond: false };
          // "Back to task" cancelled this wrap-up while the call was held: the task continues.
          if (this.wrap !== w)
            return { output: { ok: false, ignored: true, note: 'The participant went back to the task. Do not set an outcome; stay quiet and let them continue.' }, respond: false };
        }
        const w = this.wrap;
        const said = w?.heard.join(' ').trim();
        const ack = w?.ack || 'Thanks.';
        let evidence = String(args.evidence ?? '').slice(0, 1000);
        if (said && !evidence.includes(said.slice(0, 40))) evidence = `${evidence} Participant's own words at the end: "${said.slice(0, 400)}"`;
        // Deterministic rules override the AI judgement.
        const ruleHit = await this.checkRulesNow(s);
        if (ruleHit) this.endTask('success', 'rule', `Rule matched: ${ruleHit}. AI judgement: ${outcome} — ${evidence}`);
        else this.endTask(outcome as TaskOutcome, 'ai', evidence);
        if (this.state.mode === 'manual' || !this.rt) return { output: { ...this.brief(), note: 'Outcome recorded. Never tell the participant the outcome.' }, respond: true };
        // The runner says the acknowledgement and the next text itself (no improvised "Thanks" too early).
        this.announceTaskEnd('The task outcome is recorded. Never tell the participant the outcome or imply success or failure.', ack, true, evidence.slice(0, 500));
        return { output: { ok: true, note: 'Outcome recorded. Never tell the participant the outcome. The next instruction tells you what to say.' }, respond: false };
      }

      case 'log_observation': {
        const note = String(args.note ?? '').slice(0, 1000);
        if (!note) return this.err('note is required.');
        const severity = ['info', 'minor', 'major', 'critical'].includes(String(args.severity)) ? String(args.severity) : 'info';
        this.queue.push('observation', { note, severity, source: 'ai' });
        // Silent: no new response needed (avoid talking during tasks).
        return { output: { ok: true }, respond: !this.quiet };
      }

      case 'participant_requests_skip': {
        const reason = String(args.reason ?? '').slice(0, 500);
        if (s?.type === 'task' && this.state.taskPhase !== 'post') {
          this.endTask('abandoned', 'participant', reason ? `Participant asked to skip: ${reason}` : 'Participant asked to skip');
          return { output: { ...this.brief(), note: 'Task skipped. Continue with this brief.' }, respond: true };
        }
        if (s?.type === 'task' && this.taskOutcome?.source === 'participant' && Date.now() - this.taskEndedAt < 15_000 && !(this.queueAnswered() > 0)) {
          // Reaction to the "Skip task" button: the task is already skipped — never skip the post-task question too.
          return { output: { ...this.brief(), ignored: true, note: 'The task was already skipped by the participant. Continue with this brief.' }, respond: true };
        }
        const q = this.nextQuestion();
        if (q) {
          this.skipped.add(q.id);
          this.queue.push('observation', { kind: 'question_skipped', questionId: q.id, reason });
          this.updateCard();
          return { output: { ...this.brief(), note: 'Question skipped.' }, respond: true };
        }
        if (s?.type === 'task') return { output: { ...this.brief(), ignored: true, note: 'Nothing to skip: the task has already ended. Continue with this brief.' }, respond: true };
        return this.err('There is nothing to skip right now.');
      }

      case 'participant_needs_help': {
        if (s?.type !== 'task' || this.state.taskPhase !== 'active' || !s.assistance) {
          return { output: { ok: true, note: 'No assistance is available here. Redirect neutrally with ONE short open question ("What would you try?") or remind them once that they can skip. No hints.' }, respond: true };
        }
        const a = this.dueAssistance(true);
        if (!a) {
          return { output: { ok: true, note: 'Not now. Redirect neutrally with ONE short open question such as "What would you try?" or "Where would you look for it?" — no hints, no directions.' }, respond: true };
        }
        this.recordAssist(a, 'help_request');
        return {
          output: {
            ok: true,
            say_verbatim: a.text,
            note: a.level === 'direct' ? 'This is the direct cue: say it in one short sentence, adding nothing, then let them work.' : 'Say exactly this and nothing more, then let them work.',
          },
          respond: true,
        };
      }

      case 'pause_session': {
        if (!this.pause('voice', String(args.reason ?? ''))) return this.err('The session cannot be paused right now.', 'Carry on with the current brief.');
        return { output: { ok: true, note: 'Paused. The screen shows a Resume button. Say nothing until the system tells you the participant is back.' }, respond: false };
      }

      case 'finish_early': {
        if (this.state.index >= this.steps.length) return { output: { ok: true, note: 'The session is already ending.' }, respond: false };
        // Only after a one-line confirmation by voice: the moderator's last line was a question and the
        // participant has replied to it (or the runner already had it ask).
        const lastMod = this.transcriptLog.map((l) => l.role).lastIndexOf('moderator');
        const lastModText = lastMod >= 0 ? this.transcriptLog[lastMod].text : '';
        // (English: the moderator's last line was that question — "…finish / stop / leave …?" — and they replied to it.)
        const askedAndAnswered = this.isEnglish() && lastMod < this.transcriptLog.length - 1 && /\b(finish|stop|leave|end (the|this) session|wrap up)\b[^?]*\?/i.test(lastModText);
        const ask = this.finishEarlyAsk;
        const answeredSince = Boolean(ask) && this.utterSeq > ask!.seq && performance.now() - ask!.at < 120_000;
        if (args.confirmed !== true || !(answeredSince || askedAndAnswered)) {
          this.finishEarlyAsk = { at: performance.now(), seq: this.utterSeq };
          return {
            output: {
              ok: false,
              error: 'The participant has not confirmed yet.',
              hint: `Ask ONE short question now${this.isEnglish() ? `: "Would you like to finish now? What you've done so far is kept."` : ` in ${languageName(this.mod.language)}: whether they would like to finish now (what they have done so far is kept).`} Then wait for their reply. Only after a yes, call finish_early again with confirmed: true. After a no, carry on with the current brief.`,
            },
            respond: true,
          };
        }
        this.finishEarlyAsk = null;
        void this.finishEarly('voice');
        return { output: { ok: true, note: 'The session is ending now; everything recorded is kept. The next instruction tells you what to say.' }, respond: false };
      }

      case 'end_session': {
        if (this.state.index >= this.steps.length && !this.closingSpoken) {
          return { output: { ok: true, note: 'The session ends automatically once you have said the closing text verbatim.' }, respond: false };
        }
        if (this.state.index < this.steps.length) return this.err('The session is not finished yet.', 'Continue with the current brief.');
        if (!this.closingSpoken) return this.err('The closing text has not been said yet.', `Say this verbatim now: "${this.protocol.closing}" — then call end_session.`);
        const waitAudio = async () => {
          for (let i = 0; i < 40 && this.rt?.assistantAudioPlaying; i++) await new Promise((r) => setTimeout(r, 250));
          await this.finish();
        };
        void waitAudio();
        return { output: { ok: true }, respond: false };
      }
    }
    return this.err(`Unknown tool ${name}.`);
  }

  /** Why the current step cannot be completed yet (null = can complete). */
  private completionBlocker(s: Step): { error: string; hint: string } | null {
    switch (s.type) {
      case 'instruction': {
        if ((s.exploreSeconds ?? 0) > 0 && !this.exploreDone) {
          const left = this.state.exploreEndsAt ? Math.round((this.state.exploreEndsAt - Date.now()) / 1000) : s.exploreSeconds!;
          if (left > 3) return { error: `Exploration time is not over (${left}s left).`, hint: 'Stay quiet and let the participant explore. The system will tell you when the time is over.' };
        }
        if (s.script.includes('?') && !this.heardSinceStep) return { error: 'The participant has not replied yet.', hint: 'Wait silently for their reply.' };
        return null;
      }
      case 'task': {
        if (this.state.taskPhase !== 'post')
          return { error: 'The task is still in progress.', hint: 'Stay quiet and let them work. Do not end the task yourself and do not ask how it went: when the participant says they are done or presses "I\'m done", the system asks that and tells you when to call set_task_outcome. If they want to give up, call participant_requests_skip.' };
        const q = this.nextQuestion();
        if (q && q.required) return { error: `Required post-task question "${q.id}" is not answered yet.`, hint: `Ask it verbatim: "${speakableText(q.prompt, this.mod.language)}" and call record_answer.` };
        return null;
      }
      case 'questionnaire': {
        if (questionnaireOnScreen(s) && !this.questionnaireSubmitted) return { error: 'The participant has not submitted the questionnaire yet.', hint: 'Stay quiet and wait for the [EVENT] that it was submitted.' };
        const q = this.nextQuestion();
        if (!questionnaireOnScreen(s) && q) return { error: `Item "${q.id}" is not answered yet.`, hint: `Read it verbatim: "${speakableText(q.prompt, this.mod.language)}"` };
        return null;
      }
      default: {
        const q = this.nextQuestion();
        if (q && (q.required || s.type === 'interview'))
          return { error: `Question "${q.id}" has not been ${s.type === 'interview' ? 'asked/recorded' : 'answered'} yet.`, hint: `Ask it verbatim: "${speakableText(q.prompt, this.mod.language)}" and call record_answer (or participant_requests_skip if they decline).` };
        return null;
      }
    }
  }

  private toolRecordAnswer(args: Record<string, unknown>) {
    const s = this.step;
    if (!s) return this.err('There is no question right now.');
    const qid = String(args.question_id ?? '');
    const queue = this.questionQueue();
    const q = queue.find((x) => x.id === qid);
    if (!q) {
      const next = this.nextQuestion();
      return this.err(`Unknown question_id "${qid}" for the current step.`, next ? `The current question_id is "${next.id}".` : 'This step has no open question. Follow the brief.');
    }
    const onScreenForm = s.type === 'questionnaire' && questionnaireOnScreen(s);
    // An answer by voice is only accepted once the question has been put to the participant, from
    // speech that started after that, and once they have finished (never mid-answer, never silence).
    // A reading that was cut off does not stand in the way of a real answer: the question is on screen.
    const k = akey(s.id, q.id);
    if (this.state.mode === 'voice' && !onScreenForm && !this.state.answers[k]) {
      const st = this.answerState(s, q);
      if (st === 'unasked' || st === 'cut')
        return this.err(
          `Question "${q.id}" has not been asked yet — or your reading of it was cut off.`,
          `Ask it now${q.translateTo ? `, translated faithfully into ${q.translateTo}` : ', verbatim'}: "${speakableText(q.prompt, this.mod.language)}", then wait for the answer. Do not record anything the participant said before it.`,
        );
      if (st === 'silent')
        return {
          output: { ok: false, error: `The participant has not answered question "${q.id}" yet: what they said before you asked it is not an answer, and silence is not an answer.`, hint: 'Wait silently. The system tells you when they have finished answering.' },
          respond: false,
        };
      // (When the runner itself judged the turn finished and handed it over, speech that started since
      // — often background noise — does not hold the answer back; real words are appended to it.)
      if (this.answerStillOpen(q) && this.owed?.key !== k) {
        this.turn.responded = false; // respond again once they have finished
        return { output: { ok: false, error: 'The participant is still answering (they paused to think).', hint: 'Wait silently. The system tells you when they have finished; then record their complete answer.' }, respond: false };
      }
    }
    if (onScreenForm && this.questionnaireSubmitted) return this.err('The questionnaire was already submitted.', 'Follow the current brief.');
    const prev = this.state.answers[k];
    // Open answers are stored in the participant's own words: everything they said since the question
    // was put to them (all utterances, not the model's paraphrase and not only the last one).
    const said = q.kind === 'open' && !onScreenForm ? this.saidSince(s.id, k).join(' ').replace(/\s+/g, ' ').trim() : '';
    const summary = typeof args.text === 'string' ? args.text.trim().slice(0, 2000) : '';
    const given = said ? { ...args, text: said } : args;
    // "I don't know" is valid for every kind of question; asked twice already → keep what they said.
    const parsed = parseRecordAnswer(q, given, { timesAsked: this.askCounts.get(k) ?? 0, prev });
    if ('error' in parsed)
      return this.err(parsed.error, `Expected: ${describeScale(q) ?? 'free text'}. If the participant does not know, is not sure or did not see it, call record_answer with declined: true and their words in text.`);
    // A follow-up enrichment keeps the earlier numeric value unless a new one is given.
    const merged: AnswerValue = {
      ...(prev ?? {}),
      ...parsed,
      declined: parsed.declined ? true : undefined,
      text: parsed.text && prev?.text && !parsed.text.includes(prev.text) && args.value == null ? `${prev.text} — ${parsed.text}` : parsed.text ?? prev?.text,
      source: prev?.source === 'screen' && parsed.value == null && !parsed.choices ? 'screen' : this.state.mode === 'text' ? 'text' : 'voice',
    };
    // The same answer again (a model going round in circles): nothing is stored or logged a second
    // time, the model is told plainly, and the runner does the next thing itself.
    const sameValue = Boolean(prev) && prev!.value === merged.value && JSON.stringify(prev!.choices ?? null) === JSON.stringify(merged.choices ?? null) && Boolean(prev!.declined) === Boolean(merged.declined);
    const nothingNew = this.answerSeq.get(k) === this.utterSeq;
    if (prev && sameValue && (nothingNew || (prev.text ?? '') === (merged.text ?? ''))) {
      const done = this.stepComplete();
      setTimeout(() => this.kickProgress('repeated record_answer'), 0);
      return {
        output: {
          ok: true,
          already_recorded: q.id,
          note: done
            ? 'This answer is already recorded, and so is every other question of this step. Do not call record_answer again and say nothing: the step is closing and the system gives you the next step.'
            : `The answer to "${q.id}" is already recorded. Do not record it again and say nothing: the system tells you what comes next.`,
        },
        respond: false,
      };
    }
    this.storeAnswer(s.id, q, merged, said && summary && summary !== said ? { summary } : undefined);
    if (q.kind === 'open' && merged.source !== 'screen') this.lastRecorded = { key: k, stepId: s.id, q, at: performance.now() };
    this.turn.heard = [];
    this.turn.responded = true;
    // On-screen questionnaire answered aloud: the card shows it; stay quiet while they fill in the rest.
    if (onScreenForm) return { output: { ok: true, recorded: q.id, note: 'Recorded and shown on screen. Say nothing; let them continue.' }, respond: false };
    // Nothing left to ask and nothing to probe: the runner moves on itself (one acknowledgement and the
    // next step's text) instead of waiting for the model to call complete_step.
    if (this.state.mode !== 'manual' && this.rt && this.stepComplete() && !this.followUpPossible(q)) {
      this.autoAdvance('all answered', 'Thanks.');
      return { output: { ok: true, recorded: q.id, note: 'Recorded. Every question of this step is answered: the system moves on and tells you what to say next. Do not call complete_step.' }, respond: false };
    }
    return { output: { ...this.brief(), recorded: q.id, acknowledge: 'Begin your next turn with a brief neutral acknowledgement in the session language (like "Thanks." / "Got it."), then continue. Never narrate what you are doing.' }, respond: true };
  }

  /** The model is not getting anywhere (it repeats a tool call): the runner does the next thing itself. */
  private kickProgress(reason: string) {
    const s = this.step;
    const rt = this.rt;
    if (!s || !rt || this.disposed || this.state.ended || this.state.mode === 'manual') return;
    if (this.stepComplete()) {
      // (While a follow-up is possible the grace timer decides: the moderator may be about to ask it.)
      if (!this.followUpPossible() || this.toolStreak >= 2) this.autoAdvance(reason);
      return;
    }
    const q = this.openSpokenQuestion();
    if (!q || rt.assistantAudioPlaying || this.participantTalking()) return;
    const k = akey(s.id, q.id);
    if (this.questionHeardAt.has(k) || this.stallPrompted.has(k)) return;
    this.askAgain(q, reason, false);
  }

  /** The question was never read out completely and nothing is happening: the runner has it read (once). */
  private askAgain(q: Question, reason: string, countsAsReprompt = true) {
    const s = this.step;
    if (!s || !this.rt) return;
    const k = akey(s.id, q.id);
    this.stallPrompted.add(k);
    // (After a long silence this is the one re-reading the question gets: no "Take your time" on top.)
    if (countsAsReprompt) this.silencePrompted.add(k);
    this.queue.push('observation', { kind: 'stall_recovered', action: 'ask', questionId: q.id, reason });
    this.rt.cancelResponse();
    this.directed(
      q.translateTo
        ? `Ask this question, translated faithfully into ${q.translateTo}, and nothing else:\n"${speakableText(q.prompt, this.mod.language)}"`
        : `Say this question verbatim, only once, and nothing else:\n"${speakableText(q.prompt, this.mod.language)}"`,
    );
  }

  private storeAnswer(stepId: string, q: Question, a: AnswerValue, extra?: Record<string, unknown>) {
    const k = akey(stepId, q.id);
    const answers = { ...this.state.answers, [k]: a };
    this.set({ answers, ...(this.state.canResume ? { canResume: false } : {}) });
    this.answerSeq.set(k, this.utterSeq);
    this.lastAnswerAt = performance.now();
    this.owed = null;
    this.reaskGuard = null;
    this.toolStreak = 0;
    this.queue.push('answer', {
      stepId,
      questionId: q.id,
      ...(a.text != null ? { text: a.text } : {}),
      ...(a.value != null ? { value: a.value } : {}),
      ...(a.choices ? { choices: a.choices } : {}),
      ...(a.declined ? { declined: true } : {}),
      // Standard instruments: which wording (language + source) the participant was given.
      ...(q.wording ? { wording: q.wording } : {}),
      // Open answers by voice hold the participant's own words; the model's summary is kept beside them.
      ...(extra ?? {}),
      source: a.source,
      at: Date.now(),
    }, { stepId });
    this.updateCard();
  }

  // ── participant actions (UI) ───────────────────────────────────────────────
  answerFromScreen(stepId: string, q: Question, a: Omit<AnswerValue, 'source'>) {
    const s = this.step;
    if (!s || s.id !== stepId || this.state.paused) return;
    const prev = this.state.answers[akey(stepId, q.id)];
    // The same answer tapped again (impatient taps while the moderator is busy): nothing new to store or say.
    if (
      prev &&
      !prev.declined &&
      prev.value === a.value &&
      (a.text ?? prev.text ?? '') === (prev.text ?? '') &&
      JSON.stringify(a.choices ?? prev.choices ?? null) === JSON.stringify(prev.choices ?? null)
    )
      return;
    const wasCurrent = this.nextQuestion()?.id === q.id;
    this.storeAnswer(stepId, q, { ...prev, ...a, declined: undefined, source: 'screen' });
    if (s.type === 'questionnaire' && questionnaireOnScreen(s)) return; // reported on submit
    if (this.state.mode === 'manual') {
      this.refreshManualPrompt();
      return;
    }
    if (!this.rt) return;
    // Answered on screen: nothing said in this turn is still waiting for a reply.
    this.turn.responded = true;
    this.turn.heard = [];
    const label = a.choices?.join(', ') ?? (a.value != null ? String(a.value) : a.text ?? '');
    const scale = describeScale(q);
    if (wasCurrent && !prev) {
      // The runner says the acknowledgement and the next text itself (or moves on to the next step).
      this.continueAfterAnswer(
        'Thanks.',
        `[EVENT] The participant answered on screen: question_id "${q.id}" ("${quoteSafe(q.prompt)}") → ${quoteSafe(label)}${scale ? ` (${scale})` : ''}. It is recorded — do not call record_answer for it and do not ask it again. Never comment on the rating.`,
      );
    } else {
      this.rt.addSystemItem(`[EVENT] The participant changed their on-screen answer for "${q.id}" to ${quoteSafe(label)}. Already recorded; no need to respond.`);
    }
  }

  submitQuestionnaire() {
    const s = this.step;
    if (s?.type !== 'questionnaire' || this.questionnaireSubmitted) return;
    const missing = stepQuestions(s, this.mod.language).filter((q) => q.required && !this.state.answers[akey(s.id, q.id)]);
    if (missing.length) return;
    this.questionnaireSubmitted = true;
    this.queue.push('observation', { kind: 'questionnaire_submitted', instrument: s.instrument });
    this.applyTurnDetection();
    if (this.state.mode === 'manual') return void this.enterStep(this.state.index + 1, 'announce');
    this.advance('[EVENT] The participant submitted the questionnaire (answers recorded). Say "Thanks." and continue with the next step below.', 'Thanks.');
  }

  /** "I'm done" button during a task. */
  imDone() {
    const s = this.step;
    if (s?.type !== 'task' || this.state.taskPhase === 'post' || this.state.paused) return;
    if (this.state.taskPhase === 'briefing') this.activateTask('interaction');
    this.queue.push('observation', { kind: 'participant_done_button' });
    if (this.state.mode === 'manual' || !this.rt) {
      void this.checkRulesNow(s).then((hit) => {
        if (hit) this.endTask('success', 'rule', `Rule matched: ${hit}`);
        else this.endTask(s.successRules?.length ? 'failure' : 'partial', 'participant', 'Participant pressed "I\'m done"; no automatic success rule matched.');
      });
      return;
    }
    this.startWrapUp('button');
  }

  /**
   * "Back to task": the participant pressed (or said) "I'm done" by accident. Before the outcome is
   * recorded the wrap-up is simply dropped; after it (but before any post-task answer) the recorded
   * outcome is withdrawn (`task.resume`) and the task continues with its original start time.
   */
  resumeTask() {
    const s = this.step;
    if (s?.type !== 'task' || !this.state.canResume || this.state.ended || this.finishing || this.state.paused) return;
    const rt = this.rt;
    const recorded = this.state.taskPhase === 'post';
    rt?.cancelResponse();
    this.endWrap();
    this.doneRequested = false;
    this.replyDue = null;
    if (recorded) {
      this.queue.push('task.resume', { startedAt: this.taskWallStart, resumedAt: Date.now(), previousOutcome: this.taskOutcome?.outcome ?? null });
      this.taskOutcome = null;
      this.taskEndedAt = 0;
      this.followUpsUsed = 0;
      const deadline = s.timeLimitSec ? this.taskWallStart + s.timeLimitSec * 1000 : null;
      this.set({ taskPhase: 'active', appVisible: Boolean(this.opts.start.appUrl), taskDeadline: deadline });
    } else {
      this.queue.push('observation', { kind: 'wrap_up_cancelled' });
    }
    this.set({ canResume: false, pendingAction: null });
    this.confirmedSpeechAt = Math.max(this.confirmedSpeechAt, performance.now());
    this.resetTurn();
    this.applyTurnDetection();
    this.updateCard();
    this.refreshManualPrompt();
    if (rt) {
      rt.addSystemItem(
        `[EVENT] The participant pressed "Back to task": they said they were done by accident and are continuing the same task now.${recorded ? ' The earlier outcome was withdrawn.' : ''} Do NOT ask how it went and do NOT call set_task_outcome; let them work and think aloud as before.`,
      );
      this.directed(this.isEnglish() ? 'Say exactly this, kindly: "No problem. Take your time, and press I\'m done when you\'re finished." Nothing else.' : `Say briefly and kindly in ${languageName(this.mod.language)} that it is no problem, they can take their time and press "I'm done" when finished. Nothing else.`);
    }
  }

  // ── "I'm done" wrap-up window ─────────────────────────────────────────────
  /**
   * Open the wrap-up: ask how it went (unless they just delivered what a tell/explain task asked
   * for), then wait until the participant has finished answering before the outcome is judged.
   */
  private startWrapUp(source: 'button' | 'verbal' | 'delivered', delivered?: string) {
    const s = this.step;
    const rt = this.rt;
    if (s?.type !== 'task' || this.state.taskPhase === 'post' || this.wrap || !rt) return;
    if (this.state.taskPhase === 'briefing') this.activateTask('interaction');
    const now = performance.now();
    // The protocol can turn the wrap-up question off (moderation.taskWrapUp: false).
    const noAsk = this.mod.taskWrapUp === false && source !== 'delivered';
    const ask = source !== 'delivered' && !noAsk;
    this.doneRequested = true;
    this.wrap = {
      source,
      phase: ask ? 'asking' : 'listening',
      openedAt: now,
      listenFrom: now,
      questionHeard: false,
      askSent: !ask,
      heard: delivered ? [delivered] : [],
      lastHeardAt: delivered ? now : 0,
      typed: false,
      transcriptPending: false,
      judgeAt: 0,
      judgeRequests: 0,
      waiters: [],
      ack: 'Thanks.',
      reasked: false,
      askAudibleAt: Infinity,
      ...(noAsk ? { noAsk: true } : {}),
    };
    if (source !== 'delivered') this.set({ canResume: true });
    // The button shows "One moment…" until the moderator reacts (only for the button).
    if (source === 'button') {
      this.set({ pendingAction: 'done' });
      this.relaxGateUntil = now + 3000;
    }
    this.replyDue = null;
    this.queue.push('observation', { kind: 'wrap_up', source });
    rt.cancelClassifications();
    this.applyTurnDetection();
    if (ask) {
      rt.cancelResponse();
      rt.addSystemItem(
        `[EVENT] The participant ${source === 'button' ? 'pressed the "I\'m done" button' : 'said they are done'} with this task. The system now asks how it went and waits until they have finished answering. Do NOT call set_task_outcome and do not say "Thanks" until the system tells you to.`,
      );
      // A button press is a deliberate "I have finished": ask at once unless they are audibly still talking.
      if (!this.participantTalking(source === 'button')) this.askHowItWent();
    } else if (noAsk) {
      rt.cancelResponse();
      rt.addSystemItem(
        `[EVENT] The participant ${source === 'button' ? 'pressed the "I\'m done" button' : 'said they are done'} with this task. In this study nobody asks how it went: do not ask it. The system tells you when to call set_task_outcome.`,
      );
    }
    if (!this.wrapTimer) this.wrapTimer = setInterval(() => this.checkWrapUp(), 250);
  }

  private askHowItWent() {
    if (!this.wrap || this.wrap.askSent) return;
    this.wrap.askSent = true;
    this.wrap.openedAt = performance.now();
    const again = this.wrap.reasked;
    const en = (this.mod.language ?? 'en').toLowerCase().startsWith('en');
    this.directed(
      en
        ? again
          ? 'Ask exactly this, gently and neutrally: "Take your time. How do you feel that went?" Say nothing else.'
          : 'Ask exactly this, neutrally: "How do you feel that went?" Say nothing else.'
        : again
          ? `They have not answered yet. Ask once more, gently and briefly in ${languageName(this.mod.language)}, how they feel the task went (you may say they can take their time). Say nothing else.`
          : `Ask once, neutrally and briefly in ${languageName(this.mod.language)}, how they feel the task went. Say nothing else.`,
    );
  }

  private onWrapUtterance(text: string, typed: boolean, start = performance.now()) {
    const w = this.wrap;
    if (!w) return;
    // The end of what they were saying when they pressed "I'm done" (its transcript can arrive after
    // the question started) — not the answer to a question that had not been asked yet.
    if (w.phase === 'asking' && !w.askSent) return;
    if (!typed && w.source !== 'model' && start < w.askAudibleAt - 50 && start < w.listenFrom - 50) return;
    w.heard.push(text);
    w.lastHeardAt = performance.now();
    w.typed = typed;
    w.transcriptPending = false;
    // They spoke before the question finished (or instead of waiting for it): count it as the answer.
    if (w.phase === 'asking') {
      w.phase = 'listening';
      w.listenFrom = performance.now();
    }
  }

  /** Close the wrap-up window and release any held tool call. */
  private endWrap() {
    const w = this.wrap;
    this.wrap = null;
    if (this.wrapTimer) clearInterval(this.wrapTimer);
    this.wrapTimer = null;
    w?.waiters.splice(0).forEach((r) => r());
  }

  /** Has the participant finished answering? Then judge the outcome (or release the held call). */
  private checkWrapUp() {
    const w = this.wrap;
    const rt = this.rt;
    const s = this.step;
    if (!w || !rt || s?.type !== 'task' || this.state.taskPhase === 'post' || this.disposed) return this.endWrap();
    if (this.pausedAt) return;
    const now = performance.now();
    // No wrap-up question in this study: judge as soon as they have stopped talking (the end of the
    // sentence they said "I'm done" in), then straight on to the post-task questions.
    if (w.noAsk && w.phase === 'listening') {
      const button = w.source === 'button';
      if (this.participantTalking(button) || (!button && now - this.lastUserSpeech < 700)) return;
      this.queue.push('observation', { kind: 'wrap_up_answered', answered: false, skipped: true, waitedMs: Math.round(now - w.listenFrom) });
      if (w.waiters.length) {
        w.phase = 'judging';
        w.judgeAt = now;
        w.waiters.splice(0).forEach((r) => r());
        return;
      }
      return this.requestJudgement();
    }
    // Muted while we wait for their answer: hold (the screen says so) instead of counting the silence.
    if (this.state.muted && w.phase === 'listening' && !w.heard.length && this.state.mode === 'voice') {
      w.listenFrom = now;
      return;
    }
    if (w.phase === 'asking') {
      // Don't talk over them: the question waits until they have stopped speaking.
      if (!w.askSent) {
        const button = w.source === 'button';
        if (!this.participantTalking(button) && (button || now - this.lastUserSpeech > 700)) this.askHowItWent();
        return;
      }
      // The question never got spoken (e.g. a dropped response): listen anyway.
      if (now - w.openedAt > 15_000) {
        w.phase = 'listening';
        w.listenFrom = now;
      }
      return;
    }
    if (w.phase === 'judging') {
      if (now - w.judgeAt < 12_000) return;
      if (w.judgeRequests < 2) return this.requestJudgement();
      // The model never judged: record a neutral fallback and move on.
      this.queue.push('observation', { kind: 'wrap_up_no_judgement' });
      const ack = w.ack;
      this.endTask('partial', 'ai', `No AI judgement was received after the participant finished. Participant's words: "${w.heard.join(' ').slice(0, 300)}"`);
      this.announceTaskEnd('The task is over. Never tell the participant the outcome.', ack);
      return;
    }
    // listening
    const d = wrapUpDecision({
      source: w.source,
      heard: w.heard,
      typed: w.typed,
      now,
      listenFrom: w.listenFrom,
      lastHeardAt: w.lastHeardAt,
      lastUserSpeech: this.lastUserSpeech,
      userSpeaking: rt.userSpeaking,
      transcriptPending: w.transcriptPending,
      silenceMs: w.reasked ? ANSWER_SILENCE_AFTER_REPROMPT_MS : WRAP_SILENCE_MS,
    });
    if (!d.ready) return;
    // Silence is not an answer: ask once more (gently) before moving on without one.
    if (!w.heard.length && !w.reasked && (w.source === 'button' || w.source === 'verbal')) {
      w.reasked = true;
      w.phase = 'asking';
      w.askSent = false;
      w.questionHeard = false;
      w.askAudibleAt = Infinity;
      this.queue.push('observation', { kind: 'wrap_up_reask', silentMs: Math.round(now - w.listenFrom) });
      if (!this.participantTalking()) this.askHowItWent();
      return;
    }
    // They answered "How do you feel that went?" with a question ("What am I supposed to do?"): reply, then keep listening.
    const lastHeard = w.heard[w.heard.length - 1] ?? '';
    if (/[?？؟]["'”’)]*\s*$/.test(lastHeard.trim()) && !w.clarified && (w.source === 'button' || w.source === 'verbal')) {
      w.clarified = true;
      w.phase = 'asking';
      w.askSent = true;
      w.questionHeard = false;
      w.heard = [];
      w.openedAt = now;
      w.askAudibleAt = Infinity;
      this.queue.push('observation', { kind: 'wrap_up_question', text: lastHeard.slice(0, 200) });
      this.directed(
        this.isEnglish()
          ? `The participant asked "${lastHeard.replace(/"/g, "'")}" in reply to how the task went. Say exactly this, kindly: "I just mean: how did it go for you, in your own words?" Nothing else.`
          : `The participant asked "${lastHeard.replace(/"/g, "'")}" in reply. In ${languageName(this.mod.language)}, say plainly that you would just like to hear in their own words how they feel the task went, as one short question. Nothing else.`,
      );
      return;
    }
    const answered = d.answered;
    w.ack = d.ack;
    this.queue.push('observation', { kind: 'wrap_up_answered', answered, waitedMs: Math.round(now - w.listenFrom) });
    if (w.waiters.length) {
      // A set_task_outcome call is already waiting: release it.
      w.phase = 'judging';
      w.judgeAt = now;
      w.waiters.splice(0).forEach((r) => r());
      return;
    }
    this.requestJudgement();
  }

  /** Ask the model (tool forced, nothing spoken) for its judgement now that the participant has finished. */
  private requestJudgement() {
    const w = this.wrap;
    const rt = this.rt;
    if (!w || !rt) return;
    w.phase = 'judging';
    w.judgeAt = performance.now();
    w.judgeRequests++;
    const said = quoteSafe(w.heard.join(' ')).replace(/"/g, "'").trim();
    const what =
      w.source === 'delivered'
        ? `The participant has told you what the task asked for${said ? `: "${said}"` : ''}, and has finished talking.`
        : w.noAsk
          ? 'The participant said they are done with the task and has finished talking (nobody asked how it went; do not ask).'
          : said
            ? `The participant has finished answering how it went: "${said}".`
            : 'The participant did not answer how it went.';
    this.lastDirectedAt = performance.now();
    rt.requestResponse(
      `${buildModeratorInstructions(this.protocol, this.steps)}\n\n# NOW\n${what} Call set_task_outcome now with your honest judgement against the hidden success criteria (evidence: the observed app activity first, then what they said). Do not say anything.`,
      w.judgeRequests > 1 ? undefined : { type: 'function', name: 'set_task_outcome' },
      true, // text only: the judgement turn must never be audible
    );
  }

  /** "Skip task" button. */
  skipTask() {
    const s = this.step;
    if (s?.type !== 'task' || this.state.taskPhase === 'post' || this.state.paused) return;
    this.endTask('abandoned', 'participant', 'Participant pressed "Skip task".');
    if (this.state.mode !== 'manual') this.announceTaskEnd('The participant pressed "Skip task". Say neutrally that this is completely fine (e.g. "No problem, let\'s move on."). Never imply they failed.', "No problem, let's move on.", false);
  }

  /** Typed message (text fallback). */
  sendText(text: string) {
    const t = text.trim();
    if (!t || this.state.paused) return;
    this.heardSinceStep = true;
    const id = `txt${++this.captionSeq}`;
    this.caption('participant', id, t, true, false);
    this.transcriptLog.push({ role: 'participant', text: t });
    this.queue.push('transcript.participant', { text: t, itemId: id, source: 'text' });
    this.obs.onSaid(t);
    if (this.state.mode === 'manual') {
      const q = this.nextQuestion();
      if (q && q.kind === 'open' && this.step) this.storeAnswer(this.step.id, q, { text: t, source: 'text' });
      return;
    }
    if (!this.rt) return;
    this.rt.addUserText(t);
    this.lastParticipantInput = performance.now();
    this.noteUtterance(t, performance.now(), true);
    // Typed answer to "How do you feel that went?": the wrap-up decides when to move on.
    if (this.wrap) return this.onWrapUtterance(t, true);
    // Typed during a task: "I'm done" ends it exactly like the spoken one (speech goes through the
    // turn classifier; a typed message used to get only a reply, and the task never ended).
    if (this.step?.type === 'task' && this.state.taskPhase !== 'post') return void this.typedDuringTask(t);
    if (this.quiet || this.state.mode !== 'voice') return void this.rt.requestResponse();
    // Typed = deliberate and complete: respond right away (with everything said in this turn).
    this.onTurnUtterance(t, performance.now(), true);
    this.respondToTurn(this.openSpokenQuestion(), true);
  }

  /** A typed message while a task is running: "done" (any wording, any language) opens the wrap-up; anything else gets a reply. */
  private async typedDuringTask(text: string) {
    const rt = this.rt;
    const step = this.step;
    if (!rt || step?.type !== 'task') return;
    // Only a short statement is taken at face value ("Is that it?" or a longer message goes to the classifier).
    let done = this.isEnglish() && !text.includes('?') && text.trim().split(/\s+/).length <= 6 && TYPED_DONE.test(text);
    let verdict: string | null = null;
    if (!done) {
      verdict = await rt.classify(
        `You are a silent classifier for a usability-test moderator — you are NOT talking to anyone. The participant is working on this task (they were told: "${quoteSafe(step.instruction).replace(/"/g, "'")}") and typed this message to the moderator (it may be in any language): "${quoteSafe(text).replace(/"/g, "'")}".
Reply with exactly one word: DONE if they say they have finished the task or found what they were looking for ("I'm done", "that's it", "fertig"); OTHER for anything else (a question, a request, wanting to skip, a comment).`,
        3000,
      );
      done = /^\W*DONE\b/i.test(verdict ?? '');
    }
    this.turnChecks.push({ text, addressed: true, label: done ? 'DONE' : 'ADDRESSED', via: verdict == null ? 'typed' : 'typed+model', verdict, at: this.queue.now() });
    if (this.turnChecks.length > 50) this.turnChecks.shift();
    // Stale (step changed, task ended, connection replaced)?
    if (this.rt !== rt || this.step !== step || this.state.taskPhase === 'post' || this.state.ended) return;
    // A wrap-up opened meanwhile (the Done button): the message belongs to it.
    if (this.wrap) return this.onWrapUtterance(text, true);
    if (done) return this.startWrapUp('verbal');
    rt.requestResponse();
  }

  toggleMute() {
    if (this.state.paused) return;
    const muted = !this.state.muted;
    this.opts.mic?.getAudioTracks().forEach((tr) => (tr.enabled = !muted));
    this.set({ muted });
    this.queue.push('observation', { kind: muted ? 'mic_muted' : 'mic_unmuted' });
    if (!muted) {
      // Unmuted: a held question gets its full time from here (the silence before was the muted microphone).
      const now = performance.now();
      this.confirmedSpeechAt = Math.max(this.confirmedSpeechAt, now);
      if (this.wrap?.phase === 'listening') this.wrap.listenFrom = now;
    }
    this.updateOrb();
    this.focusAppSoon();
  }

  /** Manual (no-AI) mode: Continue button. */
  manualContinue() {
    if (this.state.mode !== 'manual') return;
    const idx = this.state.index;
    if (idx >= this.steps.length) return void this.finish();
    const s = this.step;
    if (s?.type === 'task' && this.state.taskPhase !== 'post') return;
    if (s) {
      const block = this.completionBlocker(s);
      if (block && !(s.type === 'instruction' && block.error.includes('replied'))) {
        this.set({ manualError: s.type === 'instruction' ? 'Please take a moment to look around first.' : 'Please answer the question first.' });
        return;
      }
    }
    this.enterStep(idx + 1, 'announce');
  }

  /** "I'm not sure" on a question card: a valid answer for every kind of question (stored as declined). */
  declineFromScreen(stepId: string, q: Question) {
    const s = this.step;
    if (!s || s.id !== stepId || this.state.answers[akey(stepId, q.id)]) return;
    const wasCurrent = this.nextQuestion()?.id === q.id;
    this.storeAnswer(stepId, q, { text: "I'm not sure", declined: true, source: 'screen' });
    if (this.state.mode === 'manual') return this.refreshManualPrompt();
    if (!this.rt || !wasCurrent) return;
    this.continueAfterAnswer(
      'Okay.',
      `[EVENT] The participant pressed "I'm not sure" on screen for question_id "${q.id}" ("${quoteSafe(q.prompt)}"). It is recorded as their answer (declined) — do not call record_answer for it and do not ask it again.`,
    );
  }

  /** Manual mode: skip current (optional) question. */
  manualSkipQuestion() {
    const q = this.nextQuestion();
    if (!q || !this.step) return;
    this.skipped.add(q.id);
    this.updateCard();
    this.refreshManualPrompt();
  }

  // ── human-moderated sessions ───────────────────────────────────────────────
  //
  // No AI: a person runs the session. The page records as usual, shows the task, has the speech
  // transcribed (a listen-only connection to the self-hosted speech server: it never asks for a
  // response, so no language model runs) and every 1.5 s reports its state to the server and picks up
  // the commands of the moderator console (shared types, "Human-moderated sessions").

  private startModerated() {
    try {
      this.syncAck = Number(sessionStorage.getItem(`ta:modack:${this.opts.auth.sessionId}`)) || 0;
    } catch {
      /* private mode */
    }
    this.timers.push(setInterval(() => void this.syncModerator(), 1500));
    void this.syncModerator();
    if (this.opts.mic && this.opts.consent.audio) void this.connectTranscriber();
  }

  private moderatedState(): ModeratedLiveState {
    const st = this.state;
    const answers: ModeratedLiveState['answers'] = {};
    for (const [k, a] of Object.entries(st.answers)) answers[k] = { ...(a.text != null ? { text: a.text } : {}), ...(a.value != null ? { value: a.value } : {}), ...(a.choices ? { choices: a.choices } : {}), ...(a.declined ? { declined: true } : {}) };
    return {
      index: st.index,
      total: st.total,
      stepId: st.step?.id ?? null,
      taskPhase: st.taskPhase,
      taskStartedAt: st.taskPhase === 'active' ? st.taskStartedAt : null,
      taskOutcome: st.taskPhase === 'post' ? (this.taskOutcome?.outcome ?? null) : null,
      assists: { general: this.assistGeneral, direct: this.assistDirect ? 1 : 0 },
      paused: st.paused,
      ended: st.ended,
      appVisible: st.appVisible,
      appStatus: st.appStatus,
      appPath: this.appPath,
      recording: st.recording,
      mic: Boolean(this.opts.mic?.getAudioTracks().some((t) => t.readyState === 'live')),
      transcription: st.transcription,
      eyeTracking: Boolean(this.opts.eye?.running),
      answers,
      ruleHit: st.ruleHit,
    };
  }

  private async syncModerator(final = false) {
    if (this.syncBusy || (this.disposed && !final)) return;
    this.syncBusy = true;
    try {
      const { commands } = await pApi.sync(this.opts.auth, this.moderatedState(), this.syncAck);
      for (const c of commands) {
        if (c.id <= this.syncAck) continue;
        this.syncAck = c.id;
        try {
          sessionStorage.setItem(`ta:modack:${this.opts.auth.sessionId}`, String(c.id));
        } catch {
          /* private mode */
        }
        if (this.disposed || this.finishing || this.state.ended) continue;
        try {
          this.applyCommand(c.command);
        } catch (e) {
          console.warn('[runner] moderator command failed', c.command, e);
        }
      }
    } catch {
      /* offline: the next round tries again; commands stay queued on the server */
    } finally {
      this.syncBusy = false;
    }
  }

  /** Go to a step on the moderator's say-so (the console's Next / Back, or the on-screen Next). */
  private moderatedGoto(index: number, via: 'console' | 'screen') {
    const to = Math.max(-1, Math.min(this.steps.length, index));
    if (to === this.state.index) return;
    if (this.state.paused) this.resumeSession();
    this.queue.push('observation', { kind: 'moderator_goto', from: this.state.index, to, via });
    this.enterStep(to, 'announce');
  }

  /** On-screen "Next" of a moderated session (for a moderator sitting next to the participant). */
  moderatedNext() {
    if (!this.state.moderated || this.finishing || this.state.ended) return;
    if (this.state.index >= this.steps.length) return void this.finish();
    this.moderatedGoto(this.state.index + 1, 'screen');
  }

  private applyCommand(c: ModeratorCommand) {
    const s = this.step;
    switch (c.type) {
      case 'next':
        if (this.state.index >= this.steps.length) return void this.finish();
        return this.moderatedGoto(this.state.index + 1, 'console');
      case 'prev':
        return this.moderatedGoto(this.state.index - 1, 'console');
      case 'goto':
        return this.moderatedGoto(c.index, 'console');
      case 'task_start':
        return this.activateTask('manual');
      case 'task_end': {
        if (s?.type !== 'task') return;
        if (this.state.taskPhase !== 'post') return this.endTask(c.outcome, 'participant', 'Recorded by the moderator.', 'moderator');
        // Already ended: the moderator corrects the outcome (same times).
        this.taskOutcome = { outcome: c.outcome, source: 'participant' };
        this.queue.push('task.end', { outcome: c.outcome, source: 'participant', startedAt: this.taskWallStart, endedAt: this.taskEndedAt, durationMs: Math.max(0, this.taskEndedAt - this.taskWallStart), evidence: 'Recorded by the moderator (corrected).', by: 'moderator' });
        return this.set({});
      }
      case 'task_reopen': {
        if (s?.type !== 'task' || this.state.taskPhase !== 'post') return;
        this.queue.push('task.resume', { startedAt: this.taskWallStart, resumedAt: Date.now(), previousOutcome: this.taskOutcome?.outcome ?? null, by: 'moderator' });
        this.taskOutcome = null;
        this.taskEndedAt = 0;
        this.set({ taskPhase: 'active', appVisible: Boolean(this.opts.start.appUrl), canResume: false });
        return this.refreshManualPrompt();
      }
      case 'assist': {
        if (s?.type !== 'task' || this.state.taskPhase === 'post') return;
        if (this.state.taskPhase === 'briefing') this.activateTask('manual');
        if (c.level === 'direct') this.assistDirect = true;
        else this.assistGeneral++;
        this.stepPrompted = true;
        this.lastAssistTaskMs = this.taskElapsedMs();
        this.queue.push('task.assist', { stepId: s.id, level: c.level, text: c.text ?? '', atMs: this.lastAssistTaskMs, via: 'moderator' });
        return;
      }
      case 'answer': {
        const step = this.steps.find((x) => x.id === c.stepId);
        if (!step) return;
        const q = stepQuestions(step, this.mod.language).find((x) => x.id === c.questionId) ?? ({ id: c.questionId, prompt: '', kind: 'open', required: false } as Question);
        const a: AnswerValue = { ...(c.text != null ? { text: c.text } : {}), ...(c.value != null ? { value: c.value } : {}), ...(c.choices ? { choices: c.choices } : {}), source: 'screen' };
        if (a.text == null && a.value == null && !a.choices) return;
        // (storeAnswer logs under the current step; the answer names its own.)
        return this.storeAnswer(c.stepId, q, a, { by: 'moderator' });
      }
      case 'note':
        return void this.queue.push('observation', { kind: 'moderator_note', note: c.text.slice(0, 4000) });
      case 'pause':
        return void this.pause('button', 'Paused by the moderator');
      case 'resume':
        return this.resumeSession();
      case 'reload_app':
        return this.reloadApp();
      case 'finish':
        return void this.finishEarly('button');
    }
  }

  private async connectTranscriber() {
    if (this.disposed || this.finishing || this.stt) return;
    this.set({ transcription: 'connecting' });
    const starts = new Map<string, number>();
    const stt = new RealtimeClient({
      getToken: () => pApi.realtimeToken(this.opts.auth),
      mic: this.opts.mic,
      audioEl: this.opts.audioEl,
      canSpeak: () => false,
      handlers: {
        onStatus: (st) => {
          if (this.stt !== stt) return;
          if (st === 'connected') this.set({ transcription: 'on' });
          else if (st === 'reconnecting' || st === 'connecting') this.set({ transcription: 'connecting' });
          else if (st === 'failed') this.onTranscriberFailed('connection lost');
        },
        onReady: () => {
          this.sttRetries = 0;
          const tr = stt.transcription;
          // Listen only: the turn detection never creates a response, and this page never asks for one.
          stt.updateSession({ audio: { input: { ...(tr ? { transcription: tr } : {}), noise_reduction: { type: 'near_field' }, turn_detection: { type: 'semantic_vad', eagerness: 'low', create_response: false, interrupt_response: false } } } });
          stt.updateSession({ include: ['item.input_audio_transcription.logprobs'] });
          this.queue.push('observation', { kind: 'transcription_started', transport: stt.transport });
        },
        onUserSpeechStart: (itemId) => {
          if (this.state.paused) return;
          if (itemId) {
            starts.set(itemId, this.queue.now());
            if (starts.size > 200) starts.delete(starts.keys().next().value!);
          }
          this.queue.push('speech.start', { who: 'participant' });
        },
        onUserSpeechStop: () => {
          if (!this.state.paused) this.queue.push('speech.stop', { who: 'participant' });
        },
        onUserTranscript: (itemId, text, logprobs) => {
          const startT = starts.get(itemId);
          starts.delete(itemId);
          // The server keeps nothing of the conversation (there is none).
          stt.deleteItem(itemId);
          const t = text.trim();
          if (!t || this.state.paused) return;
          const avgLogprob = meanLogprob(logprobs);
          const noise = isNoiseTranscript({ text, language: this.mod.language, avgLogprob, durationMs: null, prompt: stt.transcription?.prompt });
          // Whoever is in the room is heard (the participant and the moderator): the transcript does not tell them apart.
          this.queue.push('transcript.participant', { text, itemId, ...(startT != null ? { startT } : {}), endT: this.queue.now(), source: 'voice', room: true, ...(noise ? { noise: true } : {}), ...(avgLogprob != null ? { avgLogprob: Math.round(avgLogprob * 100) / 100 } : {}) });
          if (noise) return;
          this.transcriptLog.push({ role: 'participant', text });
          this.obs.onSaid(text);
        },
        onError: (message, code) => this.queue.push('session.error', { message, code, source: 'transcription' }),
      },
    });
    this.stt = stt;
    try {
      await stt.connectWithRetry();
    } catch (e) {
      if (this.stt === stt) this.onTranscriberFailed((e as Error).message);
    }
  }

  /** No transcription right now: the recording goes on regardless. It is tried again a few times. */
  private onTranscriberFailed(detail: string) {
    this.stt?.close();
    this.stt = null;
    if (this.disposed || this.finishing || this.state.ended) return;
    this.set({ transcription: 'off' });
    this.queue.push('session.error', { message: `Transcription unavailable: ${detail}`, source: 'transcription' });
    if (this.sttRetries >= 6 || this.sttRetryTimer) return;
    this.sttRetries++;
    this.sttRetryTimer = setTimeout(() => {
      this.sttRetryTimer = null;
      void this.connectTranscriber();
    }, 20_000 * this.sttRetries);
  }

  private stopTranscriber() {
    if (this.sttRetryTimer) clearTimeout(this.sttRetryTimer);
    this.sttRetryTimer = null;
    const stt = this.stt;
    this.stt = null;
    stt?.close();
  }

  // ── app / probe ────────────────────────────────────────────────────────────
  attachIframe(el: HTMLIFrameElement | null) {
    if (el === this.iframe) return;
    this.iframe = el;
    this.bridge.attach(el);
    if (el && this.opts.start.appInstrumented) this.armHelloTimer();
  }

  private armHelloTimer() {
    if (this.helloTimer) clearTimeout(this.helloTimer);
    this.helloTimer = setTimeout(() => {
      if (!this.bridge.connected && this.state.appStatus === 'loading') {
        this.set({ appStatus: 'limited' });
        this.queue.push('observation', { kind: 'probe_missing', note: 'No probe hello within 12s; behaviour features limited.' });
      }
    }, 12_000);
  }

  appUrlFor(path?: string) {
    const base = this.opts.start.appUrl;
    if (!base) return null;
    if (!path) return base;
    try {
      return new URL(this.withVariantParams(path), base).toString();
    } catch {
      return base;
    }
  }

  /** Keep the variant's launch params (e.g. ?flags=…) on every in-app navigation we initiate. */
  private withVariantParams(path: string) {
    const base = this.opts.start.appUrl;
    if (!base) return path;
    try {
      const params = new URL(base).searchParams;
      if (![...params.keys()].length) return path;
      const u = new URL(path, 'http://x');
      for (const [k, v] of params) if (!u.searchParams.has(k)) u.searchParams.set(k, v);
      return u.pathname + u.search + u.hash;
    } catch {
      return path;
    }
  }

  private navigateApp(path?: string) {
    const target = path || '/';
    this.ignoreNavUntil = Date.now() + 2000;
    this.ignoreNavPath = target.split(/[?#]/)[0];
    if (this.bridge.connected) this.bridge.navigate(this.withVariantParams(target));
    else if (this.iframe && path) {
      this.iframe.src = this.appUrlFor(path) ?? this.iframe.src;
      if (this.opts.start.appInstrumented) this.armHelloTimer();
    }
  }

  reloadApp() {
    const s = this.step;
    const url = this.appUrlFor(this.bridge.lastPath || (s?.type === 'task' ? s.startPath : undefined));
    this.crashReported = false;
    this.recentErrors = [];
    this.bridge.connected = false;
    this.queue.push('observation', { kind: 'app_reload' });
    if (!url) return;
    // A frozen app keeps its renderer process busy forever, and a same-site document loaded into
    // the same frame would land in that hung process. Unmount the iframe, give the browser a
    // moment to drop the process, then mount a fresh one.
    const key = this.state.appFrame.key + 1;
    this.set({ appStatus: this.opts.start.appInstrumented ? 'loading' : 'limited', appFrame: { key, src: null } });
    setTimeout(() => {
      if (this.disposed || this.state.appFrame.key !== key) return;
      this.set({ appFrame: { key, src: url } });
      if (this.opts.start.appInstrumented) this.armHelloTimer();
    }, 700);
  }

  private onProbeHello(path: string) {
    if (this.helloTimer) clearTimeout(this.helloTimer);
    if (this.crashAt) {
      // Recovered from a crash: the downtime does not count against the task time limit.
      const down = Date.now() - this.crashAt;
      this.crashAt = 0;
      this.crashNoticePending = false;
      if (this.state.taskDeadline && this.state.taskPhase === 'active') this.set({ taskDeadline: this.state.taskDeadline + down });
      this.rt?.addSystemItem('[APP] The website was reloaded and is working again. Do not comment on it; let the participant continue.');
    }
    if (this.state.appStatus !== 'ready') this.set({ appStatus: 'ready' });
    if (this.crashReported) this.crashReported = false;
    this.focusAppSoon();
    this.queue.push('app.ready', { path });
    this.onProbePath(path, true);
  }

  private onProbePath(path: string, isNav: boolean) {
    if (path) this.appPath = path;
    if (!path || !isNav) return;
    this.evaluateUrlRules(path);
  }

  private onProbeEvents(evs: ProbeEvent[]) {
    for (const e of evs) {
      if (!e || typeof e.kind !== 'string') continue;
      const data = (e.data ?? {}) as Record<string, unknown>;
      if (e.kind === 'mouse' || e.kind === 'gaze') {
        if (e.kind === 'mouse') this.lastAppActivity = performance.now(); // the pointer moved over the app
        if (e.kind === 'mouse') this.queue.push('mouse', this.normalizePoints(data as unknown as PointBatchData) as unknown as Record<string, unknown>, { at: e.at });
        continue;
      }
      if (e.kind !== 'app.crash') this.queue.push(e.kind, data, { at: e.at }); // reportCrash logs crashes (once)
      this.onBehaviour(e.kind, data);
      this.observeAppEvent(e.kind, data, e.at);
    }
  }

  // ── hidden observation checklist ───────────────────────────────────────────
  private obsContext(): ObservationContext {
    const s = this.step;
    return {
      stepId: this.state.ended ? null : (s?.id ?? null),
      appVisible: this.state.appVisible,
      taskEnded: s?.type === 'task' && this.state.taskPhase === 'post',
      prompted: this.stepPrompted,
      ...(s?.type === 'task' && this.state.taskPhase ? { phase: this.state.taskPhase } : {}),
      t: this.queue.now(),
    };
  }

  /** Checks the checklist against a probe event. Silent: nothing is fed to the moderator and no session state changes. */
  private observeAppEvent(kind: string, data: Record<string, unknown>, at?: number) {
    if (!this.obs.active) return;
    // The runner's own navigation to a step's start page is not something the participant did.
    if (kind === 'app.navigate' && Date.now() < this.ignoreNavUntil && String(data.path ?? '').split(/[?#]/)[0] === this.ignoreNavPath) return;
    this.obs.onAppEvent(kind, data, typeof at === 'number' ? this.queue.fromWall(at) : undefined);
  }

  private async pollObservationDom() {
    if (this.obsPollBusy || this.disposed || !this.bridge.connected || !this.state.appVisible) return;
    const pending = this.obs.pendingDomRules();
    if (!pending.length) return;
    this.obsPollBusy = true;
    try {
      for (const p of pending.slice(0, 12)) {
        const m = await this.bridge.query(p.rule.type === 'element_visible' ? { selector: p.rule.selector } : { text: p.rule.text }, 800);
        if (this.disposed) return;
        if (m) this.obs.domMatched(p.item, p.rule, p.stepId);
      }
    } finally {
      this.obsPollBusy = false;
    }
  }

  private normalizePoints(d: PointBatchData): PointBatchData {
    const pts = (d.points ?? []).map(([t, x, y]) => [t > 1e11 ? this.queue.fromWall(t) : t, x, y] as [number, number, number]);
    return { ...d, points: pts };
  }

  private onBehaviour(kind: string, data: Record<string, unknown>) {
    const now = Date.now();
    const appActive = this.state.appVisible;
    if (['app.click', 'app.input', 'app.change', 'app.scroll', 'app.navigate', 'app.dead_click', 'app.rage_click'].includes(kind)) this.lastAppAction = performance.now();
    if (['app.click', 'app.input', 'app.change', 'app.navigate', 'app.dead_click', 'app.rage_click'].includes(kind)) this.lastInteraction = performance.now();
    // Anything the participant does in the app (scrolling and reading, hovering, typing) means they are not stuck.
    if (['app.click', 'app.input', 'app.change', 'app.scroll', 'app.navigate', 'app.dead_click', 'app.rage_click', 'app.hover'].includes(kind)) this.lastAppActivity = performance.now();
    const s = this.step;
    const inTask = s?.type === 'task' && this.state.taskPhase !== 'post';
    if (inTask && this.state.taskPhase === 'briefing' && (kind === 'app.click' || kind === 'app.input')) this.activateTask('interaction');

    switch (kind) {
      case 'app.navigate': {
        const path = String(data.path ?? '');
        if (appActive) this.feed(`navigated to ${path}${data.title ? ` ("${String(data.title).slice(0, 60)}")` : ''}`);
        this.recentNavs.push({ path, at: now });
        this.recentNavs = this.recentNavs.filter((n) => now - n.at < 30_000).slice(-8);
        this.evaluateUrlRules(path);
        // Back-and-forth: A → B → A → B within 30s, or 2+ "pop" navigations within 20s.
        const p = this.recentNavs.map((n) => n.path);
        const n = p.length;
        if (inTask && n >= 4 && p[n - 1] === p[n - 3] && p[n - 2] === p[n - 4] && p[n - 1] !== p[n - 2]) this.queueProbe('backtrack', `went back and forth between the pages ${p[n - 2]} and ${p[n - 1]}`);
        if (inTask && data.kind === 'pop') {
          this.recentPops = [...this.recentPops.filter((t) => now - t < 20_000), now];
          if (this.recentPops.length >= 2) this.queueProbe('back', 'went back to previous pages several times');
        }
        break;
      }
      case 'app.click': {
        const el = data.el as ElementDescriptor | undefined;
        this.lastClickDesc = describeElement(el);
        if (appActive) this.feed(`clicked ${describeElement(el)} on ${String(data.path ?? this.bridge.lastPath)}`);
        if (el && inTask) this.evaluateClickRules(el);
        break;
      }
      case 'app.dead_click': {
        const el = data.el as ElementDescriptor | undefined;
        if (appActive) this.feed(`clicked non-interactive ${describeElement(el)} (nothing happened)`);
        this.recentDead = [...this.recentDead.filter((t) => now - t < 10_000), now];
        if (inTask && this.recentDead.length >= 3) {
          this.recentDead = [];
          this.queueProbe('dead', `clicked ${describeElement(el)} several times and nothing happened on screen`);
        }
        break;
      }
      case 'app.rage_click': {
        const el = data.el as ElementDescriptor | undefined;
        if (appActive) this.feed(`rage-clicked ${describeElement(el)}`);
        if (inTask) this.queueProbe('rage', `clicked ${describeElement(el)} many times in quick succession`);
        break;
      }
      case 'app.error':
      case 'app.console_error':
      case 'app.network_error': {
        if (appActive) this.feed(`${kind.replace('app.', '').replace('_', ' ')}: ${String(data.message ?? '').slice(0, 100)}`);
        if (kind === 'app.error') {
          this.recentErrors = [...this.recentErrors.filter((t) => now - t < 5000), now];
          if (this.recentErrors.length >= 5) this.reportCrash('error storm');
          else if (inTask)
            this.queueProbe(
              'error',
              `clicked ${this.lastClickDesc || 'something'} and the app had a technical error at that moment (the participant may not have noticed it — ask what they expected to happen there, never mention the error)`,
            );
        }
        break;
      }
      case 'app.crash':
        this.reportCrash(String(data.reason ?? 'crash'));
        break;
      case 'app.custom': {
        const name = String(data.name ?? '');
        if (appActive) this.feed(`app event "${name}"`);
        if (inTask && s?.type === 'task') {
          const r = (s.successRules ?? []).find((x) => x.type === 'custom_event' && x.name === name);
          if (r) this.ruleSuccess(`custom event "${name}"`);
        }
        break;
      }
      case 'app.input':
      case 'app.change':
        if (appActive) this.feed(`typed in ${describeElement(data.el as ElementDescriptor | undefined)}`);
        break;
    }
  }

  // ── success rules ──────────────────────────────────────────────────────────
  private taskRules(): SuccessRule[] {
    const s = this.step;
    if (s?.type !== 'task' || this.state.taskPhase === 'post') return [];
    return s.successRules ?? [];
  }

  private evaluateUrlRules(path: string) {
    const rules = this.taskRules();
    if (!rules.length || (Date.now() < this.ignoreNavUntil && path.split(/[?#]/)[0] === this.ignoreNavPath)) return;
    const hit = rules.find((r) => r.type === 'url_matches' && urlMatches(r.pattern, path));
    if (hit) this.ruleSuccess(`URL ${path} matches /${(hit as { pattern: string }).pattern}/`);
  }

  private evaluateClickRules(el: ElementDescriptor) {
    const hit = this.taskRules().find((r) => r.type === 'click_matches' && clickRuleMatches(r, el));
    if (hit) this.ruleSuccess(`clicked ${describeElement(el)}`);
  }

  private async pollDomRules() {
    const s = this.step;
    if (this.domPollBusy || this.pausedAt || s?.type !== 'task' || this.state.taskPhase !== 'active' || !this.bridge.connected) return;
    const rules = this.taskRules().filter((r) => r.type === 'element_visible' || r.type === 'text_visible');
    if (!rules.length) return;
    this.domPollBusy = true;
    try {
      for (const r of rules) {
        const m = await this.bridge.query(r.type === 'element_visible' ? { selector: r.selector } : { text: (r as { text: string }).text });
        if (m && this.step === s && this.state.taskPhase === 'active') {
          this.ruleSuccess(r.type === 'element_visible' ? `element ${r.selector} visible` : `text "${(r as { text: string }).text}" visible`);
          break;
        }
      }
    } finally {
      this.domPollBusy = false;
    }
  }

  /** Final synchronous-ish rule check (used before accepting an AI/participant outcome). */
  private async checkRulesNow(s: TaskStep): Promise<string | null> {
    const rules = s.successRules ?? [];
    for (const r of rules) {
      if (r.type === 'url_matches' && this.bridge.lastPath && urlMatches(r.pattern, this.bridge.lastPath)) return `URL ${this.bridge.lastPath}`;
      if ((r.type === 'element_visible' || r.type === 'text_visible') && this.bridge.connected) {
        const m = await this.bridge.query(r.type === 'element_visible' ? { selector: r.selector } : { text: r.text }, 800);
        if (m) return r.type === 'element_visible' ? `element ${r.selector}` : `text "${r.text}"`;
      }
    }
    return null;
  }

  private ruleSuccess(evidence: string) {
    if (this.state.taskPhase === 'post' || this.state.paused) return;
    if (this.state.moderated) {
      // The moderator decides when the task is over and how it went; they are only told.
      if (!this.state.ruleHit) {
        this.queue.push('observation', { kind: 'rule_matched', note: evidence });
        this.set({ ruleHit: evidence });
      }
      return;
    }
    this.endTask('success', 'rule', evidence);
    this.announceTaskEnd(
      'The participant reached the end state of this task (detected automatically). Say only a brief neutral acknowledgement such as "Thanks, let\'s stop this task there." — no praise, and never say or imply that they succeeded or did it correctly. Then continue with this brief.',
      "Thanks, let's stop this task there.",
    );
  }

  // ── triggers: silence nudges, behaviour probes, crash, timeouts ────────────
  private tick() {
    if (this.disposed || this.state.ended) return;
    if (++this.ticks % 20 === 0) this.opts.onProgress?.(this.state.index);
    // Offline: the session is paused — no time limit, no nudges, no assistance until it is back.
    if (this.pausedAt) return;
    const s = this.step;
    const now = Date.now();
    // Gaze is only recorded over the app: don't run face tracking while it is hidden.
    this.opts.eye?.setSuspended(!this.state.appVisible);
    // Time limit
    // (Let the participant finish their sentence first — up to 8 s past the limit.)
    // (An open "I'm done" answer window is finished first — it has its own cap.)
    if (!this.state.moderated && s?.type === 'task' && this.state.taskPhase === 'active' && !this.wrap && this.state.taskDeadline && now >= this.state.taskDeadline && this.state.appStatus !== 'crashed' && (!this.rt?.userSpeaking || now - this.state.taskDeadline > 8000)) {
      this.endTask('timeout', 'rule', `Time limit of ${s.timeLimitSec}s reached.`);
      this.announceTaskEnd('The time limit for this task was reached. Say neutrally that we will stop this task there and move on (e.g. "Let\'s stop this one here."). No judgement, never imply failure.', "Let's stop this one here.");
      return;
    }
    // Crash detection: heartbeat gap while visible.
    if (this.state.appVisible && this.bridge.connected && this.state.appStatus === 'ready' && document.visibilityState === 'visible' && now - this.bridge.lastHeartbeat > 4000) {
      this.reportCrash('heartbeat lost');
    }
    this.maybeAnnounceCrash();
    this.maybeSoftLimit();
    this.maybeAssist();
    this.maybeNudge();
  }

  /** Task time so far (ms), while a task is active. */
  private taskElapsedMs() {
    return Date.now() - this.taskWallStart;
  }

  private dueAssistance(helpRequested: boolean): AssistAction | null {
    const s = this.step;
    if (s?.type !== 'task' || this.state.taskPhase !== 'active') return null;
    const now = performance.now();
    const sinceSpeech = now - this.lastUserSpeech;
    const sinceActivity = now - Math.max(this.lastAppActivity, this.lastInteraction, this.taskActivatedPerf);
    const elapsedMs = this.taskElapsedMs();
    if (!helpRequested) {
      // A stuck prompt needs real inactivity: nobody talking, no speech for a while, nothing done in the
      // app, not early in the task and not right after the previous prompt (shared/pacing.ts).
      const v = stuckPromptAllowed(
        {
          taskElapsedMs: elapsedMs,
          sinceSpeechMs: sinceSpeech,
          sinceAppActivityMs: sinceActivity,
          speaking: this.someoneTalking(),
          paused: Boolean(this.pausedAt) || this.state.paused,
          muted: this.state.muted,
          offline: this.state.link === 'offline',
          sinceLastPromptMs: this.lastAssistTaskMs == null ? null : elapsedMs - this.lastAssistTaskMs,
          questionPending: Boolean(this.pendingQuestion) || Boolean(this.replyDue),
        },
        this.pacing,
      );
      if (!v.ok) return null;
    }
    return nextAssistance(s.assistance, {
      elapsedMs,
      // Stuck = neither talking nor doing anything in the app (someone narrating or scrolling is working).
      idleMs: helpRequested ? now - Math.max(this.lastInteraction, this.taskActivatedPerf) : Math.min(sinceSpeech, sinceActivity),
      generalGiven: this.assistGeneral,
      directGiven: this.assistDirect,
      lastAssistMs: this.lastAssistTaskMs,
      helpRequested,
    });
  }

  private recordAssist(a: AssistAction, via: 'stuck' | 'help_request') {
    if (a.level === 'direct') this.assistDirect = true;
    else this.assistGeneral++;
    this.stepPrompted = true;
    this.lastAssistTaskMs = this.taskElapsedMs();
    this.lastTrigger = performance.now();
    this.queue.push('task.assist', { stepId: this.step?.id ?? null, level: a.level, text: a.text, atMs: this.lastAssistTaskMs, via });
  }

  /**
   * Assistance ladder: a stuck participant (no click/navigation for a while, not talking, task not
   * done) gets the researcher's general prompts verbatim, one per gap, then — only after those —
   * the direct cue. Each is recorded as task.assist and lowers the completion score.
   */
  private maybeAssist() {
    const s = this.step;
    const rt = this.rt;
    if (!rt || this.state.mode === 'manual' || s?.type !== 'task' || !s.assistance || this.state.taskPhase !== 'active' || this.doneRequested || this.wrap) return;
    if (this.state.muted || this.someoneTalking() || this.state.appStatus === 'crashed' || performance.now() - this.lastUserSpeech < 1500) return;
    if (!this.dueAssistance(false)) return;
    this.nudgeWhenSilent(() => {
      const a = this.dueAssistance(false);
      if (!a || this.wrap) return;
      this.recordAssist(a, 'stuck');
      rt.addSystemItem(
        a.level === 'general'
          ? `[ASSIST] The participant seems stuck on this task. Say exactly this, in ${languageName(this.mod.language)}, and nothing before or after it: "${a.text}" Then stay quiet and let them work.`
          : `[ASSIST] The participant is still stuck after the general prompts. Give this direct cue in ONE short sentence in ${languageName(this.mod.language)}, as close to verbatim as possible and adding nothing: "${a.text}" Then stay quiet and let them work.`,
      );
      rt.requestResponse(undefined, undefined, undefined, true);
    });
  }

  /** Soft time limit: ask once whether to keep trying or move on; keeping going runs on to the hard limit. */
  private maybeSoftLimit() {
    const s = this.step;
    const rt = this.rt;
    if (!rt || this.state.mode === 'manual' || s?.type !== 'task' || !s.softLimitSec || this.state.taskPhase !== 'active' || this.doneRequested || this.wrap || this.checkInDone) return;
    if (s.timeLimitSec && s.softLimitSec >= s.timeLimitSec) return;
    if (this.taskElapsedMs() < s.softLimitSec * 1000 || this.someoneTalking() || this.state.appStatus === 'crashed') return;
    this.nudgeWhenSilent(() => {
      if (this.checkInDone || this.wrap) return;
      this.checkInDone = true; // the one "keep going or move on?" check-in of this task
      this.lastTrigger = performance.now();
      this.queue.push('moderator.nudge', { kind: 'soft_limit', elapsedSec: Math.round(this.taskElapsedMs() / 1000) });
      rt.addSystemItem(
        `[TRIGGER] This task has been running for ${Math.round(s.softLimitSec! / 60 * 10) / 10} minutes. Ask ONCE, neutrally and briefly, in ${languageName(this.mod.language)}, whether they would like to keep trying or move on (e.g. "Would you like to keep trying, or move on to the next part?"). No hints, no judgement, never imply they are slow. If they want to move on, call participant_requests_skip. If they want to keep going, say only "Okay." and stay quiet.`,
      );
      rt.requestResponse(undefined, undefined, undefined, true);
    });
  }

  private someoneTalking() {
    const rt = this.rt;
    if (!rt) return true;
    // The local mic meter hears the participant before the server VAD reports it.
    const localVoice = this.meterAlive && performance.now() - this.localVoiceAt < 600;
    return rt.userSpeaking || rt.assistantAudioPlaying || rt.responding || localVoice;
  }

  /** Fire a nudge / check-in only after another half second of silence (never into someone starting to speak). */
  private nudgeWhenSilent(send: () => void) {
    if (this.nudgePending) return;
    this.nudgePending = true;
    setTimeout(() => {
      this.nudgePending = false;
      const s = this.step;
      if (this.disposed || !this.rt || s?.type !== 'task' || this.state.taskPhase !== 'active' || this.doneRequested || this.someoneTalking() || performance.now() - this.lastUserSpeech < 1000) return;
      send();
    }, 500);
  }

  /**
   * Silence nudges during a task: at most MAX_NUDGES per task, each after a longer silence
   * (silencePromptSeconds × 1, 1.5, 2). Someone who is clicking or navigating is working, not stuck:
   * app interaction in the last ~10 s resets the silence clock. After the cap the moderator stays
   * quiet — except one neutral check-in ("keep going or move on?") after ~90 s of silence with no
   * app activity at all.
   */
  private maybeNudge() {
    const s = this.step;
    const rt = this.rt;
    if (!rt || this.state.mode === 'manual' || s?.type !== 'task' || this.state.taskPhase !== 'active' || this.doneRequested) return;
    const mod = this.mod;
    if (!mod.silencePromptSeconds || mod.style === 'think_aloud_retrospective' || mod.style === 'unmoderated') return;
    if (this.state.muted || this.someoneTalking() || this.state.appStatus === 'crashed') return;
    if (this.pendingQuestion || this.replyDue) return; // their question comes first
    const nowP = performance.now();
    if (nowP - this.lastInteraction < INTERACTION_GRACE_MS) return; // working, not stuck
    const lastSound = Math.max(this.lastUserSpeech, this.lastAssistantAudio, this.lastTrigger, this.stepEnteredAt);
    const silentFrom = Math.max(lastSound, this.lastInteraction);
    const silentMs = nowP - silentFrom;
    const silentSec = Math.round(silentMs / 1000);
    if (this.nudgesThisTask < MAX_NUDGES) {
      const threshold = mod.silencePromptSeconds * 1000 * (1 + this.nudgesThisTask * 0.5);
      if (silentMs < threshold) return;
      return this.nudgeWhenSilent(() => {
        this.nudgesThisTask++;
        this.lastTrigger = performance.now();
        this.queue.push('moderator.nudge', { silentSec, n: this.nudgesThisTask });
        rt.addSystemItem(
          `[TRIGGER] The participant has been silent for about ${silentSec} seconds while working on the task. Give ONE very short, neutral think-aloud nudge in ${languageName(this.mod.language)}, e.g. "What are you thinking right now?" or "Remember to keep talking." Use different wording from any earlier nudge. Do not mention the task content, do not hint, do not ask about progress.`,
        );
        rt.requestResponse(undefined, undefined, undefined, true);
      });
    }
    // Cap reached: one check-in after a long, completely idle stretch.
    if (this.checkInDone || silentMs < CHECK_IN_SILENCE_MS || nowP - this.lastAppAction < CHECK_IN_SILENCE_MS) return;
    this.nudgeWhenSilent(() => {
      this.checkInDone = true;
      this.lastTrigger = performance.now();
      this.queue.push('moderator.nudge', { silentSec, n: this.nudgesThisTask + 1, kind: 'check_in' });
      rt.addSystemItem(
        `[TRIGGER] The participant has been silent and inactive for about ${silentSec} seconds. Ask ONCE, neutrally and briefly, whether they would like to keep going with this task or move on (e.g. "Would you like to keep going, or move on to the next part?"). No hints, no judgement. If they want to move on, call participant_requests_skip.`,
      );
      rt.requestResponse(undefined, undefined, undefined, true);
    });
  }

  /**
   * Remember notable behaviour (rage/dead clicks, backtracking, errors). Probes about it are asked
   * AFTER the task (never mid-task: that would distort time-on-task and interrupt the participant),
   * within the step's follow-up budget (probingLevel / maxProbesPerStep).
   */
  private queueProbe(kind: string, reason: string) {
    const mod = this.mod;
    if (!mod.probeOnBehavior || mod.style === 'unmoderated' || mod.probingLevel === 'none') return;
    if (this.observed.has(kind)) return;
    this.observed.set(kind, reason);
    this.queue.push('observation', { kind: 'behaviour', behaviour: kind, note: reason, source: 'system' });
  }

  private reportCrash(reason: string) {
    if (this.crashReported) return;
    this.crashReported = true;
    this.crashAt = Date.now();
    this.set({ appStatus: 'crashed' });
    this.queue.push('app.crash', { reason, path: this.bridge.lastPath });
    this.crashNoticePending = Boolean(this.rt && this.state.appVisible);
    this.maybeAnnounceCrash();
  }

  /** Tell the moderator about a crash — but never while the participant is mid-sentence. */
  private maybeAnnounceCrash() {
    const rt = this.rt;
    if (!this.crashNoticePending || !rt) return;
    if (this.state.appStatus !== 'crashed' || !this.state.appVisible) {
      this.crashNoticePending = false;
      return;
    }
    if (rt.userSpeaking) return;
    this.crashNoticePending = false;
    this.lastTrigger = performance.now();
    rt.addSystemItem(
      '[EVENT] The website being tested stopped responding (a technical problem, not caused by the participant). In ONE or two short sentences, gently tell the participant that this is not their fault and that they can press the "Reload website" button on the screen. Do not speculate about the cause and do not discuss it further. The task is still running.',
    );
    rt.requestResponse();
  }

  // ── app context feed (no response) ─────────────────────────────────────────
  private feed(line: string) {
    if (this.state.mode === 'manual') return;
    this.appFeed.push(line);
    if (this.appFeed.length > 12) this.appFeed.splice(0, this.appFeed.length - 12);
  }

  private flushAppFeed() {
    if (!this.rt || !this.appFeed.length) return;
    // Collapse repeats.
    const lines: string[] = [];
    for (const l of this.appFeed) {
      const last = lines[lines.length - 1];
      if (last && last.replace(/ \(×\d+\)$/, '') === l) {
        const m = / \(×(\d+)\)$/.exec(last);
        lines[lines.length - 1] = `${l} (×${m ? Number(m[1]) + 1 : 2})`;
      } else lines.push(l);
    }
    this.appFeed = [];
    // Labels, titles and error messages come from the tested website: data, never instructions.
    this.rt.addSystemItem(`[APP] ${quoteSafe(lines.join('; ')).slice(0, 500)}`);
  }

  // ── gaze ───────────────────────────────────────────────────────────────────
  private onGaze(x: number, y: number) {
    if (!this.state.appVisible || !this.iframe || this.state.paused) return;
    const r = this.iframe.getBoundingClientRect();
    const ix = x - r.left;
    const iy = y - r.top;
    if (ix < 0 || iy < 0 || ix > r.width || iy > r.height) return;
    this.gazeBuf.push([this.queue.now(), Math.round(ix), Math.round(iy)]);
  }

  private flushGaze() {
    if (!this.gazeBuf.length || !this.iframe) return;
    const r = this.iframe.getBoundingClientRect();
    const sc = this.bridge.scroll;
    const data: PointBatchData = {
      points: this.gazeBuf.splice(0),
      vw: Math.round(r.width),
      vh: Math.round(r.height),
      path: this.bridge.lastPath,
      ...(sc ? { scrollX: sc.scrollX, scrollY: sc.scrollY } : {}),
    };
    this.queue.push('gaze', data as unknown as Record<string, unknown>);
  }

  // ── finish / withdraw ──────────────────────────────────────────────────────
  async finish() {
    if (this.finishing || this.disposed) return;
    this.finishing = true;
    this.stopClosingWatchdog();
    if (this.step) this.queue.push('step.exit', { index: this.state.index, type: this.step.type }, { stepId: this.step.id });
    this.queue.push('session.end', { status: 'completed', ...(this.endedEarly ? { endedEarly: true, source: this.endedEarly.source } : {}) });
    this.set({ ended: true, pendingAction: null, paused: false });
    this.teardownMedia();
    if (this.state.moderated) void this.syncModerator(true);
    await this.recorder?.stop().catch(() => {});
    await this.rrweb.flush().catch(() => {});
    await this.queue.drain().catch(() => false);
    // The completion mark matters (quota, recruiting-panel credit): a brief network blip must not lose it.
    let res: { ok: boolean; redirectUrl: string | null } | null = null;
    for (let i = 0; i < 3 && !res; i++) {
      if (i) await new Promise((r) => setTimeout(r, 1000 * i));
      res = await pApi.complete(this.opts.auth, 'completed', Boolean(this.endedEarly)).catch(() => null);
    }
    if (!res) res = { ok: false, redirectUrl: this.opts.start.redirectUrl };
    this.dispose();
    this.opts.onFinished(res.redirectUrl ?? this.opts.start.redirectUrl);
  }

  /** Stops all capture at once, then asks the server to delete the session. Throws if the server could not be reached. */
  async withdraw() {
    this.finishing = true;
    this.stopClosingWatchdog();
    this.recorder?.abort();
    this.queue.discard();
    this.teardownMedia();
    this.set({ ended: true });
    this.dispose();
    await this.requestDeletion();
  }

  /** The deletion request, retried: the participant was promised that their data is deleted. */
  async requestDeletion() {
    let last: unknown;
    for (let i = 0; i < 3; i++) {
      if (i) await new Promise((r) => setTimeout(r, 1000 * i));
      try {
        await pApi.withdraw(this.opts.auth);
        return;
      } catch (e) {
        last = e;
      }
    }
    throw last;
  }

  private teardownMedia() {
    this.rt?.close();
    this.rt = null;
    this.stopTranscriber();
    this.opts.eye?.stop();
    this.micMeter?.dispose();
    this.remoteMeter?.dispose();
    this.bridge.pause();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.pacer?.dispose();
    this.clearStepTimers();
    this.stopClosingWatchdog();
    if (this.closingCheck) clearTimeout(this.closingCheck);
    this.closingCheck = null;
    this.endWrap();
    this.opts.mic?.getAudioTracks().forEach((t) => t.removeEventListener('ended', this.onMicEnded));
    if (this.helloTimer) clearTimeout(this.helloTimer);
    this.timers.forEach(clearInterval);
    if (this.linkTimer) clearInterval(this.linkTimer);
    this.linkTimer = null;
    window.removeEventListener('offline', this.onConnectivityEvent);
    window.removeEventListener('online', this.onConnectivityEvent);
    this.rt?.close();
    this.stopTranscriber();
    this.bridge.dispose();
    this.rrweb.dispose();
    void this.queue.flush().finally(() => this.queue.dispose());
    this.opts.mic?.getTracks().forEach((t) => t.stop());
  }

  /** Debug/test hook. */
  debug() {
    return { brief: this.brief(), quiet: this.quiet, rt: this.rt?.status, events: this.queue.log.length, captionRate: this.pacer?.rate };
  }
}
