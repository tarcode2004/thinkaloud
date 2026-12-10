// Pacing of the moderator's own initiative (shared/pacing.ts) and the moderator instructions that
// came out of a real pilot session: practical questions get direct answers, stuck prompts and skip
// reminders only after real inactivity, direct questions are never left unanswered, pause / finish
// early tools, the optional wrap-up question and the eye-tracking calibration threshold.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBrief,
  buildModeratorInstructions,
  calibrationThresholdPx,
  calibrationVerdict,
  emptyProtocol,
  DEFAULT_PACING,
  isDirectQuestion,
  MODERATOR_TOOLS,
  questionReplyOverdue,
  replyInstruction,
  resumeOrientation,
  skipReminderAllowed,
  skipReminderEarliestMs,
  stuckPromptAllowed,
  taskStartFallbackDue,
  type BriefContext,
  type QuestionStep,
  type Protocol,
  type Step,
  type StuckState,
} from '@thinkaloud/shared';
import { normalizeProtocol as parseProtocol } from './protocolSchema.ts';

const base = (): Protocol => emptyProtocol('Pacing study');
const steps: Step[] = [
  { id: 't1', type: 'task', title: 'Find the post', instruction: "Find Dana Whitfield's post about tariffs and open it.", successCriteria: 'Post open.', timeLimitSec: 300, askSEQ: false, assistance: { generalPrompts: ['What are you looking for right now?'] } },
  { id: 't2', type: 'task', title: 'Share it', instruction: 'Share that post.', successCriteria: 'Shared.', askSEQ: false },
  { id: 'q1', type: 'question', title: 'Impression', question: { id: 'q1', prompt: 'What stood out to you?', kind: 'open', required: true } },
] as Step[];
const ctx = (index: number, over: Partial<BriefContext> = {}): BriefContext => ({ protocol: base(), steps, index, remainingFollowUps: 0, ...over });

// ── 1. practical questions ───────────────────────────────────────────────────

