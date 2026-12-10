// Analytics API (see docs/API.md → "Analytics").
import crypto from 'node:crypto';
import { Router, type Request } from 'express';
import { z } from 'zod';
import type { TaskOutcome } from '@thinkaloud/shared';
import { newId } from '@thinkaloud/shared';
import { db, json, tx } from '../db.ts';
import { assertChildAccess, assertStudyAccess, requireUser } from '../lib/auth.ts';
import { rateLimit } from '../lib/guards.ts';
import { HttpError, parse } from '../lib/http.ts';
import { answerFromRow, taskResultFromRow, variantFromRow, type Row } from '../lib/repo.ts';
import { refreshCompletionScore } from '../lib/taskScore.ts';
import { loadNotes, loadSession, loadSessionEvents, loadSessions, loadTaskResults, loadAnswers, noteFromRow } from './data.ts';
import { computeAnalytics, scoreSession, sessionDurationMs } from './metrics.ts';
import { audioTracks, deleteSessionFiles, hasReplay, readPoints, readReplay, sendAudio } from './media.ts';
import { computeHeatmap, type HeatKind } from './heatmap.ts';
import { latestSynthesis, runSynthesis } from './synthesis.ts';
import { exportRows, participantColumns, toCsv, type ExportTable } from './export.ts';
import { sessionObservations } from './observations.ts';

export const analyticsRouter = Router();

const flag = (v: unknown) => v === '1' || v === 'true';
const sid = (req: Request) => String(req.params.sid);

// ── Study-level ─────────────────────────────────────────────────────────────

analyticsRouter.get('/studies/:id/analytics', requireUser, (req, res) => {
  assertStudyAccess(req, String(req.params.id));
  const level = Number(req.query.level ?? 0.9);
  res.json(computeAnalytics(String(req.params.id), { includePreview: flag(req.query.includePreview), level }));
});

analyticsRouter.get('/studies/:id/sessions', requireUser, (req, res) => {
  const studyId = String(req.params.id);
  assertStudyAccess(req, studyId);
  const variants = new Map((db.prepare('SELECT * FROM variants WHERE study_id = ?').all(studyId) as Row[]).map((r) => [String(r.id), variantFromRow(r)]));
  const sessions = loadSessions(studyId, { includePreview: true, includeWithdrawn: true });
  const results = loadTaskResults(studyId);
  const answers = loadAnswers(studyId);
  const counts = new Map<string, Record<string, number>>();
  for (const r of db
    .prepare(
      `SELECT e.session_id AS sid, e.kind AS kind, COUNT(*) AS n FROM events e JOIN sessions s ON s.id = e.session_id
       WHERE s.study_id = ? AND e.kind IN ('app.rage_click','app.dead_click','app.error','app.network_error','app.crash','transcript.participant') GROUP BY e.session_id, e.kind`,
    )
    .all(studyId) as Row[]) {
    const m = counts.get(String(r.sid)) ?? {};
    m[String(r.kind)] = Number(r.n);
    counts.set(String(r.sid), m);
  }
  const list = sessions
    .map((s) => {
      const tr = results.get(s.session.id) ?? [];
      const sc = scoreSession(answers.get(s.session.id) ?? []);
      const c = counts.get(s.session.id) ?? {};
      return {
        ...s.session,
        preview: s.preview,
        effectiveStatus: s.effectiveStatus,
        stale: s.stale,
        lastActivityAt: s.lastActivityAt,
        variantName: variants.get(s.session.variantId)?.name ?? '—',
        durationMs: sessionDurationMs(s),
        tasksSucceeded: tr.filter((r) => r.outcome === 'success').length,
        tasksTotal: s.steps.filter((st) => st.type === 'task').length || tr.length,
        tasksAttempted: tr.length,
        outcomes: tr.map((r) => r.outcome),
        sus: sc.SUS ?? null,
        umuxLite: sc.UMUX_LITE ?? null,
        nps: sc.NPS ?? null,
        tlx: sc.NASA_TLX ?? null,
        rageClicks: c['app.rage_click'] ?? 0,
        deadClicks: c['app.dead_click'] ?? 0,
        errors: (c['app.error'] ?? 0) + (c['app.network_error'] ?? 0) + (c['app.crash'] ?? 0),
        utterances: c['transcript.participant'] ?? 0,
        hasReplay: hasReplay(s.session.id),
        hasAudio: audioTracks(s.session.id).length > 0,
      };
    })
    .sort((a, b) => (b.startedAt ?? b.createdAt) - (a.startedAt ?? a.createdAt));
  res.json({ sessions: list, participantFields: participantColumns(studyId, sessions.map((s) => s.session.consent?.fields)) });
});

