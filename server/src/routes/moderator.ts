// Moderator console API (/api/m/:token): no sign-in — the study's moderator link is the credential.
// Whoever has it can see and run every session of that study (see shared types, "Human-moderated sessions").
import { Router, type Request } from 'express';
import { z } from 'zod';
import type { ElementDescriptor, EventKind, ModeratorFeedItem, ModeratorOverview, ModeratorSessionDetail, ModeratorSessionSummary, Step, TaskOutcome } from '@thinkaloud/shared';
import { db, json } from '../db.ts';
import { HttpError, parse } from '../lib/http.ts';
import { rateLimit } from '../lib/guards.ts';
import { linkUrl, sessionProtocolFromRow, sessionStepsFromRow, type Row } from '../lib/repo.ts';
import { LIVE_MS, liveState, pendingCommands, queueCommand } from '../lib/moderated.ts';

export const moderatorRouter = Router();

// A console polls about once a second; several may sit behind one address (a lab).
moderatorRouter.use(rateLimit({ windowMs: 60_000, max: Number(process.env.MODERATOR_RATE_LIMIT || 1500) }));

function studyFor(req: Request): Row {
  const token = String(req.params.token ?? '');
  const row = token.length >= 16 ? (db.prepare('SELECT * FROM studies WHERE moderator_token = ?').get(token) as Row | undefined) : undefined;
  if (!row) throw new HttpError(404, 'This moderator link is not valid any more');
  return row;
}

function sessionOf(req: Request, study: Row): Row {
  const row = db.prepare('SELECT * FROM sessions WHERE id = ? AND study_id = ?').get(String(req.params.sid), study.id as string) as Row | undefined;
  if (!row || row.status === 'withdrawn') throw new HttpError(404, 'Session not found');
  return row;
}

function summary(row: Row, variantName: string, now: number): ModeratorSessionSummary {
  const l = liveState(String(row.id));
  const ended = row.status === 'completed' || row.status === 'abandoned';
  const steps = l ? sessionStepsFromRow(row) : [];
  const i = l?.state.index ?? null;
  return {
    id: String(row.id),
    participantCode: String(row.participant_code),
    status: String(row.status) as ModeratorSessionSummary['status'],
    variantName,
    moderated: Boolean(row.moderated),
    preview: Boolean(row.preview),
    createdAt: Number(row.created_at),
    startedAt: row.started_at != null ? Number(row.started_at) : null,
    endedAt: row.ended_at != null ? Number(row.ended_at) : null,
    live: Boolean(l && !ended && now - l.at < LIVE_MS),
    lastSeenAt: l?.at ?? null,
    stepIndex: i,
    stepTitle: i == null ? null : i < 0 ? 'Introduction' : i >= steps.length ? 'Closing' : (steps[i]?.title ?? null),
  };
}

const variantNames = (studyId: string) => new Map((db.prepare('SELECT id, name FROM variants WHERE study_id = ?').all(studyId) as Row[]).map((v) => [String(v.id), String(v.name)]));

moderatorRouter.get('/:token', (req, res) => {
  const study = studyFor(req);
  const now = Date.now();
  const names = variantNames(String(study.id));
  const rows = db.prepare("SELECT * FROM sessions WHERE study_id = ? AND status != 'withdrawn' ORDER BY created_at DESC LIMIT 60").all(study.id as string) as Row[];
  const sessions = rows.map((r) => summary(r, names.get(String(r.variant_id)) ?? '', now));
  sessions.sort((a, b) => Number(b.live) - Number(a.live) || b.createdAt - a.createdAt);
  const links = db.prepare("SELECT name, token FROM links WHERE study_id = ? AND mode = 'moderated' AND active = 1 ORDER BY created_at").all(study.id as string) as Row[];
  const out: ModeratorOverview = {
    studyName: String(study.name),
    participantLinks: links.map((l) => ({ name: String(l.name), url: linkUrl(String(l.token)) })),
    sessions,
    now,
  };
  res.json(out);
});

const clip = (s: unknown, n = 90) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

function describeEl(el: Partial<ElementDescriptor> | undefined): string {
  if (!el) return 'something';
  const name = clip(el.text || el.ariaLabel || '', 60);
  const what = el.role || el.tag || 'element';
  return name ? `“${name}” (${what})` : `a ${what}`;
}

const OUTCOME: Record<TaskOutcome, string> = { success: 'completed', partial: 'partly completed', failure: 'not completed', abandoned: 'given up', timeout: 'out of time' };

function feedText(kind: EventKind, d: Record<string, unknown>): string | null {
  switch (kind) {
    case 'transcript.participant':
      return d.noise ? null : clip(d.text, 400);
    case 'app.click':
      return `Clicked ${describeEl(d.el as ElementDescriptor)}`;
    case 'app.dead_click':
      return `Clicked ${describeEl(d.el as ElementDescriptor)} — nothing happened`;
    case 'app.rage_click':
      return `Clicked repeatedly on ${describeEl(d.el as ElementDescriptor)}`;
    case 'app.navigate':
      return `Went to ${clip(d.path, 80)}`;
    case 'app.input':
      return `Typed in ${describeEl(d.el as ElementDescriptor)}`;
    case 'app.crash':
      return 'The app stopped responding';
    case 'step.enter':
      return `Step: ${clip(d.title, 80)}`;
    case 'task.start':
      return 'Task timer started';
    case 'task.end':
      return `Task ${OUTCOME[d.outcome as TaskOutcome] ?? 'ended'}`;
    case 'task.assist':
      return `Hint given (${d.level === 'direct' ? 'direct cue' : 'general'})`;
    case 'observation':
      return d.kind === 'overlay_opened' ? 'The guided tour opened' : d.kind === 'overlay_closed' ? `The guided tour closed after ${Math.round(Number(d.openMs) / 1000)} s` : d.kind === 'overlay_missing' ? 'The guided tour did not open. Ask them to press “?” at the top of the page.' : null;
    case 'session.paused':
      return 'Paused';
    case 'session.resumed_from_pause':
      return 'Resumed';
    default:
      return null;
  }
}

