// Public participant API (no platform auth). Session calls are authenticated
// with the per-session secret (X-Session-Secret header or ?secret=).
import express, { Router, type Request } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  REALTIME_PROVIDERS,
  REALTIME_VOICES,
  languageName,
  newId,
  type AssignmentRule,
  type ModeratedLiveState,
  type Protocol,
  type SessionAssignment,
  type PublicLinkInfo,
  type RealtimeProvider,
  type RealtimeTokenResponse,
  type ResumeSessionResponse,
  type SessionProgress,
  type StartSessionResponse,
  type Step,
} from '@thinkaloud/shared';
import { db, json, tx } from '../db.ts';
import { HttpError, parse } from '../lib/http.ts';
import { assertParticipant } from '../lib/auth.ts';
import { config } from '../lib/config.ts';
import { rateLimit } from '../lib/guards.ts';
import { paths } from '../lib/paths.ts';
import { refreshCompletionScore } from '../lib/taskScore.ts';
import { parseProtocol, sessionFromRow, sessionProtocolFromRow, variantFromRow, type Row } from '../lib/repo.ts';
import { checkConsentSubmission, loadConsentForm, publicConsentForm, sendConsentDocument } from './consent.ts';
import { entitlement } from '../billing/account.ts';
import { setLiveState, takeCommands } from '../lib/moderated.ts';
import { markVoiceStarted, recordSessionUsage, touchVoice, voiceSegmentOpen } from '../billing/usage.ts';

export const participantRouter = Router();

export const MAX_EVENTS_PER_BATCH = 2000;
const MAX_EVENT_DATA_BYTES = 256 * 1024;
const MAX_TOKENS_PER_SESSION = 30;
// Per-session storage budgets. The participant API is public (anyone with a study link gets a session
// secret), so without a ceiling one session could fill the disk with chunks or the database with events.
// Far above what a real session produces; read at call time so deployments (and tests) can tune them.
const maxSessionFileBytes = () => Number(process.env.SESSION_MAX_UPLOAD_BYTES) || 2 * 1024 ** 3;
const maxSessionEventBytes = () => Number(process.env.SESSION_MAX_EVENT_BYTES) || 256 * 1024 ** 2;
/** An ended session still takes late uploads (the last chunks, a pagehide beacon) for this long. */
const lateUploadGraceMs = () => (Number(process.env.SESSION_LATE_UPLOAD_GRACE_MINUTES) || 10) * 60_000;
/** A participant may come back to a running session (reload, reopened tab) this long after its last activity. */
const resumeWindowMs = () => (Number(process.env.SESSION_RESUME_WINDOW_MINUTES) || 120) * 60_000;
/** Event numbers skipped at a resume, so a late upload from the page that went away cannot collide with the new one. */
export const RESUME_SEQ_GAP = 1000;

// ── pure helpers (exported for tests) ────────────────────────────────────────

/**
 * Balanced assignment: choose the variant with the lowest count/weight
 * (ties broken randomly). Variants with weight <= 0 are only used when no
 * variant has a positive weight.
 */
export function pickVariant<T extends { id: string; weight: number }>(variants: T[], counts: Record<string, number>, rng: () => number = Math.random): T | null {
  if (!variants.length) return null;
  const positive = variants.filter((v) => v.weight > 0);
  const pool = positive.length ? positive : variants;
  const load = (v: T) => (counts[v.id] ?? 0) / (v.weight > 0 ? v.weight : 1);
  const min = Math.min(...pool.map(load));
  const best = pool.filter((v) => Math.abs(load(v) - min) < 1e-9);
  return best[Math.floor(rng() * best.length)] ?? best[0];
}

/** Shuffle task steps among the task slots; every non-task step keeps its position. */
export function resolveStepOrder(steps: Step[], randomize: boolean, rng: () => number = Math.random): Step[] {
  if (!randomize) return [...steps];
  const slots = steps.flatMap((s, i) => (s.type === 'task' ? [i] : []));
  const tasks = slots.map((i) => steps[i]);
  for (let i = tasks.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [tasks[i], tasks[j]] = [tasks[j], tasks[i]];
  }
  const out = [...steps];
  slots.forEach((slot, k) => (out[slot] = tasks[k]));
  return out;
}

/**
 * Desktop-only studies: is this clearly a phone? The landing page does the real check (and never
 * creates a session on a phone or tablet); this is the server's soft backstop for clients that skip
 * it. Only an unmistakable phone is refused — a phone user agent together with a phone-sized screen
 * and no mouse / trackpad. Anything ambiguous (tablets, odd user agents, missing data) is accepted.
 */
export function clearlyPhone(device: { userAgent?: string; screenW?: number; screenH?: number; viewportW?: number; finePointer?: boolean; uaMobile?: boolean } | null | undefined): boolean {
  if (!device || device.finePointer === true) return false;
  const ua = String(device.userAgent ?? '');
  const phoneUa = /iPhone|iPod|Windows Phone|IEMobile|BlackBerry|Opera Mini/i.test(ua) || (/Android/i.test(ua) && /Mobile/i.test(ua)) || (device.uaMobile === true && !/iPad|Tablet/i.test(ua));
  if (!phoneUa) return false;
  const shortSide = Math.min(Number(device.screenW) || Infinity, Number(device.screenH) || Infinity);
  const narrow = (Number(device.viewportW) || Infinity) < 600;
  return shortSide < 600 || (shortSide === Infinity && narrow);
}

export const DESKTOP_REQUIRED_MESSAGE = 'This study needs a desktop or laptop computer with a mouse or trackpad.';