analyticsRouter.get('/studies/:id/heatmap', requireUser, (req, res) => {
  const studyId = String(req.params.id);
  assertStudyAccess(req, studyId);
  const kind = (['click', 'gaze', 'mouse'].includes(String(req.query.kind)) ? String(req.query.kind) : 'click') as HeatKind;
  res.json(
    computeHeatmap(studyId, {
      kind,
      stepId: req.query.stepId ? String(req.query.stepId) : null,
      path: req.query.path ? String(req.query.path) : null,
      variantId: req.query.variantId ? String(req.query.variantId) : null,
      includePreview: flag(req.query.includePreview),
    }),
  );
});

analyticsRouter.get('/studies/:id/synthesis', requireUser, (req, res) => {
  assertStudyAccess(req, String(req.params.id));
  res.json(latestSynthesis(String(req.params.id)));
});

analyticsRouter.post('/studies/:id/synthesis', requireUser, async (req, res) => {
  assertStudyAccess(req, String(req.params.id));
  res.json(await runSynthesis(String(req.params.id)));
});

analyticsRouter.get('/studies/:id/export', requireUser, (req, res) => {
  const studyId = String(req.params.id);
  const study = assertStudyAccess(req, studyId);
  const table = String(req.query.table ?? 'sessions') as ExportTable;
  if (!['sessions', 'tasks', 'answers', 'events'].includes(table)) throw new HttpError(400, 'table must be sessions|tasks|answers|events');
  const format = req.query.format === 'json' ? 'json' : 'csv';
  const rows = exportRows(studyId, table, { includePreview: flag(req.query.includePreview), includePoints: flag(req.query.includePoints), excludePii: flag(req.query.excludePii) });
  const piiSuffix = flag(req.query.excludePii) ? '-no-pii' : '';
  const base = `${String(study.name ?? 'study').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'study'}-${table}${piiSuffix}`;
  if (format === 'json') {
    res.setHeader('Content-Disposition', `attachment; filename="${base}.json"`);
    res.type('application/json').send(JSON.stringify(rows, null, 2));
  } else {
    res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
    res.type('text/csv; charset=utf-8').send(toCsv(rows));
  }
});

// ── Session-level ───────────────────────────────────────────────────────────

/**
 * Read access to one session: its study's owner, or anyone presenting the session's share token
 * (`?share=`). Share viewers are read-only: only the four GET routes below accept the token.
 */
function readableSession(req: Request): { row: Row; shared: boolean } {
  const token = typeof req.query.share === 'string' ? req.query.share : '';
  if (token) {
    const share = db.prepare('SELECT session_id FROM session_shares WHERE token = ?').get(token) as Row | undefined;
    const row = share && share.session_id === sid(req) ? (db.prepare('SELECT * FROM sessions WHERE id = ?').get(sid(req)) as Row | undefined) : undefined;
    if (!row) throw new HttpError(404, 'This link is no longer available');
    return { row, shared: true };
  }
  if (!req.user) throw new HttpError(401, 'Not signed in');
  return { row: assertChildAccess(req, 'sessions', sid(req)) as Row, shared: false };
}

/** Resolve a share link to its session (the page then loads it with `?share=`). */
analyticsRouter.get('/share/:token', rateLimit({ windowMs: 60_000, max: 120 }), (req, res) => {
  const share = db.prepare('SELECT session_id FROM session_shares WHERE token = ?').get(String(req.params.token)) as Row | undefined;
  if (!share) throw new HttpError(404, 'This link is no longer available');
  res.json({ sessionId: String(share.session_id) });
});