const FEED_KINDS: EventKind[] = ['transcript.participant', 'app.click', 'app.dead_click', 'app.rage_click', 'app.navigate', 'app.input', 'app.crash', 'step.enter', 'task.start', 'task.end', 'task.assist', 'session.paused', 'session.resumed_from_pause'];
/** Only these observations belong in the feed; the rest are the checklist and system notes. */
const FEED_OBSERVATIONS = "json_extract(data, '$.kind') IN ('overlay_opened', 'overlay_closed', 'overlay_missing')";

moderatorRouter.get('/:token/sessions/:sid', (req, res) => {
  const study = studyFor(req);
  const row = sessionOf(req, study);
  const id = String(row.id);
  const now = Date.now();
  const protocol = sessionProtocolFromRow(row);
  const steps: Step[] = sessionStepsFromRow(row);
  if (!protocol) throw new HttpError(409, 'This session has no script');
  const l = liveState(id);
  const taskResults = (db.prepare('SELECT step_id, outcome, source, duration_ms FROM task_results WHERE session_id = ?').all(id) as Row[]).map((r) => ({
    stepId: String(r.step_id),
    outcome: String(r.outcome) as TaskOutcome,
    source: String(r.source) as ModeratorSessionDetail['taskResults'][number]['source'],
    durationMs: Number(r.duration_ms),
  }));
  const obs = db.prepare("SELECT t, at, step_id, data FROM events WHERE session_id = ? AND kind = 'observation' ORDER BY seq").all(id) as Row[];
  const observed: ModeratorSessionDetail['observed'] = [];
  const notes: ModeratorSessionDetail['notes'] = [];
  for (const o of obs) {
    const d = json.parse<Record<string, unknown>>(o.data, {});
    if (d.kind === 'checklist' && typeof d.id === 'string') observed.push({ id: d.id, stepId: (o.step_id as string | null) ?? null, t: Number(o.t) });
    else if (d.kind === 'moderator_note' && typeof d.note === 'string') notes.push({ t: Number(o.t), at: Number(o.at), stepId: (o.step_id as string | null) ?? null, text: d.note });
  }
  const recent = db
    .prepare(`SELECT kind, t, at, step_id, data FROM events WHERE session_id = ? AND (kind IN (${FEED_KINDS.map(() => '?').join(',')}) OR (kind = 'observation' AND ${FEED_OBSERVATIONS})) ORDER BY seq DESC LIMIT 60`)
    .all(id, ...FEED_KINDS) as Row[];
  const feed: ModeratorFeedItem[] = [];
  for (const e of recent.reverse()) {
    const text = feedText(e.kind as EventKind, json.parse<Record<string, unknown>>(e.data, {}));
    if (text) feed.push({ t: Number(e.t), at: Number(e.at), kind: e.kind as EventKind, stepId: (e.step_id as string | null) ?? null, text });
  }
  const out: ModeratorSessionDetail = {
    session: summary(row, variantNames(String(study.id)).get(String(row.variant_id)) ?? '', now),
    protocol: { title: protocol.title, intro: row.moderated && protocol.moderatedIntro?.trim() ? protocol.moderatedIntro : protocol.intro, closing: protocol.closing, observations: protocol.observations },
    steps,
    state: l?.state ?? null,
    taskResults,
    observed,
    notes,
    feed,
    pendingCommands: pendingCommands(id),
    now,
  };
  res.json(out);
});

const OutcomeZ = z.enum(['success', 'partial', 'failure', 'abandoned', 'timeout']);
const CommandZ = z.discriminatedUnion('type', [
  z.object({ type: z.literal('next') }),
  z.object({ type: z.literal('prev') }),
  z.object({ type: z.literal('goto'), index: z.number().int().min(-1).max(1000) }),
  z.object({ type: z.literal('task_start') }),
  z.object({ type: z.literal('task_end'), outcome: OutcomeZ }),
  z.object({ type: z.literal('task_reopen') }),
  z.object({ type: z.literal('assist'), level: z.enum(['general', 'direct']), text: z.string().max(2000).optional() }),
  z.object({
    type: z.literal('answer'),
    stepId: z.string().min(1).max(100),
    questionId: z.string().min(1).max(100),
    value: z.number().optional(),
    text: z.string().max(20_000).optional(),
    choices: z.array(z.string().max(500)).max(50).optional(),
  }),
  z.object({ type: z.literal('note'), text: z.string().trim().min(1).max(4000) }),
  z.object({ type: z.literal('pause') }),
  z.object({ type: z.literal('resume') }),
  z.object({ type: z.literal('reload_app') }),
  z.object({ type: z.literal('finish') }),
]);

moderatorRouter.post('/:token/sessions/:sid/commands', (req, res) => {
  const study = studyFor(req);
  const row = sessionOf(req, study);
  if (row.status === 'completed' || row.status === 'abandoned') throw new HttpError(409, 'This session has ended', { reason: 'ended' });
  if (!row.moderated) throw new HttpError(409, 'This session is run by the AI moderator and cannot be controlled from here', { reason: 'not_moderated' });
  const { command } = parse(z.object({ command: CommandZ }), req.body);
  res.status(201).json({ ok: true, id: queueCommand(String(row.id), command) });
});