const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export function participantCode(): string {
  const b = crypto.randomBytes(4);
  return 'P-' + Array.from(b, (x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join('');
}

// ── link availability ────────────────────────────────────────────────────────

type Unavailable = NonNullable<PublicLinkInfo['unavailableReason']>;

function getLink(token: string) {
  const link = db.prepare('SELECT * FROM links WHERE token = ?').get(token) as Row | undefined;
  if (!link) throw new HttpError(404, 'This study link does not exist');
  const study = db.prepare('SELECT * FROM studies WHERE id = ?').get(link.study_id as string) as Row;
  return { link, study };
}

function countedSessions(where: string, ...args: string[]): number {
  const r = db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE ${where} AND preview = 0 AND status != 'withdrawn'`).get(...args) as { n: number };
  return r.n;
}

function activeVariants(studyId: string) {
  return (db.prepare('SELECT * FROM variants WHERE study_id = ? AND active = 1 ORDER BY created_at').all(studyId) as Row[]).map(variantFromRow);
}

function unavailableReason(link: Row, study: Row): Unavailable | null {
  if (!link.active) return 'inactive';
  const status = study.status as string;
  if (status === 'draft') return 'draft';
  if (status === 'paused') return 'paused';
  if (status === 'closed') return 'closed';
  if (link.expires_at != null && Number(link.expires_at) <= Date.now()) return 'expired';
  if (link.max_participants != null && countedSessions('link_id = ?', link.id as string) >= Number(link.max_participants)) return 'full';
  if (link.variant_id) {
    const v = db.prepare('SELECT active FROM variants WHERE id = ?').get(link.variant_id as string) as { active: number } | undefined;
    if (!v?.active) return 'inactive';
  } else if (!activeVariants(study.id as string).length) return 'inactive';
  // SaaS billing: the owner's plan doesn't allow sessions. Deliberately vague to participants.
  if (!entitlement(String(study.owner_id)).canRunSessions) return 'unavailable';
  return null;
}

const UNAVAILABLE_MESSAGES: Record<Unavailable, string> = {
  closed: 'This study is closed.',
  paused: 'This study is paused right now. Please try again later.',
  full: 'This study has reached its participant limit.',
  expired: 'This study link has expired.',
  draft: 'This study has not started yet.',
  inactive: 'This study link is no longer active.',
  unavailable: 'This study isn’t accepting participants right now.',
};

const isOwner = (req: Request, study: Row) => Boolean(req.user && req.user.id === study.owner_id);

function protocolForVariant(variantId: string | null | undefined, studyId: string): { variant: Row | undefined; protocol: Protocol | null } {
  const variant = variantId
    ? (db.prepare('SELECT * FROM variants WHERE id = ? AND study_id = ?').get(variantId, studyId) as Row | undefined)
    : (db.prepare('SELECT * FROM variants WHERE study_id = ? ORDER BY active DESC, created_at LIMIT 1').get(studyId) as Row | undefined);
  if (!variant) return { variant, protocol: null };
  const pr = db.prepare('SELECT protocol FROM protocols WHERE id = ?').get(variant.protocol_id as string) as Row | undefined;
  return { variant, protocol: pr ? parseProtocol(pr.protocol) : null };
}

/**
 * The study's assignment question, limited to variants that are active. Null when the study has none,
 * the link is pinned to one variant, or fewer than two options are left (then assignment is the usual one).
 */
function assignmentRule(study: Row, link: Row): AssignmentRule | null {
  if (link.variant_id || !study.assignment) return null;
  const rule = json.parse<AssignmentRule | null>(study.assignment, null);
  if (!rule || rule.kind !== 'rank_middle' || !Array.isArray(rule.options)) return null;
  const active = new Set(activeVariants(study.id as string).map((v) => v.id));
  const options = rule.options.filter((o) => active.has(o.variantId));
  return options.length >= 2 ? { ...rule, options } : null;
}

/** The middle of a ranking: 2nd of 3, 2nd of 4, 3rd of 5. */
export const middleOf = <T,>(ranked: T[]): T => ranked[Math.floor(ranked.length / 2) - (ranked.length % 2 === 0 ? 1 : 0)];

// ── GET /links/:token ────────────────────────────────────────────────────────

participantRouter.get('/links/:token', (req, res) => {
  const { link, study } = getLink(String(req.params.token));
  const preview = req.query.preview === '1' && isOwner(req, study);
  const forced = preview && typeof req.query.variant === 'string' ? req.query.variant : null;
  const { protocol } = protocolForVariant(forced ?? (link.variant_id as string | null), study.id as string);
  const reason = preview ? null : unavailableReason(link, study);
  const info: PublicLinkInfo = {
    token: link.token as string,
    studyName: study.name as string,
    title: protocol?.title ?? (study.name as string),
    estimatedMinutes: protocol?.estimatedMinutes ?? 15,
    consent: protocol?.consent ?? parseProtocol(null).consent,
    language: protocol?.moderation.language ?? 'en',
    consentForm: publicConsentForm(study.id as string, link.token as string),
    available: !reason && Boolean(protocol),
    // Checked by the landing page before consent (no session is created on a phone or tablet).
    ...(protocol?.requirements?.desktopOnly ? { requirements: { desktopOnly: true } } : {}),
    ...(link.mode === 'moderated' ? { moderated: true } : {}),
  };
  const rule = preview && forced ? null : assignmentRule(study, link);
  if (rule) info.assignment = { prompt: rule.prompt, options: rule.options.map((o) => ({ id: o.variantId, label: o.label })) };
  if (reason) info.unavailableReason = reason;
  else if (!protocol) info.unavailableReason = 'inactive';
  res.json(info);
});

// The original consent document (PDF / DOCX / …) the researcher uploaded, for participants to download.
participantRouter.get('/links/:token/consent-document', (req, res) => {
  const { study } = getLink(String(req.params.token));
  const form = loadConsentForm(study.id as string);
  if (!form.enabled) throw new HttpError(404, 'No consent document');
  sendConsentDocument(res, study.id as string, form);
});

// ── POST /links/:token/sessions ──────────────────────────────────────────────

const shortStr = (max = 500) => z.string().max(max);
const StartSession = z.object({
  urlParams: z
    .record(shortStr(100), shortStr(1000))
    .default({})
    .refine((r) => Object.keys(r).length <= 50, 'Too many URL parameters'),
  device: z.object({
    userAgent: shortStr(1000),
    viewportW: z.number(),
    viewportH: z.number(),
    screenW: z.number(),
    screenH: z.number(),
    dpr: z.number(),
    timezone: shortStr(100),
    language: shortStr(50),
    // Input capabilities (newer clients; used for desktop-only studies).
    finePointer: z.boolean().optional(),
    maxTouchPoints: z.number().min(0).max(256).optional(),
    uaMobile: z.boolean().optional(),
  }),
  consent: z.object({
    version: shortStr(50),
    acceptedAt: z.number(),
    audio: z.boolean(),
    screen: z.boolean(),
    eyeTracking: z.boolean(),
    ageConfirmed: z.boolean(),
    // Study consent form: the server fills version/hash/fields itself; only the signature is taken from the client.
    signature: z.object({ mode: z.enum(['checkbox', 'typed_name']), name: shortStr(200).optional(), date: shortStr(20).optional(), agreed: z.literal(true) }).optional(),
  }),
  /** Participant info for the consent form's fields (validated against the form in checkConsentSubmission). */
  participantInfo: z
    .record(shortStr(64), z.union([z.string().max(5000), z.number(), z.boolean(), z.array(shortStr(200)).max(100)]))
    .optional()
    .refine((r) => !r || Object.keys(r).length <= 60, 'Too many fields'),
  preview: z.boolean().optional(),
  variantId: shortStr(100).optional(),
  assignmentRanking: z.array(shortStr(100)).max(20).optional(),
});

participantRouter.post('/links/:token/sessions', (req, res) => {
  const body = parse(StartSession, req.body);
  const { link, study } = getLink(String(req.params.token));
  const studyId = study.id as string;
  const owner = isOwner(req, study);
  const preview = Boolean(body.preview);
  if (preview && !owner) throw new HttpError(403, 'Sign in as the study owner to preview this study');

  const result = tx(() => {
    if (!preview) {
      const reason = unavailableReason(link, study);
      if (reason) throw new HttpError(409, UNAVAILABLE_MESSAGES[reason], { reason });
    }

    // Variant assignment.
    let variant: Row | undefined;
    let assignment: SessionAssignment | null = null;
    const rule = assignmentRule(study, link);
    const ranking = body.assignmentRanking ?? [];
    // A complete ranking of the study's options: the participant gets the middle one. Anything else
    // (no rule, an old page that never asked, a variant switched off meanwhile) falls back to the usual assignment.
    const ranked = rule && ranking.length === rule.options.length && new Set(ranking).size === ranking.length ? ranking.map((id) => rule.options.find((o) => o.variantId === id)) : null;
    if (preview && body.variantId) {
      variant = db.prepare('SELECT * FROM variants WHERE id = ? AND study_id = ?').get(body.variantId, studyId) as Row | undefined;
      if (!variant) throw new HttpError(400, 'Unknown variant');
    } else if (link.variant_id) {
      variant = db.prepare('SELECT * FROM variants WHERE id = ?').get(link.variant_id as string) as Row | undefined;
    } else if (rule && ranked && ranked.every(Boolean)) {
      const order = ranked as AssignmentRule['options'];
      const chosen = middleOf(order);
      variant = db.prepare('SELECT * FROM variants WHERE id = ?').get(chosen.variantId) as Row | undefined;
      assignment = { kind: 'rank_middle', ranking: order, chosenVariantId: chosen.variantId };
    } else {
      const variants = activeVariants(studyId);
      const counts: Record<string, number> = {};
      for (const v of variants) counts[v.id] = countedSessions('variant_id = ?', v.id);
      const chosen = pickVariant(variants, counts);
      if (chosen) variant = db.prepare('SELECT * FROM variants WHERE id = ?').get(chosen.id) as Row;
      else if (preview) variant = db.prepare('SELECT * FROM variants WHERE study_id = ? ORDER BY created_at LIMIT 1').get(studyId) as Row | undefined;
    }
    if (!variant) throw new HttpError(409, 'This study has no variant to run', { reason: 'inactive' });

    const pr = db.prepare('SELECT protocol FROM protocols WHERE id = ?').get(variant.protocol_id as string) as Row | undefined;
    if (!pr) throw new HttpError(409, 'This study has no protocol');
    const protocol = parseProtocol(pr.protocol);
    // Desktop-only study on what is clearly a phone: refused before anything is stored (owner previews only get a warning in the browser).
    if (!preview && protocol.requirements?.desktopOnly && clearlyPhone(body.device)) throw new HttpError(409, DESKTOP_REQUIRED_MESSAGE, { reason: 'desktop_required' });
    // Consent form: validate participant info (age gate included) before anything is stored.
    const form = checkConsentSubmission(studyId, body.consent, body.participantInfo, { ageGate: protocol.consent.ageGate });
    // Age gate, enforced here and not only in the browser: with the gate on, a session needs either an
    // age that passed the form's check or the explicit confirmation — with or without a consent form,
    // and also when the form's age field is optional and was left blank.
    if (protocol.consent.ageGate && !(form.record.ageConfirmed ?? body.consent.ageConfirmed)) {
      throw new HttpError(400, 'Please confirm that you are old enough to take part.', { reason: 'age_not_confirmed', fields: { ageConfirm: 'Please confirm your age to continue.' } });
    }
    const consentRecord = { ...body.consent, ...form.record, acceptedAt: body.consent.acceptedAt || Date.now() };
    const steps = resolveStepOrder(protocol.steps, protocol.randomizeTasks);

    const { appUrl, appInstrumented } = sessionApp(variant);

    let code = participantCode();
    for (let i = 0; i < 20 && db.prepare('SELECT 1 FROM sessions WHERE study_id = ? AND participant_code = ?').get(studyId, code); i++) {
      code = participantCode();
    }
    const id = newId('ses');
    const secret = crypto.randomBytes(24).toString('base64url');
    db.prepare(
      `INSERT INTO sessions (id, study_id, variant_id, link_id, secret, participant_code, status, consent, device, url_params,
         step_order, steps, protocol_snapshot, preview, created_at, participant_info, assignment, moderated)
       VALUES (?, ?, ?, ?, ?, ?, 'consented', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, studyId, variant.id as string, link.id as string, secret, code,
      json.str(consentRecord),
      json.str(body.device), json.str(body.urlParams), json.str(steps.map((s) => s.id)), json.str(steps), json.str(protocol),
      preview ? 1 : 0, Date.now(), form.info ? json.str(form.info) : null, assignment ? json.str(assignment) : null, link.mode === 'moderated' ? 1 : 0,
    );
    const response: StartSessionResponse = {
      session: sessionFromRow(db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Row),
      secret,
      variant: { id: variant.id as string, name: variant.name as string },
      protocol,
      steps,
      appUrl,
      appInstrumented,
      redirectUrl: preview ? null : ((link.redirect_url as string | null) ?? null),
      ...(link.mode === 'moderated' ? { moderated: true } : {}),
    };
    return response;
  });
  res.status(201).json(result);
});