/** Create (or return) the session's share link. */
analyticsRouter.post('/sessions/:sid/share', requireUser, (req, res) => {
  assertChildAccess(req, 'sessions', sid(req));
  let row = db.prepare('SELECT token FROM session_shares WHERE session_id = ?').get(sid(req)) as Row | undefined;
  if (!row) {
    row = { token: crypto.randomBytes(18).toString('base64url') };
    db.prepare('INSERT INTO session_shares (token, session_id, created_by, created_at) VALUES (?, ?, ?, ?)').run(String(row.token), sid(req), req.user!.id, Date.now());
  }
  res.json({ token: String(row.token) });
});

// ── Continue link: lets the participant pick an unfinished session back up in any browser ──

const resumeLinkTtlMs = () => (Number(process.env.RESUME_LINK_TTL_HOURS) || 72) * 3_600_000;

function resumeLinkFor(sessionId: string): { token: string; linkToken: string; expiresAt: number } | null {
  const r = db
    .prepare('SELECT r.token, r.expires_at, l.token AS link_token FROM session_resume_links r JOIN sessions s ON s.id = r.session_id JOIN links l ON l.id = s.link_id WHERE r.session_id = ?')
    .get(sessionId) as Row | undefined;
  if (!r || Number(r.expires_at) <= Date.now()) return null;
  return { token: String(r.token), linkToken: String(r.link_token), expiresAt: Number(r.expires_at) };
}

/** Create (or return) the session's continue link. Only an unfinished, real (non-preview) session has one. */
analyticsRouter.post('/sessions/:sid/resume-link', requireUser, (req, res) => {
  const row = assertChildAccess(req, 'sessions', sid(req)) as Row;
  if (row.status === 'completed' || row.status === 'abandoned' || row.status === 'withdrawn') throw new HttpError(409, 'This session has ended, so it cannot be continued');
  if (!row.link_id || !row.consent || Number(row.preview)) throw new HttpError(409, 'This session cannot be continued');
  let link = resumeLinkFor(sid(req));
  if (!link) {
    db.prepare('DELETE FROM session_resume_links WHERE session_id = ?').run(sid(req));
    db.prepare('INSERT INTO session_resume_links (token, session_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(
      crypto.randomBytes(18).toString('base64url'), sid(req), req.user!.id, Date.now(), Date.now() + resumeLinkTtlMs(),
    );
    link = resumeLinkFor(sid(req));
  }
  if (!link) throw new HttpError(409, 'This session cannot be continued');
  res.json(link);
});

/** Turn the continue link off; the old link stops working at once. */
analyticsRouter.delete('/sessions/:sid/resume-link', requireUser, (req, res) => {
  assertChildAccess(req, 'sessions', sid(req));
  db.prepare('DELETE FROM session_resume_links WHERE session_id = ?').run(sid(req));
  res.json({ ok: true });
});

/** Turn the share link off; the old link stops working at once. */
analyticsRouter.delete('/sessions/:sid/share', requireUser, (req, res) => {
  assertChildAccess(req, 'sessions', sid(req));
  db.prepare('DELETE FROM session_shares WHERE session_id = ?').run(sid(req));
  res.json({ ok: true });
});