test('instructions: questions about operating the session or the browser get a direct answer, never a counter-question', () => {
  const text = buildModeratorInstructions(base(), steps);
  assert.match(text, /OPERATING THE SESSION OR THE BROWSER/);
  assert.match(text, /never a deflecting counter-question/);
  assert.match(text, /"How do I scroll\?"/);
  assert.match(text, /"Whose post again\?"/);
  assert.match(text, /Repeating the task wording or anything that is in the task text is always allowed and immediate/);
  // The facts it may answer with.
  assert.match(text, /# Practical answers/);
  assert.match(text, /mouse wheel or two fingers on the trackpad/);
  assert.match(text, /only after one click on an empty part of the website/);
  assert.match(text, /"Pause" pauses everything/);
  assert.match(text, /"Finish early" \(keeps what they have done\) and "Withdraw" \(deletes everything recorded\)/);
  // Help with the task itself keeps the neutral ladder.
  assert.match(text, /Only a request for help SOLVING THE TASK IN THE TESTED PRODUCT/);
  assert.match(text, /"What would you try next\?"/);
  // The practical category comes before the redirect category, and both are part of rule 3.
  assert.ok(text.indexOf('OPERATING THE SESSION OR THE BROWSER') < text.indexOf('SOLVING THE TASK IN THE TESTED PRODUCT'));
  // Skipping is not suggested by the model on its own.
  assert.match(text, /Do not bring up skipping on your own/);
});

test('task brief: practical questions and names from the task are answered at once; pause goes to pause_session', () => {
  for (const taskPhase of ['briefing', 'active'] as const) {
    const job = String(buildBrief(ctx(0, { taskPhase })).your_job);
    assert.match(job, /name or word from it/);
    assert.match(job, /how to scroll/);
    assert.match(job, /never a counter-question/);
    assert.match(job, /call pause_session/);
  }
});

test('replyInstruction: the per-turn instruction separates operating questions from task help', () => {
  const t = replyInstruction('Can you just tell me how to scroll? Do I need to use the "mouse"?', { assistance: true });
  assert.match(t, /The participant said to you: "Can you just tell me how to scroll\? Do I need to use the 'mouse'\?"/);
  assert.match(t, /OPERATING the session or the browser/);
  assert.match(t, /answer it directly and factually/);
  assert.match(t, /No counter-question/);
  assert.match(t, /re-read task_text verbatim, or say just what they asked for/);
  assert.match(t, /call pause_session/);
  assert.match(t, /ONLY a question about how to SOLVE the task[^\n]*call participant_needs_help/);
  assert.match(t, /never left unanswered/);
  assert.match(replyInstruction('Where is it?', {}), /ONE short neutral redirect/);
  assert.match(replyInstruction('Hello?', { overdue: true }), /still waiting for your answer/);
  // Outside a task there is no task text and no ladder.
  assert.doesNotMatch(replyInstruction('How do I pause?', { task: false }), /task_text|SOLVE the task/);
  // One line, whatever the participant said.
  assert.doesNotMatch(replyInstruction('a\nb'), /a\nb/);
});

test('isDirectQuestion: questions to the moderator, not thinking aloud', () => {
  for (const t of [
    'How do I scroll?',
    'Can you just tell me how to scroll? Do I need to use the mouse?',
    'Whose post again?',
    'What did you want me to do again?',
    'Where is it on the screen? Can you tell me?',
    'Can you hear me?',
    'Hello?',
    'Could you repeat the task',
    'Sorry, what?',
    'Should I click done now?',
    'Can we pause for a minute?',
  ])
    assert.equal(isDirectQuestion(t), true, t);
  for (const t of ['Hmm, where is the search?', 'What is this thing?', 'Okay, so this is the feed.', 'Why is that there?', '', 'I think it is here.']) assert.equal(isDirectQuestion(t), false, t);
  // Other languages are left to the classifier.
  assert.equal(isDirectQuestion('Wie scrolle ich?', 'de'), false);
});

test('a direct question with no reply within ~6 s is overdue', () => {
  assert.equal(DEFAULT_PACING.questionReplyMs, 6000);
  assert.equal(questionReplyOverdue({ now: 5000, askedAt: 0, moderatorSpokeAt: -1 }), false);
  assert.equal(questionReplyOverdue({ now: 6000, askedAt: 0, moderatorSpokeAt: -1 }), true);
  assert.equal(questionReplyOverdue({ now: 22_000, askedAt: 0, moderatorSpokeAt: 1500 }), false, 'the moderator replied');
});

// ── 5. stuck prompts and the skip reminder ───────────────────────────────────

const stuck = (over: Partial<StuckState> = {}): StuckState => ({
  taskElapsedMs: 120_000,
  sinceSpeechMs: 30_000,
  sinceAppActivityMs: 30_000,
  speaking: false,
  paused: false,
  muted: false,
  offline: false,
  sinceLastPromptMs: null,
  ...over,
});

test('stuck prompt: only after real inactivity (no speech AND no app interaction)', () => {
  assert.deepEqual(stuckPromptAllowed(stuck()), { ok: true });
  // Talking, or talked within the last seconds.
  assert.deepEqual(stuckPromptAllowed(stuck({ speaking: true })), { ok: false, reason: 'speaking' });
  assert.deepEqual(stuckPromptAllowed(stuck({ sinceSpeechMs: 3000 })), { ok: false, reason: 'recent_speech' });
  assert.deepEqual(stuckPromptAllowed(stuck({ sinceSpeechMs: 7999 })), { ok: false, reason: 'recent_speech' });
  assert.deepEqual(stuckPromptAllowed(stuck({ sinceSpeechMs: 14_000 })), { ok: false, reason: 'recent_speech' }, 'silence must last the whole interval');
  // Scrolling / hovering / clicking is working, however long they have been silent.
  assert.deepEqual(stuckPromptAllowed(stuck({ sinceSpeechMs: 90_000, sinceAppActivityMs: 2000 })), { ok: false, reason: 'active' });
  assert.deepEqual(stuckPromptAllowed(stuck({ sinceSpeechMs: 15_000, sinceAppActivityMs: 15_000 })), { ok: true });
});

test('stuck prompt: never while paused, muted or offline, or while a question is waiting for its answer', () => {
  assert.deepEqual(stuckPromptAllowed(stuck({ paused: true })), { ok: false, reason: 'paused' });
  assert.deepEqual(stuckPromptAllowed(stuck({ muted: true })), { ok: false, reason: 'muted' });
  assert.deepEqual(stuckPromptAllowed(stuck({ offline: true })), { ok: false, reason: 'offline' });
  assert.deepEqual(stuckPromptAllowed(stuck({ questionPending: true })), { ok: false, reason: 'question_pending' });
});

test('stuck prompt: never in the first 45 s of a task, and at least 60 s between two ladder prompts', () => {
  assert.equal(DEFAULT_PACING.minTaskMs, 45_000);
  assert.equal(DEFAULT_PACING.minGapMs, 60_000);
  assert.equal(DEFAULT_PACING.speechGraceMs, 8000);
  assert.deepEqual(stuckPromptAllowed(stuck({ taskElapsedMs: 44_000 })), { ok: false, reason: 'too_early' });
  assert.deepEqual(stuckPromptAllowed(stuck({ taskElapsedMs: 45_000 })), { ok: true });
  assert.deepEqual(stuckPromptAllowed(stuck({ sinceLastPromptMs: 59_000 })), { ok: false, reason: 'recent_prompt' });
  assert.deepEqual(stuckPromptAllowed(stuck({ sinceLastPromptMs: 60_000 })), { ok: true });
});

test('skip reminder: not before a quarter of the time limit (at least 60 s), never over an open question, once', () => {
  assert.equal(skipReminderEarliestMs(600), 150_000);
  assert.equal(skipReminderEarliestMs(120), 60_000);
  assert.equal(skipReminderEarliestMs(null), 120_000);
  // The pilot session: 30 s into the first task, while they were asking how to scroll.
  assert.equal(skipReminderAllowed({ taskElapsedMs: 30_000, timeLimitSec: 600, questionPending: true }), false);
  assert.equal(skipReminderAllowed({ taskElapsedMs: 30_000, timeLimitSec: 600, questionPending: false }), false);
  assert.equal(skipReminderAllowed({ taskElapsedMs: 160_000, timeLimitSec: 600, questionPending: false }), true);
  assert.equal(skipReminderAllowed({ taskElapsedMs: 160_000, timeLimitSec: 600, questionPending: true }), false);
  assert.equal(skipReminderAllowed({ taskElapsedMs: 160_000, timeLimitSec: 600, questionPending: false, alreadyReminded: true }), false);
  assert.equal(skipReminderAllowed({ taskElapsedMs: 160_000, timeLimitSec: 600, questionPending: false, paused: true }), false);
});

// ── 6. dead air ──────────────────────────────────────────────────────────────

test('task start fallback: 25 s after the step began, but never while the briefing is still being read', () => {
  assert.equal(taskStartFallbackDue({ sinceStepMs: 24_000, moderatorBusy: false, sinceModeratorMs: 20_000 }), false);
  assert.equal(taskStartFallbackDue({ sinceStepMs: 25_000, moderatorBusy: false, sinceModeratorMs: 20_000 }), true);
  // The pilot session: the briefing started ~20 s after the step and was still being read at 25 s.
  assert.equal(taskStartFallbackDue({ sinceStepMs: 26_000, moderatorBusy: true, sinceModeratorMs: 0 }), false);
  assert.equal(taskStartFallbackDue({ sinceStepMs: 31_000, moderatorBusy: false, sinceModeratorMs: 1000 }), false, 'just finished: the "briefed" start gets its chance');
  assert.equal(taskStartFallbackDue({ sinceStepMs: 36_000, moderatorBusy: false, sinceModeratorMs: 4000 }), true);
  assert.equal(taskStartFallbackDue({ sinceStepMs: 120_000, moderatorBusy: true, sinceModeratorMs: 0 }), true, 'never waits forever');
});

// ── 3 / 4. pause, finish early ───────────────────────────────────────────────

test('tools: pause_session and finish_early (confirmation required)', () => {
  const pause = MODERATOR_TOOLS.find((t) => t.name === 'pause_session')!;
  assert.match(pause.description, /nothing they say is listened to/);
  assert.match(pause.description, /never suggest muting/);
  const fin = MODERATOR_TOOLS.find((t) => t.name === 'finish_early')!;
  assert.match(fin.description, /KEEPS everything recorded so far/);
  assert.match(fin.description, /ONE short confirmation/);
  assert.deepEqual((fin.parameters as { required: string[] }).required, ['confirmed']);
  const text = buildModeratorInstructions(base(), steps);
  assert.match(text, /call pause_session at once and say nothing — never suggest muting instead/);
  assert.match(text, /call finish_early with confirmed: true/);
  assert.match(text, /"Stop & withdraw"/);
});

test('resumeOrientation: "Welcome back. We were on …" and the current task or question again', () => {
  assert.deepEqual(resumeOrientation(ctx(0, { taskPhase: 'active' })), { where: 'task', lead: 'Welcome back. We were on task one of two:', text: "Find Dana Whitfield's post about tariffs and open it." });
  assert.equal(resumeOrientation(ctx(1, { taskPhase: 'briefing' })).lead, 'Welcome back. We were on task two of two:');
  assert.deepEqual(resumeOrientation(ctx(2, { nextQuestion: (steps[2] as QuestionStep).question })), { where: 'question', lead: 'Welcome back. We were on this question:', text: 'What stood out to you?' });
  // The intro: what was not heard yet, or its last sentence (the question it ends on).
  const intro = resumeOrientation(ctx(-1), { introRest: 'Please think out loud as you go. Are you ready to begin?' });
  assert.deepEqual(intro, { where: 'intro', lead: 'Welcome back.', text: 'Please think out loud as you go. Are you ready to begin?' });
  const p = { ...base(), intro: 'Hi there. Thanks for joining. Are you ready to begin?' };
  assert.equal(resumeOrientation({ ...ctx(-1), protocol: p }).text, 'Are you ready to begin?');
  assert.equal(resumeOrientation(ctx(3)).where, 'other');
  // A single task is not numbered.
  const one = [steps[0]];
  assert.equal(resumeOrientation({ ...ctx(0, { taskPhase: 'active' }), steps: one }).lead, 'Welcome back. We were on this task:');
});

// ── 8. the wrap-up question is optional ──────────────────────────────────────

test('moderation.taskWrapUp: optional, default on; false is kept by the schema and changes rule 9', () => {
  const p = base();
  assert.equal(parseProtocol(p).moderation.taskWrapUp, undefined, 'absent stays absent (= on)');
  assert.equal(parseProtocol({ ...p, moderation: { ...p.moderation, taskWrapUp: false } }).moderation.taskWrapUp, false);
  assert.equal(parseProtocol({ ...p, moderation: { ...p.moderation, taskWrapUp: 'false' } }).moderation.taskWrapUp, false);
  assert.equal(parseProtocol({ ...p, moderation: { ...p.moderation, taskWrapUp: true } }).moderation.taskWrapUp, true);
  const on = buildModeratorInstructions(p, steps);
  assert.match(on, /the system asks them how it went, waits until they have finished answering/);
  const off = buildModeratorInstructions({ ...p, moderation: { ...p.moderation, taskWrapUp: false } }, steps);
  assert.match(off, /nobody asks how the task went: never ask "How do you feel that went\?"/);
  assert.doesNotMatch(off, /the system asks them how it went/);
  assert.doesNotMatch(String(buildBrief({ ...ctx(0, { taskPhase: 'active' }), protocol: { ...p, moderation: { ...p.moderation, taskWrapUp: false } } }).your_job), /asks how it went/);
});

// ── 7. eye-tracking calibration ──────────────────────────────────────────────

test('calibration: more than 150 px (or 10 % of the viewport diagonal) is not used; two retries, then without', () => {
  assert.equal(calibrationThresholdPx(1280, 800), 151);
  assert.equal(calibrationThresholdPx(1920, 1080), 220);
  assert.equal(calibrationThresholdPx(800, 600), 150);
  // The pilot session: 352 px was accepted silently.
  assert.deepEqual(calibrationVerdict(352, 1440, 900, 0), { ok: false, thresholdPx: 170, canRetry: true });
  assert.deepEqual(calibrationVerdict(352, 1440, 900, 1), { ok: false, thresholdPx: 170, canRetry: true });
  assert.deepEqual(calibrationVerdict(352, 1440, 900, 2), { ok: false, thresholdPx: 170, canRetry: false });
  assert.deepEqual(calibrationVerdict(120, 1440, 900, 0), { ok: true, thresholdPx: 170, canRetry: false });
  assert.equal(calibrationVerdict(NaN, 1440, 900).ok, false);
  assert.equal(calibrationVerdict(9999, 1440, 900).ok, false);
});