// ── session-scoped calls ─────────────────────────────────────────────────────

const isEnded = (row: Row) => row.status === 'completed' || row.status === 'abandoned';

/**
 * The session behind a participant call. A withdrawn session refuses everything with 410 (permanent:
 * clients stop retrying). An ended one (completed / abandoned) is refused with 409 unless the call is
 * `allowEnded` (idempotent begin / complete) or a `lateUpload` (events and recording chunks), which is
 * accepted for a short grace window after the end and refused with 410 afterwards.
 */
function sessionFor(req: Request, opts: { allowEnded?: boolean; lateUpload?: boolean } = {}) {
  const row = assertParticipant(req, String(req.params.sid));
  if (row.status === 'withdrawn') throw new HttpError(410, 'This session was withdrawn', { reason: 'withdrawn' });
  if (isEnded(row)) {
    if (opts.lateUpload) {
      if (Date.now() - Number(row.ended_at ?? 0) > lateUploadGraceMs()) throw new HttpError(410, 'This session has ended', { reason: 'ended', status: row.status });
    } else if (!opts.allowEnded) throw new HttpError(409, 'This session has ended', { reason: 'ended', status: row.status });
  }
  return row;
}

participantRouter.post('/sessions/:sid/begin', (req, res) => {
  const row = sessionFor(req, { allowEnded: true });
  if (row.started_at != null) return void res.json({ startedAt: Number(row.started_at) });
  if (isEnded(row)) throw new HttpError(409, 'This session has ended', { reason: 'ended', status: row.status });
  const startedAt = Date.now();
  db.prepare("UPDATE sessions SET status = 'in_progress', started_at = ? WHERE id = ? AND started_at IS NULL").run(startedAt, row.id as string);
  res.json({ startedAt });
});