analyticsRouter.get('/sessions/:sid', (req, res) => {
  const { row, shared } = readableSession(req);
  const shareRow = shared ? undefined : (db.prepare('SELECT token FROM session_shares WHERE session_id = ?').get(sid(req)) as Row | undefined);
  const s = loadSession(sid(req))!;
  const variant = db.prepare('SELECT * FROM variants WHERE id = ?').get(String(row.variant_id)) as Row | undefined;
  const taskResults = (db.prepare('SELECT * FROM task_results WHERE session_id = ?').all(sid(req)) as Row[]).map(taskResultFromRow);
  const answers = (db.prepare('SELECT * FROM answers WHERE session_id = ? ORDER BY at').all(sid(req)) as Row[]).map(answerFromRow);
  const events = loadSessionEvents(sid(req), { excludePoints: true });
  const pointCounts = Object.fromEntries(
    (db.prepare("SELECT kind, COUNT(*) AS n FROM events WHERE session_id = ? AND kind IN ('mouse','gaze') GROUP BY kind").all(sid(req)) as Row[]).map((r) => [
      String(r.kind),
      Number(r.n),
    ]),
  );
  // Neighbouring sessions (for prev/next navigation in the UI).
  const ordered = (db.prepare('SELECT id FROM sessions WHERE study_id = ? ORDER BY COALESCE(started_at, created_at) DESC').all(String(row.study_id)) as Row[]).map((r) =>
    String(r.id),
  );
  const i = ordered.indexOf(sid(req));
  res.json({
    // A shared link never carries what the participant typed about themselves (name, email, …).
    session: { ...s.session, preview: s.preview, ...(shared ? { participantInfo: null } : {}) },
    effectiveStatus: s.effectiveStatus,
    variantName: variant ? String(variant.name) : null,
    steps: s.steps,
    protocol: s.protocol,
    events,
    taskResults,
    answers,
    scores: scoreSession(answers),
    durationMs: sessionDurationMs(s),
    notes: loadNotes(sid(req)),
    hasReplay: hasReplay(sid(req)),
    audioTracks: audioTracks(sid(req)),
    pointBatches: { mouse: pointCounts.mouse ?? 0, gaze: pointCounts.gaze ?? 0 },
    participantFields: shared ? [] : participantColumns(String(row.study_id), [s.session.consent?.fields]),
    // Observation checklist of this session (empty when its protocol has none).
    observations: sessionObservations(s.protocol?.observations, s.steps, events),
    prevSessionId: !shared && i > 0 ? ordered[i - 1] : null,
    nextSessionId: !shared && i >= 0 && i < ordered.length - 1 ? ordered[i + 1] : null,
    shared,
    shareToken: shareRow ? String(shareRow.token) : null,
    resumeLink: shared ? null : resumeLinkFor(sid(req)),
    canResume: !shared && !Number(row.preview) && Boolean(row.link_id) && Boolean(row.consent) && !['completed', 'abandoned', 'withdrawn'].includes(String(row.status)),
  });
});

analyticsRouter.get('/sessions/:sid/replay', (req, res) => {
  readableSession(req);
  res.setHeader('Cache-Control', 'private, max-age=30');
  res.json(readReplay(sid(req)));
});

analyticsRouter.get('/sessions/:sid/audio', (req, res) => {
  readableSession(req);
  sendAudio(req, res, sid(req), String(req.query.track ?? 'mixed'));
});

analyticsRouter.get('/sessions/:sid/points', (req, res) => {
  readableSession(req);
  const kind = req.query.kind === 'gaze' ? 'gaze' : 'mouse';
  res.json({ kind, points: readPoints(sid(req), kind) });
});

const OverrideBody = z.object({
  outcome: z.enum(['success', 'partial', 'failure', 'abandoned', 'timeout']),
  note: z.string().max(2000).optional(),
  /** Researcher's own 2/1/0 score; omitted = derived from the outcome and the assistance given. */
  completionScore: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
});

analyticsRouter.put('/sessions/:sid/tasks/:stepId', requireUser, (req, res) => {
  const row = assertChildAccess(req, 'sessions', sid(req));
  const stepId = String(req.params.stepId);
  const steps = json.parse<{ id: string; type: string }[]>(row.steps, []);
  if (steps.length && !steps.some((s) => s.id === stepId && s.type === 'task')) throw new HttpError(404, 'Task step not found in this session');
  const body = parse(OverrideBody, req.body);
  const existing = db.prepare('SELECT * FROM task_results WHERE session_id = ? AND step_id = ?').get(sid(req), stepId) as Row | undefined;
  const who = req.user?.name || req.user?.email || 'researcher';
  if (existing) {
    const prev = taskResultFromRow(existing);
    const trail = prev.source === 'researcher' ? (prev.evidence ?? '') : `Originally ${prev.outcome} (${prev.source})${prev.evidence ? `: ${prev.evidence}` : ''}`;
    const evidence = `Override by ${who}${body.note ? ` — ${body.note}` : ''}${trail ? ` | ${trail.replace(/^Override by [^|]*\| ?/, '')}` : ''}`;
    db.prepare("UPDATE task_results SET outcome = ?, source = 'researcher', evidence = ? WHERE session_id = ? AND step_id = ?").run(body.outcome, evidence, sid(req), stepId);
  } else {
    // No result yet (e.g. task never ended) — derive timing from events where possible.
    const ev = db
      .prepare("SELECT kind, t, at FROM events WHERE session_id = ? AND step_id = ? AND kind IN ('task.start','task.end','step.enter','step.exit') ORDER BY t")
      .all(sid(req), stepId) as Row[];
    const startedAt = ev.length ? Number(ev[0].at) : Date.now();
    const endedAt = ev.length ? Number(ev[ev.length - 1].at) : startedAt;
    db.prepare(
      "INSERT INTO task_results (session_id, step_id, outcome, source, started_at, ended_at, duration_ms, evidence) VALUES (?, ?, ?, 'researcher', ?, ?, ?, ?)",
    ).run(sid(req), stepId, body.outcome as TaskOutcome, startedAt, endedAt, Math.max(0, endedAt - startedAt), `Override by ${who}${body.note ? ` — ${body.note}` : ''}`);
  }
  refreshCompletionScore(sid(req), stepId);
  if (body.completionScore !== undefined)
    db.prepare('UPDATE task_results SET completion_score = ? WHERE session_id = ? AND step_id = ?').run(body.completionScore, sid(req), stepId);
  const r = db.prepare('SELECT * FROM task_results WHERE session_id = ? AND step_id = ?').get(sid(req), stepId) as Row;
  res.json({ taskResult: taskResultFromRow(r) });
});

