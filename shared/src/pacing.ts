// ─────────────────────────────────────────────────────────────────────────────
// When the moderator may speak up by itself during a task (pure timing rules, unit-tested on the
// server): assistance-ladder prompts for a stuck participant, the "you can skip this one" reminder,
// the reply a direct question is owed, a cut-off intro, the task-start fallback — and whether an
// eye-tracking calibration is good enough to use.
//
// Lessons from a real pilot session: "What are you looking for right now?" came while the participant
// was talking, a skip reminder came 30 s into the first task while they were asking how to scroll, and
// a direct question was left unanswered for 22 s.
// ─────────────────────────────────────────────────────────────────────────────

export interface Pacing {
  /** No assistance-ladder prompt in the first … of a task (whatever `firstAfterSec` says). */
  minTaskMs: number;
  /** At least this long between two ladder prompts (whatever `gapSec` says). */
  minGapMs: number;
  /** Never within this long after the participant's last utterance. */
  speechGraceMs: number;
  /** Stuck = no speech AND no app interaction (click, scroll, hover, navigation, key) for this long. */
  idleMs: number;
  /** The skip reminder waits for this share of the task's time limit … */
  skipReminderShare: number;
  /** … and at least this long … */
  skipReminderMinMs: number;
  /** … or this long when the task has no time limit. */
  skipReminderNoLimitMs: number;
  /** A direct question from the participant gets a reply within this long. */
  questionReplyMs: number;
  /** A cut-off introduction is continued after this much quiet. */
  introResumeMs: number;
}

export const DEFAULT_PACING: Pacing = {
  minTaskMs: 45_000,
  minGapMs: 60_000,
  speechGraceMs: 8_000,
  idleMs: 15_000,
  skipReminderShare: 0.25,
  skipReminderMinMs: 60_000,
  skipReminderNoLimitMs: 120_000,
  questionReplyMs: 6_000,
  introResumeMs: 2_500,
};

export interface StuckState {
  /** Task time so far (paused time excluded). */
  taskElapsedMs: number;
  /** Since the participant last spoke (end of their last utterance). */
  sinceSpeechMs: number;
  /** Since the last click / scroll / hover / navigation / key press in the app. */
  sinceAppActivityMs: number;
  /** Someone is talking right now (participant or moderator). */
  speaking: boolean;
  paused: boolean;
  muted: boolean;
  offline: boolean;
  /** Since the last ladder prompt of this task (null = none yet). */
  sinceLastPromptMs: number | null;
  /** The participant asked the moderator something that has not been answered yet. */
  questionPending?: boolean;
}

export type StuckVerdict = { ok: true } | { ok: false; reason: 'paused' | 'muted' | 'offline' | 'speaking' | 'question_pending' | 'too_early' | 'recent_speech' | 'active' | 'recent_prompt' };

/**
 * May a "stuck" assistance prompt be said now? Only after real inactivity: no participant speech AND
 * no app interaction for `idleMs`; never while anyone is speaking or within `speechGraceMs` of their
 * last utterance; never while paused, muted or offline; never in the first `minTaskMs` of a task; at
 * least `minGapMs` after the previous ladder prompt.
 */
export function stuckPromptAllowed(s: StuckState, p: Pacing = DEFAULT_PACING): StuckVerdict {
  if (s.paused) return { ok: false, reason: 'paused' };
  if (s.offline) return { ok: false, reason: 'offline' };
  if (s.muted) return { ok: false, reason: 'muted' };
  if (s.speaking) return { ok: false, reason: 'speaking' };
  if (s.questionPending) return { ok: false, reason: 'question_pending' };
  if (s.taskElapsedMs < p.minTaskMs) return { ok: false, reason: 'too_early' };
  if (s.sinceSpeechMs < Math.max(p.speechGraceMs, p.idleMs)) return { ok: false, reason: 'recent_speech' };
  if (s.sinceAppActivityMs < p.idleMs) return { ok: false, reason: 'active' };
  if (s.sinceLastPromptMs != null && s.sinceLastPromptMs < p.minGapMs) return { ok: false, reason: 'recent_prompt' };
  return { ok: true };
}

/** Task time (ms) before which "you can skip this one" is never said. */
export function skipReminderEarliestMs(timeLimitSec: number | null | undefined, p: Pacing = DEFAULT_PACING): number {
  if (!timeLimitSec || timeLimitSec <= 0) return p.skipReminderNoLimitMs;
  return Math.max(p.skipReminderMinMs, timeLimitSec * 1000 * p.skipReminderShare);
}

export interface SkipReminderState {
  taskElapsedMs: number;
  timeLimitSec?: number | null;
  /** The participant asked the moderator something that has not been answered yet (their question comes first). */
  questionPending: boolean;
  paused?: boolean;
  alreadyReminded?: boolean;
}