// ── resume (reload / reopened tab) ───────────────────────────────────────────

function sessionApp(variant: Row | undefined): { appUrl: string | null; appInstrumented: boolean } {
  const app = variant?.app_id ? (db.prepare('SELECT * FROM apps WHERE id = ?').get(variant.app_id as string) as Row | undefined) : undefined;
  return {
    appUrl: app && app.status === 'ready' && app.url ? withAppParams(String(app.url), String(variant?.app_params ?? '')) : null,
    appInstrumented: Boolean(app?.instrumented),
  };
}

/** Where a session stands, from what the server has stored (events, answers, task results, files). */
export function sessionProgress(row: Row, steps: Step[], now = Date.now()): SessionProgress {
  const id = row.id as string;
  const agg = db.prepare('SELECT MAX(seq) AS seq, MAX(at) AS at FROM events WHERE session_id = ?').get(id) as { seq: number | null; at: number | null };
  // Event times are the client's wall clock: never trust one from the future.
  const lastEventAt = agg.at != null ? Math.min(Number(agg.at), now) : null;
  const lastActivityAt = Math.max(Number(row.created_at ?? 0), Number(row.started_at ?? 0), Math.min(Number(row.voice_last_seen_at ?? 0), now), lastEventAt ?? 0);

  // The runner logs step.enter for every step it enters: the latest one is where the participant was.
  const enter = db.prepare("SELECT data FROM events WHERE session_id = ? AND kind = 'step.enter' ORDER BY seq DESC LIMIT 1").get(id) as { data: string } | undefined;
  const raw = Number(json.parse<{ index?: unknown }>(enter?.data, {}).index);
  const stepIndex = enter && Number.isInteger(raw) ? Math.max(-1, Math.min(steps.length, raw)) : -1;
  const step = stepIndex >= 0 && stepIndex < steps.length ? steps[stepIndex] : null;

  const answers = (db.prepare('SELECT * FROM answers WHERE session_id = ? ORDER BY at').all(id) as Row[]).map((a) => ({
    stepId: String(a.step_id),
    questionId: String(a.question_id),
    ...(a.text != null ? { text: String(a.text) } : {}),
    ...(a.value != null ? { value: Number(a.value) } : {}),
    ...(a.choices ? { choices: json.parse<string[]>(a.choices, []) } : {}),
    ...(a.declined ? { declined: true } : {}),
    source: String(a.source) as 'voice' | 'screen' | 'text',
  }));
  const taskResults = (db.prepare('SELECT step_id, outcome, source, started_at, ended_at FROM task_results WHERE session_id = ?').all(id) as Row[]).map((r) => ({
    stepId: String(r.step_id),
    outcome: String(r.outcome) as SessionProgress['taskResults'][number]['outcome'],
    source: String(r.source) as SessionProgress['taskResults'][number]['source'],
    startedAt: Number(r.started_at),
    endedAt: Number(r.ended_at),
  }));

  let currentTask: SessionProgress['currentTask'] = null;
  let skippedQuestionIds: string[] = [];
  if (step) {
    if (step.type === 'task' && !taskResults.some((r) => r.stepId === step.id)) {
      const ts = db.prepare("SELECT data, at FROM events WHERE session_id = ? AND kind = 'task.start' AND step_id = ? ORDER BY seq DESC LIMIT 1").get(id, step.id) as { data: string; at: number } | undefined;
      if (ts) {
        const startedAt = Number(json.parse<{ startedAt?: unknown }>(ts.data, {}).startedAt) || Number(ts.at);
        // Time the participant had the session paused during this task is not task time either.
        const pauses = db.prepare("SELECT data FROM events WHERE session_id = ? AND kind = 'session.resumed_from_pause' AND step_id = ? AND at >= ?").all(id, step.id, Math.round(startedAt)) as { data: string }[];
        const pausedMs = pauses.reduce((n, p) => n + Math.max(0, Number(json.parse<{ pausedMs?: unknown }>(p.data, {}).pausedMs) || 0), 0);
        // Time on the task up to the last sign of life; the time the page was gone does not count.
        currentTask = { stepId: step.id, startedAt, activeMs: Math.max(0, (lastEventAt ?? startedAt) - startedAt - pausedMs) };
      }
    }
    const obs = db.prepare("SELECT data FROM events WHERE session_id = ? AND kind = 'observation' AND step_id = ?").all(id, step.id) as { data: string }[];
    skippedQuestionIds = [
      ...new Set(
        obs
          .map((o) => json.parse<{ kind?: string; questionId?: unknown }>(o.data, {}))
          .filter((d) => d.kind === 'question_skipped' && typeof d.questionId === 'string')
          .map((d) => d.questionId as string),
      ),
    ];
  }
  // Observation checklist hits already logged (any step): the resumed page does not log them again.
  const observed = new Map<string, { id: string; stepId: string }>();
  for (const o of db.prepare(`SELECT step_id, data FROM events WHERE session_id = ? AND kind = 'observation' AND data LIKE '%"kind":"checklist"%'`).all(id) as { step_id: string | null; data: string }[]) {
    const d = json.parse<{ kind?: unknown; id?: unknown; stepId?: unknown }>(o.data, {});
    const stepId = typeof d.stepId === 'string' ? d.stepId : o.step_id;
    if (d.kind === 'checklist' && typeof d.id === 'string' && stepId) observed.set(`${d.id}::${stepId}`, { id: d.id, stepId });
  }

  const dir = paths.session(id);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const rrwebSeqs = files.map((f) => /^rrweb-(\d+)\.json$/.exec(f)).filter(Boolean).map((m) => Number(m![1]));
  const tracks = new Set(files.map((f) => /^audio-([a-z0-9_]+)-\d+\.webm$/.exec(f)?.[1]).filter(Boolean));
  let audioTrack = 'mixed';
  for (let n = 1; tracks.has(audioTrack) && n < 100; n++) audioTrack = `mixed_r${n}`;
  const resumed = db.prepare("SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND kind = 'session.resumed'").get(id) as { n: number };

  return {
    stepIndex,
    completedStepIds: steps.slice(0, Math.max(0, stepIndex)).map((s) => s.id),
    answers,
    taskResults,
    currentTask,
    skippedQuestionIds,
    lastActivityAt,
    nextEventSeq: agg.seq == null ? 1 : Number(agg.seq) + 1 + RESUME_SEQ_GAP,
    nextRrwebSeq: (rrwebSeqs.length ? Math.max(...rrwebSeqs) : 0) + 1,
    audioTrack,
    resumeCount: Number(resumed.n),
    ...(observed.size ? { observed: [...observed.values()] } : {}),
  };
}