const noteTags = z.array(z.string().trim().min(1).max(40)).max(20);
const noteFields = { t: z.number().min(0), text: z.string().trim().min(1).max(5000) };
const NoteBody = z.object({ ...noteFields, tags: noteTags.default([]) });
/** PATCH: only the fields sent change. (NoteBody.partial() would still apply `tags: []` and wipe the tags on every edit.) */
export const NotePatchBody = z.object({ ...noteFields, tags: noteTags }).partial();

analyticsRouter.post('/sessions/:sid/notes', requireUser, (req, res) => {
  assertChildAccess(req, 'sessions', sid(req));
  const body = parse(NoteBody, req.body);
  const id = newId('note');
  db.prepare('INSERT INTO notes (id, session_id, author_id, t, text, tags, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    id,
    sid(req),
    req.user!.id,
    Math.round(body.t),
    body.text,
    json.str([...new Set(body.tags.map((t) => t.toLowerCase()))]),
    Date.now(),
  );
  const r = db.prepare('SELECT n.*, u.name AS author_name FROM notes n LEFT JOIN users u ON u.id = n.author_id WHERE n.id = ?').get(id) as Row;
  res.json({ note: noteFromRow(r) });
});

analyticsRouter.patch('/notes/:nid', requireUser, (req, res) => {
  const n = db.prepare('SELECT * FROM notes WHERE id = ?').get(String(req.params.nid)) as Row | undefined;
  if (!n) throw new HttpError(404, 'Note not found');
  assertChildAccess(req, 'sessions', String(n.session_id));
  const body = parse(NotePatchBody, req.body);
  db.prepare('UPDATE notes SET t = COALESCE(?, t), text = COALESCE(?, text), tags = COALESCE(?, tags) WHERE id = ?').run(
    body.t == null ? null : Math.round(body.t),
    body.text ?? null,
    body.tags ? json.str([...new Set(body.tags.map((t) => t.toLowerCase()))]) : null,
    String(req.params.nid),
  );
  const r = db.prepare('SELECT n.*, u.name AS author_name FROM notes n LEFT JOIN users u ON u.id = n.author_id WHERE n.id = ?').get(String(req.params.nid)) as Row;
  res.json({ note: noteFromRow(r) });
});

analyticsRouter.delete('/notes/:nid', requireUser, (req, res) => {
  const n = db.prepare('SELECT * FROM notes WHERE id = ?').get(String(req.params.nid)) as Row | undefined;
  if (!n) throw new HttpError(404, 'Note not found');
  assertChildAccess(req, 'sessions', String(n.session_id));
  db.prepare('DELETE FROM notes WHERE id = ?').run(String(req.params.nid));
  res.json({ ok: true });
});

analyticsRouter.delete('/sessions/:sid', requireUser, (req, res) => {
  assertChildAccess(req, 'sessions', sid(req));
  tx(() => {
    for (const t of ['events', 'task_results', 'answers', 'notes', 'session_shares', 'session_resume_links', 'session_commands']) db.prepare(`DELETE FROM ${t} WHERE session_id = ?`).run(sid(req));
    db.prepare('DELETE FROM sessions WHERE id = ?').run(sid(req));
  });
  deleteSessionFiles(sid(req));
  res.json({ ok: true });
});