/** May the moderator remind the participant that they can skip this task? */
export function skipReminderAllowed(s: SkipReminderState, p: Pacing = DEFAULT_PACING): boolean {
  if (s.paused || s.alreadyReminded || s.questionPending) return false;
  return s.taskElapsedMs >= skipReminderEarliestMs(s.timeLimitSec, p);
}

// ── Direct questions ─────────────────────────────────────────────────────────

const QMARK = /[?？؟]/;
/** English: wording that addresses the moderator (not a question the participant asks themselves while thinking aloud). */
const EN_TO_MODERATOR =
  /\b(you|your|again|repeat|pardon|sorry|excuse me|hello|the task|this task|supposed to|(do|should|can|could|may|am|did|must|will|shall) i|(do|should|can|could) we|how (do|can|should|would) i|what (do|should|can|am) i|where (do|should|can|am) i|is (this|that|it) (right|correct|okay|ok|fine|enough|recording)|tell me|pause|skip|scroll|mute|unmute|microphone|mic|hear me)\b/i;
const EN_REQUEST = /^\s*(please\s+)?(can|could|would|will) you\b|\b(i have a question|can you hear me|are you (still )?there|please repeat|say that again|tell me (again|how|what|where|who|which))\b/i;

/**
 * Is this utterance a question put to the moderator (so it must get a reply), rather than thinking
 * aloud ("Hmm, where is the search?")? English wording only; other languages rely on the classifier.
 */
export function isDirectQuestion(text: string, lang = 'en'): boolean {
  const t = text.trim();
  if (!t) return false;
  if (!(lang || 'en').toLowerCase().startsWith('en')) return false;
  if (EN_REQUEST.test(t)) return true;
  return QMARK.test(t) && EN_TO_MODERATOR.test(t);
}

/** A direct question at `askedAt` is overdue when no moderator reply started within `questionReplyMs`. */
export function questionReplyOverdue(o: { now: number; askedAt: number; moderatorSpokeAt: number }, p: Pacing = DEFAULT_PACING): boolean {
  if (o.moderatorSpokeAt > o.askedAt) return false;
  return o.now - o.askedAt >= p.questionReplyMs;
}

// ── Task start ───────────────────────────────────────────────────────────────

/** A task starts by itself this long after its step began if its instruction was never (fully) read … */
export const TASK_START_FALLBACK_MS = 25_000;
/** … but never while the moderator is still reading it; this long after the reading stopped … */
export const TASK_START_AFTER_SPEECH_MS = 4_000;
/** … and at the very latest after this long. */
export const TASK_START_MAX_MS = 120_000;

/**
 * The fallback start of a task whose briefing was not recognised as read. `sinceModeratorMs`: since
 * the moderator last made a sound (0 while speaking or preparing to speak). A briefing that starts
 * late and is still being read must not be overtaken by the fallback (the task clock and the stuck
 * timers would start while the participant is still listening).
 */
export function taskStartFallbackDue(o: { sinceStepMs: number; moderatorBusy: boolean; sinceModeratorMs: number }): boolean {
  if (o.sinceStepMs >= TASK_START_MAX_MS) return true;
  if (o.sinceStepMs < TASK_START_FALLBACK_MS) return false;
  return !o.moderatorBusy && o.sinceModeratorMs >= TASK_START_AFTER_SPEECH_MS;
}

// ── Eye-tracking calibration ─────────────────────────────────────────────────

/** A webcam gaze estimate that is off by more than this is not worth recording … */
export const CALIBRATION_MAX_ERROR_PX = 150;
/** … on large screens: more than this share of the viewport diagonal. */
export const CALIBRATION_MAX_ERROR_SHARE = 0.1;
/** How often the participant is offered "Try again" after a poor calibration. */
export const CALIBRATION_MAX_RETRIES = 2;

/** Largest acceptable mean validation error (px) for a viewport: 150 px, or 10 % of its diagonal if that is more. */
export function calibrationThresholdPx(viewportW: number, viewportH: number): number {
  const diag = Math.hypot(Math.max(0, viewportW), Math.max(0, viewportH));
  return Math.round(Math.max(CALIBRATION_MAX_ERROR_PX, diag * CALIBRATION_MAX_ERROR_SHARE));
}

export interface CalibrationVerdict {
  /** Good enough to record gaze. */
  ok: boolean;
  thresholdPx: number;
  /** A poor result may be retried (the participant has tries left). */
  canRetry: boolean;
}

/** `retries`: how many times the participant has already calibrated again after a poor result. */
export function calibrationVerdict(errorPx: number, viewportW: number, viewportH: number, retries = 0): CalibrationVerdict {
  const thresholdPx = calibrationThresholdPx(viewportW, viewportH);
  const ok = Number.isFinite(errorPx) && errorPx <= thresholdPx;
  return { ok, thresholdPx, canRetry: !ok && retries < CALIBRATION_MAX_RETRIES };
}