/** The session's continue link, while it is valid (created by the researcher; see analytics routes). */
function liveResumeLink(sessionId: string): boolean {
  const r = db.prepare('SELECT expires_at FROM session_resume_links WHERE session_id = ?').get(sessionId) as Row | undefined;
  return Boolean(r && Number(r.expires_at) > Date.now());
}

// A continue link (`/s/<link>?resume=<token>`) is exchanged for the session's id and secret, which the
// page then keeps exactly as if this browser had started the session. Reusable until it expires or is
// turned off; ended and withdrawn sessions are refused.
participantRouter.get('/resume-links/:token', rateLimit({ windowMs: 60_000, max: 30 }), (req, res) => {
  const r = db.prepare('SELECT session_id, expires_at FROM session_resume_links WHERE token = ?').get(String(req.params.token)) as Row | undefined;
  const row = r && Number(r.expires_at) > Date.now() ? (db.prepare('SELECT * FROM sessions WHERE id = ?').get(String(r.session_id)) as Row | undefined) : undefined;
  if (!row || row.status === 'withdrawn' || isEnded(row)) throw new HttpError(404, 'This link is no longer available', { reason: 'resume_link_invalid' });
  const link = row.link_id ? (db.prepare('SELECT token FROM links WHERE id = ?').get(String(row.link_id)) as Row | undefined) : undefined;
  if (!link) throw new HttpError(404, 'This link is no longer available', { reason: 'resume_link_invalid' });
  res.json({ sessionId: String(row.id), secret: String(row.secret), linkToken: String(link.token) });
});

// Read-only and repeatable: the client logs `session.resumed` itself once the participant continues.
participantRouter.get('/sessions/:sid/resume', (req, res) => {
  const row = sessionFor(req); // 410 withdrawn, 409 ended: those are never resumed
  const protocol = sessionProtocolFromRow(row);
  const steps = json.parse<Step[]>(row.steps, []);
  if (!protocol || !steps.length) throw new HttpError(409, 'This session cannot be continued', { reason: 'not_resumable' });
  const now = Date.now();
  const progress = sessionProgress(row, steps, now);
  if (now - progress.lastActivityAt > resumeWindowMs() && !liveResumeLink(String(row.id))) throw new HttpError(409, 'This session has been inactive for too long to continue', { reason: 'expired' });
  const variant = db.prepare('SELECT * FROM variants WHERE id = ?').get(row.variant_id as string) as Row | undefined;
  const link = row.link_id ? (db.prepare('SELECT redirect_url FROM links WHERE id = ?').get(row.link_id as string) as Row | undefined) : undefined;
  const out: ResumeSessionResponse = {
    session: sessionFromRow(row),
    variant: { id: String(row.variant_id), name: String(variant?.name ?? '') },
    protocol,
    steps,
    ...sessionApp(variant),
    redirectUrl: row.preview ? null : ((link?.redirect_url as string | null) ?? null),
    ...(row.moderated ? { moderated: true } : {}),
    now,
    startedAt: row.started_at != null ? Number(row.started_at) : null,
    progress,
  };
  res.json(out);
});

// Events
const EventSchema = z.object({
  seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  kind: z.string().min(1).max(64),
  t: z.number(),
  at: z.number(),
  stepId: z.string().max(100).nullish(),
  data: z.record(z.string(), z.unknown()).default({}),
});
const EventsBody = z.object({ events: z.array(z.unknown()).max(MAX_EVENTS_PER_BATCH) });

const TaskEndData = z.object({
  stepId: z.string().max(100).optional(),
  outcome: z.enum(['success', 'partial', 'failure', 'abandoned', 'timeout']),
  // 'researcher' is reserved for overrides made through the researcher API: a participant client must
  // never be able to mark its own result as a researcher decision (which is also protected from updates).
  source: z.enum(['rule', 'ai', 'participant']).catch('ai'),
  startedAt: z.number(),
  endedAt: z.number(),
  durationMs: z.number().min(0),
  evidence: z.string().max(4000).optional(),
});
const AnswerData = z.object({
  stepId: z.string().max(100).optional(),
  questionId: z.string().min(1).max(100),
  text: z.string().max(20_000).optional(),
  value: z.number().optional(),
  choices: z.array(z.string().max(1000)).max(100).optional(),
  declined: z.boolean().optional(),
  /** Standard instruments: which wording (language + source) was presented. */
  wording: z.string().max(300).optional(),
  source: z.enum(['voice', 'screen', 'text']).default('screen'),
  at: z.number().optional(),
});

/** Insert a batch of events for a session and apply derived side effects. Returns the number of newly stored events. */
export function ingestEvents(sessionId: string, rawEvents: unknown[]): { accepted: number; rejected: number } {
  let accepted = 0;
  let rejected = 0;
  let completedByEvent = false;
  // Event storage budget: bytes already stored for this session (read once, then tracked in memory).
  let usedBytes = eventBytes.get(sessionId) ?? -1;
  if (usedBytes < 0) {
    if (eventBytes.size > 5000) eventBytes.clear(); // bounded cache; totals are re-read from the database on demand
    usedBytes = Number((db.prepare('SELECT COALESCE(SUM(LENGTH(data)), 0) AS n FROM events WHERE session_id = ?').get(sessionId) as { n: number }).n);
    eventBytes.set(sessionId, usedBytes);
  }
  const budget = maxSessionEventBytes();
  // Human-moderated session: the moderator records task outcomes from the console (through the participant's
  // page). They are stored as the researcher's decision and stay editable for the rest of the session.
  const moderated = Boolean((db.prepare('SELECT moderated FROM sessions WHERE id = ?').get(sessionId) as Row | undefined)?.moderated);
  tx(() => {
    let nextSeq: number | null = null;
    const insert = db.prepare('INSERT OR IGNORE INTO events (session_id, seq, kind, t, at, step_id, data) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const upsertTask = db.prepare(
      `INSERT INTO task_results (session_id, step_id, outcome, source, started_at, ended_at, duration_ms, evidence)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (session_id, step_id) DO UPDATE SET outcome = excluded.outcome, source = excluded.source,
         started_at = excluded.started_at, ended_at = excluded.ended_at, duration_ms = excluded.duration_ms, evidence = excluded.evidence
       WHERE task_results.source != 'researcher' OR ?`,
    );
    const upsertAnswer = db.prepare(
      `INSERT INTO answers (session_id, step_id, question_id, text, value, choices, source, at, declined, wording) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (session_id, step_id, question_id) DO UPDATE SET text = excluded.text, value = excluded.value,
         choices = excluded.choices, source = excluded.source, at = excluded.at, declined = excluded.declined, wording = excluded.wording`,
    );
    for (const raw of rawEvents) {
      const p = EventSchema.safeParse(raw);
      if (!p.success) {
        rejected++;
        continue;
      }
      const e = p.data;
      const data = JSON.stringify(e.data);
      if (data.length > MAX_EVENT_DATA_BYTES || usedBytes + data.length > budget) {
        rejected++;
        continue;
      }
      let seq = e.seq;
      if (seq === undefined) {
        if (nextSeq === null) {
          const r = db.prepare('SELECT MAX(seq) AS m FROM events WHERE session_id = ?').get(sessionId) as { m: number | null };
          nextSeq = (r.m ?? -1) + 1;
        }
        seq = nextSeq++;
      }
      const stepId = e.stepId ?? null;
      const changed = Number(insert.run(sessionId, seq, e.kind, Math.round(e.t), Math.round(e.at), stepId, data).changes);
      if (!changed) continue; // duplicate (session_id, seq): already processed
      accepted++;
      usedBytes += data.length;

      if (e.kind === 'task.end') {
        const d = TaskEndData.safeParse(e.data);
        const sid = stepId ?? (d.success ? d.data.stepId : undefined);
        if (d.success && sid) {
          const x = d.data;
          const source = moderated && e.data.by === 'moderator' ? 'researcher' : x.source;
          upsertTask.run(sessionId, sid, x.outcome, source, Math.round(x.startedAt), Math.round(x.endedAt), Math.round(x.durationMs), x.evidence ?? null, moderated ? 1 : 0);
          refreshCompletionScore(sessionId, sid);
        }
      } else if (e.kind === 'task.assist') {
        // normally precedes task.end; a late one (same batch race) still updates the score
        if (stepId) refreshCompletionScore(sessionId, stepId);
      } else if (e.kind === 'task.resume') {
        // "Back to task" after an accidental "I'm done": the outcome is recorded again when the task ends.
        // (A researcher's override is never undone by participant events.)
        if (stepId) db.prepare("DELETE FROM task_results WHERE session_id = ? AND step_id = ? AND (source != 'researcher' OR ?)").run(sessionId, stepId, moderated ? 1 : 0);
      } else if (e.kind === 'answer') {
        const d = AnswerData.safeParse(e.data);
        const sid = stepId ?? (d.success ? d.data.stepId : undefined);
        if (d.success && sid) {
          const x = d.data;
          upsertAnswer.run(sessionId, sid, x.questionId, x.text ?? null, x.value ?? null, x.choices ? json.str(x.choices) : null, x.source, Math.round(x.at ?? e.at), x.declined ? 1 : 0, x.wording ?? null);
        }
      } else if (e.kind === 'eyetracking.calibrated') {
        const err = Number(e.data.errorPx);
        if (Number.isFinite(err)) db.prepare('UPDATE sessions SET gaze_error_px = ? WHERE id = ?').run(err, sessionId);
      } else if (e.kind === 'eyetracking.disabled') {
        // Agreed to, but not used (poor calibration, skipped, unavailable): the consent record says so, and
        // a calibration error measured before that no longer describes any recorded gaze.
        const row = db.prepare('SELECT consent FROM sessions WHERE id = ?').get(sessionId) as Row | undefined;
        const consent = json.parse<Record<string, unknown> | null>(row?.consent, null);
        if (consent) db.prepare('UPDATE sessions SET consent = ?, gaze_error_px = NULL WHERE id = ?').run(json.str({ ...consent, eyeTrackingEffective: false }), sessionId);
      } else if (e.kind === 'session.end') {
        // "Finish early" (the /complete call carries it too; this covers a completion call that got lost).
        if (e.data.endedEarly === true) db.prepare('UPDATE sessions SET ended_early = 1 WHERE id = ?').run(sessionId);
        // The session reached its end in the browser. The page reports completion separately, after its last
        // uploads, and that call is lost when the tab is closed right after the goodbye: the event is enough.
        if (e.data.status === 'completed') {
          const done = db.prepare("UPDATE sessions SET status = 'completed', ended_at = ? WHERE id = ? AND status NOT IN ('completed', 'abandoned', 'withdrawn')").run(Math.round(e.at), sessionId);
          if (Number(done.changes)) completedByEvent = true;
        }
      }
    }
  });
  eventBytes.set(sessionId, usedBytes); // only reached when the transaction committed
  if (completedByEvent) recordSessionUsage(sessionId); // billing: once per session (idempotent), as in /complete
  return { accepted, rejected };
}

const eventBytes = new Map<string, number>();

participantRouter.post('/sessions/:sid/events', (req, res) => {
  const row = sessionFor(req, { lateUpload: true });
  const body = parse(EventsBody, req.body);
  const { accepted, rejected } = ingestEvents(row.id as string, body.events);
  touchVoice(row.id as string);
  res.json({ ok: true, accepted, rejected });
});

// rrweb chunks
const seqParam = (req: Request) => {
  const n = Number(req.query.seq);
  if (!Number.isInteger(n) || n < 0 || n > 999_999) throw new HttpError(400, 'seq must be an integer between 0 and 999999');
  return String(n).padStart(6, '0');
};

const sessionFileBytes = new Map<string, number>();

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function writeSessionFile(sessionId: string, name: string, data: string | Buffer) {
  const dir = paths.session(sessionId);
  const file = path.join(dir, name);
  // Storage budget: bytes already stored for this session (counted once from disk, then tracked here).
  let used = sessionFileBytes.get(sessionId);
  if (used === undefined) {
    if (sessionFileBytes.size > 5000) sessionFileBytes.clear();
    used = fs.existsSync(dir) ? fs.readdirSync(dir).reduce((n, f) => n + fileSize(path.join(dir, f)), 0) : 0;
  }
  const next = used - fileSize(file) + (typeof data === 'string' ? Buffer.byteLength(data) : data.length); // a retried chunk replaces itself
  if (next > maxSessionFileBytes()) throw new HttpError(413, 'This session has reached its recording storage limit');
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
  sessionFileBytes.set(sessionId, next);
}

participantRouter.post('/sessions/:sid/rrweb', (req, res) => {
  const row = sessionFor(req, { lateUpload: true });
  const consent = json.parse<{ screen?: boolean } | null>(row.consent, null);
  // Same rule as audio: both the participant's choice and the protocol's setting must allow it.
  if ((consent && consent.screen === false) || sessionProtocolFromRow(row)?.consent.recordScreen === false) throw new HttpError(403, 'Screen recording was not consented');
  const seq = seqParam(req);
  const body = parse(z.object({ events: z.array(z.unknown()).max(50_000) }), req.body);
  writeSessionFile(row.id as string, `rrweb-${seq}.json`, JSON.stringify(body.events));
  res.json({ ok: true });
});

// audio chunks
participantRouter.post(
  '/sessions/:sid/audio',
  express.raw({ type: ['audio/*', 'video/webm', 'application/octet-stream'], limit: '20mb' }),
  (req, res) => {
    const row = sessionFor(req, { lateUpload: true });
    const track = String(req.query.track ?? 'mixed');
    // A recording that starts again after a resume is a separate file: mixed_r1, mixed_r2, …
    if (!/^(mixed|mic)(_r[1-9]\d?)?$/.test(track)) throw new HttpError(400, 'track must be mixed or mic');
    const seq = seqParam(req);
    const consent = json.parse<{ audio?: boolean } | null>(row.consent, null);
    const snapshot = sessionProtocolFromRow(row);
    if ((consent && consent.audio === false) || snapshot?.consent.storeAudio === false) throw new HttpError(403, 'Audio storage is disabled for this session');
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'Expected a raw audio/webm body');
    writeSessionFile(row.id as string, `audio-${track}-${seq}.webm`, req.body);
    res.json({ ok: true, bytes: req.body.length });
  },
);

// realtime token
const tokenCounts = new Map<string, number>();

function primaryLanguage(lang: string | undefined): string {
  const l = (lang || 'en').trim().toLowerCase().split(/[-_]/)[0];
  return /^[a-z]{2,3}$/.test(l) ? l : 'en';
}

/** Realtime input-transcription settings for a session language. */
export function transcriptionConfig(lang: string | undefined): { model: string; language: string; prompt: string } {
  const language = primaryLanguage(lang);
  const name = languageName(language);
  return {
    model: config.transcribeModel,
    language,
    prompt: `A usability-test participant thinking aloud in ${name} while using a website. Transcribe only clearly spoken ${name} words; leave background noise untranscribed.`,
  };
}

const OPENAI_REALTIME = 'https://api.openai.com/v1';

export interface RealtimeTarget {
  provider: RealtimeProvider;
  base: string;
  publicUrl: string;
  key: string;
  selfHosted: boolean;
}

/**
 * The realtime backends this server can moderate with: the configured one (REALTIME_BASE_URL, or
 * OpenAI when unset) is the default; OpenAI is also offered next to a self-hosted server when an
 * OPENAI_API_KEY is set, so owners can compare the two in previews.
 */
export function realtimeTargets(c: Pick<typeof config, 'realtimeBaseUrl' | 'realtimePublicUrl' | 'realtimeKey' | 'openaiKey'> = config): { default: RealtimeTarget | null; all: RealtimeTarget[] } {
  const selfHosted = !c.realtimeBaseUrl.startsWith('https://api.openai.com');
  const all: RealtimeTarget[] = [];
  if (selfHosted) all.push({ provider: 'openrealtime', base: c.realtimeBaseUrl, publicUrl: c.realtimePublicUrl, key: c.realtimeKey, selfHosted: true });
  const openaiKey = selfHosted ? c.openaiKey : c.realtimeKey;
  if (openaiKey) all.push({ provider: 'openai', base: OPENAI_REALTIME, publicUrl: OPENAI_REALTIME, key: openaiKey, selfHosted: false });
  return { default: all[0] ?? null, all };
}

participantRouter.post('/sessions/:sid/realtime-token', async (req, res) => {
  const row = sessionFor(req);
  const { provider: wantedProvider } = parse(z.object({ provider: z.enum(REALTIME_PROVIDERS).optional() }), req.body ?? {});
  const targets = realtimeTargets();
  // Only the owner's preview may pick the backend; real participants always get the default.
  // A human-moderated session only wants its speech transcribed: that is done by the self-hosted server's
  // own speech-to-text (the page never asks for a response, so no language model runs). Never OpenAI.
  const target = row.moderated ? targets.all.find((t) => t.selfHosted) : row.preview && wantedProvider ? targets.all.find((t) => t.provider === wantedProvider) : targets.default;
  if (!target) {
    if (row.moderated) throw new HttpError(503, 'Live transcription is not available on this server (no self-hosted speech server)');
    if (wantedProvider && row.preview) throw new HttpError(400, `This server has no ${wantedProvider === 'openai' ? 'OpenAI API key' : 'self-hosted realtime server'} configured`);
    throw new HttpError(503, 'Voice moderation is not configured on this server (missing OPENAI_API_KEY)');
  }
  const selfHosted = target.selfHosted;
  const sessionId = row.id as string;
  // Billing: a real session may only start voice while the owner's plan allows it. Checked on the
  // first connection and when a participant comes back after the idle sweep billed the earlier stretch
  // (that mint opens a new billed segment). A reconnect inside a running stretch is not checked: a
  // conversation in progress is never cut off, and its minutes are billed when it ends.
  if (!row.preview && !voiceSegmentOpen(sessionId)) {
    const owner = db.prepare('SELECT owner_id FROM studies WHERE id = ?').get(row.study_id as string) as Row | undefined;
    if (owner && !entitlement(String(owner.owner_id)).canRunSessions) throw new HttpError(409, UNAVAILABLE_MESSAGES.unavailable, { reason: 'unavailable' });
  }
  const used = tokenCounts.get(sessionId) ?? 0;
  if (used >= MAX_TOKENS_PER_SESSION * (row.preview ? 4 : 1)) throw new HttpError(429, 'Too many voice connections for this session');
  tokenCounts.set(sessionId, used + 1);

  const protocol = sessionProtocolFromRow(row) ?? protocolForVariant(row.variant_id as string, row.study_id as string).protocol;
  const wanted = protocol?.moderation.voice;
  const voice = wanted && (REALTIME_VOICES as readonly string[]).includes(wanted) ? wanted : config.realtimeVoice;
  const model = config.realtimeModel;
  // Input transcription is pinned to the session language (plus a short context prompt): without it,
  // background noise gets "transcribed" as fragments in other languages.
  const transcription = transcriptionConfig(protocol?.moderation.language);
  const session = {
    type: 'realtime',
    model,
    audio: {
      input: {
        transcription,
        noise_reduction: { type: 'near_field' },
        turn_detection: { type: 'semantic_vad', eagerness: 'low', create_response: false, interrupt_response: true },
      },
      output: { voice },
    },
  };

  const mint = async (withReasoning: boolean) =>
    fetch(`${target.base}/realtime/client_secrets`, {
      method: 'POST',
        // X-ORT-Owner: the self-hosted server caps concurrent voice sessions per owner, so the tokens of one
      // study session share one cap. Not sent to OpenAI.
      headers: { ...(target.key ? { Authorization: `Bearer ${target.key}` } : {}), ...(selfHosted ? { 'X-ORT-Owner': sessionId } : {}), 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: withReasoning ? { ...session, reasoning: { effort: config.realtimeEffort } } : session }),
      signal: AbortSignal.timeout(15_000),
    });

  let r: Response;
  try {
    r = await mint(Boolean(config.realtimeEffort));
    // Older/other realtime models reject `reasoning` — retry without it.
    if (r.status === 400 && config.realtimeEffort) {
      const text = await r.text();
      if (/reasoning/i.test(text)) r = await mint(false);
      else throw new HttpError(502, 'Could not start the voice session', { upstream: text.slice(0, 500) });
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(503, 'Voice service is unreachable right now');
  }
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    console.error(`[realtime-token] ${target.provider} upstream error`, r.status, text.slice(0, 500));
    throw new HttpError(r.status === 429 ? 503 : 502, 'Could not start the voice session', { upstreamStatus: r.status });
  }
  const j = (await r.json()) as { value?: string; expires_at?: number; client_secret?: { value?: string; expires_at?: number } };
  const value = j.value ?? j.client_secret?.value;
  if (!value) throw new HttpError(502, 'Voice service returned no key');
  const out: RealtimeTokenResponse = {
    value,
    expiresAt: Number(j.expires_at ?? j.client_secret?.expires_at ?? 0),
    model,
    voice,
    transcription,
    callsUrl: `${target.publicUrl}/realtime/calls`,
    provider: target.provider,
    ...(row.preview ? { providers: targets.all.map((t) => t.provider) } : {}),
    ...(selfHosted && config.realtimeIceServers.length ? { iceServers: config.realtimeIceServers.map((urls) => ({ urls })) } : {}),
    // Self-hosted servers (OpenRealtime) also speak the Realtime WebSocket protocol, which passes
    // through HTTP tunnels where WebRTC's UDP media can't (symmetric NAT, mobile carriers).
    ...(selfHosted
      ? {
          transport: config.realtimeTransport,
          ...(config.realtimeTransport !== 'webrtc' ? { wsUrl: `${target.publicUrl.replace(/^http/, 'ws')}/realtime` } : {}),
        }
      : {}),
  };
  markVoiceStarted(sessionId);
  res.json(out);
});

// Human-moderated sessions: the page reports its state and picks up the moderator's commands (about every 1.5 s).
const SyncBody = z.object({ state: z.record(z.string(), z.unknown()), ack: z.number().int().min(0).default(0) });

participantRouter.post('/sessions/:sid/sync', (req, res) => {
  const row = sessionFor(req, { allowEnded: true });
  const body = parse(SyncBody, req.body);
  if (JSON.stringify(body.state).length > 64_000) throw new HttpError(413, 'State too large');
  const id = row.id as string;
  setLiveState(id, body.state as unknown as ModeratedLiveState);
  res.json({ commands: isEnded(row) ? [] : takeCommands(id, body.ack) });
});

// complete / withdraw
participantRouter.post('/sessions/:sid/complete', (req, res) => {
  const row = sessionFor(req, { allowEnded: true });
  // `endedEarly`: the participant chose "Finish early" — a completed session whose remaining steps were not done.
  const { status, endedEarly } = parse(z.object({ status: z.enum(['completed', 'abandoned']).default('completed'), endedEarly: z.boolean().optional() }), req.body ?? {});
  if (row.status !== 'completed' && row.status !== 'abandoned') {
    db.prepare('UPDATE sessions SET status = ?, ended_at = ?, ended_early = ? WHERE id = ?').run(status, Date.now(), status === 'completed' && endedEarly ? 1 : 0, row.id as string);
  } else if (row.status === 'abandoned' && status === 'completed') {
    db.prepare("UPDATE sessions SET status = 'completed', ended_early = ? WHERE id = ?").run(endedEarly ? 1 : 0, row.id as string);
  }
  tokenCounts.delete(row.id as string);
  recordSessionUsage(row.id as string); // billing: once per session (idempotent)
  const link = row.link_id ? (db.prepare('SELECT redirect_url FROM links WHERE id = ?').get(row.link_id as string) as Row | undefined) : undefined;
  res.json({ ok: true, redirectUrl: row.preview ? null : ((link?.redirect_url as string | null) ?? null) });
});

/** Delete everything captured in a session except the bare session record (status → withdrawn). */
export function withdrawSession(sessionId: string) {
  tx(() => {
    for (const t of ['events', 'answers', 'task_results', 'notes']) db.prepare(`DELETE FROM ${t} WHERE session_id = ?`).run(sessionId);
    // Participant info and a typed signature name are personal data too: delete them with everything else.
    const row = db.prepare('SELECT consent FROM sessions WHERE id = ?').get(sessionId) as Row | undefined;
    const consent = json.parse<Record<string, unknown> | null>(row?.consent, null);
    if (consent?.signature && typeof consent.signature === 'object') delete (consent.signature as Record<string, unknown>).name;
    db.prepare(
      "UPDATE sessions SET status = 'withdrawn', ended_at = COALESCE(ended_at, ?), device = NULL, gaze_error_px = NULL, participant_info = NULL, consent = ? WHERE id = ?",
    ).run(Date.now(), consent ? json.str(consent) : null, sessionId);
  });
  fs.rmSync(paths.session(sessionId), { recursive: true, force: true });
  tokenCounts.delete(sessionId);
  sessionFileBytes.delete(sessionId);
  eventBytes.delete(sessionId);
}

participantRouter.post('/sessions/:sid/withdraw', (req, res) => {
  const row = assertParticipant(req, String(req.params.sid));
  withdrawSession(row.id as string);
  recordSessionUsage(row.id as string); // voice already used is billed; the usage row holds no participant data
  const link = row.link_id ? (db.prepare('SELECT redirect_url FROM links WHERE id = ?').get(row.link_id as string) as Row | undefined) : undefined;
  res.json({ ok: true, redirectUrl: row.preview ? null : ((link?.redirect_url as string | null) ?? null) });
});

/** Merge a variant's launch query string ("flags=a:1&x=2") into the app URL. */
export function withAppParams(url: string, params: string): string {
  if (!params.trim()) return url;
  try {
    const u = new URL(url);
    for (const [k, v] of new URLSearchParams(params)) u.searchParams.set(k, v);
    return u.toString();
  } catch {
    return url;
  }
}
