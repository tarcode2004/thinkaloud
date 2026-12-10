import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { starterProtocol, type Step } from '@thinkaloud/shared';
import type { Row } from '../lib/repo.ts';

// db.ts opens the database at import time from DATA_DIR → set it first, import dynamically.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-core-test-'));
process.env.DATA_DIR = dataDir;

type Mod = typeof import('./participant.ts');
let m: Mod;
let db: typeof import('../db.ts').db;
let paths: typeof import('../lib/paths.ts').paths;
let repo: typeof import('../lib/repo.ts');

before(async () => {
  m = await import('./participant.ts');
  ({ db } = await import('../db.ts'));
  ({ paths } = await import('../lib/paths.ts'));
  repo = await import('../lib/repo.ts');
});
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

/** Deterministic PRNG (mulberry32). */
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('pickVariant picks the least-loaded variant and respects weights', () => {
  const vs = [
    { id: 'a', weight: 2 },
    { id: 'b', weight: 1 },
  ];
  const counts: Record<string, number> = { a: 0, b: 0 };
  for (let i = 0; i < 300; i++) counts[m.pickVariant(vs, counts, rng(i))!.id]++;
  assert.deepEqual(counts, { a: 200, b: 100 });

  assert.equal(m.pickVariant([{ id: 'a', weight: 1 }, { id: 'b', weight: 1 }], { a: 5, b: 3 })!.id, 'b');
  assert.equal(m.pickVariant([], {}), null);
  // zero-weight variants are skipped while a positive one exists
  assert.equal(m.pickVariant([{ id: 'z', weight: 0 }, { id: 'p', weight: 1 }], { z: 0, p: 100 })!.id, 'p');
});

test('pickVariant breaks ties randomly across all tied variants', () => {
  const vs = [{ id: 'a', weight: 1 }, { id: 'b', weight: 1 }, { id: 'c', weight: 1 }];
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) seen.add(m.pickVariant(vs, {}, rng(i))!.id);
  assert.deepEqual([...seen].sort(), ['a', 'b', 'c']);
});

test('resolveStepOrder shuffles tasks within task slots only', () => {
  const steps = starterProtocol().steps;
  steps.splice(4, 0, { id: 'task_3', type: 'task', title: 'T3', instruction: 'x', successCriteria: 'y' } as Step);
  const kinds = steps.map((s) => s.type);
  assert.deepEqual(m.resolveStepOrder(steps, false), steps);
  const firstSlot = new Set<string>();
  for (let i = 0; i < 60; i++) {
    const out = m.resolveStepOrder(steps, true, rng(i));
    assert.deepEqual(out.map((s) => s.type), kinds, 'slot types preserved');
    assert.deepEqual(out.filter((s) => s.type !== 'task'), steps.filter((s) => s.type !== 'task'), 'non-task steps fixed');
    assert.deepEqual(out.filter((s) => s.type === 'task').map((s) => s.id).sort(), ['task_1', 'task_2', 'task_3']);
    firstSlot.add(out.find((s) => s.type === 'task')!.id);
  }
  assert.equal(firstSlot.size, 3, 'every task can come first');
});

test('participant codes look like P-XXXX', () => {
  for (let i = 0; i < 50; i++) assert.match(m.participantCode(), /^P-[2-9A-HJKMNP-Z]{4}$/);
});

function seedSession(): string {
  const now = Date.now();
  const u = `u_${now}_${Math.random()}`;
  db.prepare('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)').run(u, `${u}@x.dev`, 'T', 'x', now);
  db.prepare("INSERT INTO studies (id, owner_id, name, status, created_at, updated_at) VALUES (?, ?, 'S', 'live', ?, ?)").run(`s_${u}`, u, now, now);
  db.prepare('INSERT INTO protocols (id, study_id, name, protocol, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    `p_${u}`, `s_${u}`, 'P', JSON.stringify(starterProtocol()), now, now,
  );
  db.prepare('INSERT INTO variants (id, study_id, name, protocol_id, created_at) VALUES (?, ?, ?, ?, ?)').run(`v_${u}`, `s_${u}`, 'A', `p_${u}`, now);
  db.prepare('INSERT INTO links (id, study_id, token, name, created_at) VALUES (?, ?, ?, ?, ?)').run(`l_${u}`, `s_${u}`, `t_${u}`, 'L', now);
  db.prepare(
    "INSERT INTO sessions (id, study_id, variant_id, link_id, secret, participant_code, status, created_at) VALUES (?, ?, ?, ?, 'sec', 'P-TEST', 'in_progress', ?)",
  ).run(`ses_${u}`, `s_${u}`, `v_${u}`, `l_${u}`, now);
  return `ses_${u}`;
}

test('ingestEvents stores events idempotently and applies side effects', () => {
  const sid = seedSession();
  const batch = [
    { seq: 0, kind: 'task.start', t: 100, at: 1000, stepId: 'task_1', data: {} },
    {
      seq: 1, kind: 'task.end', t: 5100, at: 6000, stepId: 'task_1',
      data: { outcome: 'success', source: 'rule', startedAt: 1000, endedAt: 6000, durationMs: 5000, evidence: 'url matched' },
    },
    { seq: 2, kind: 'answer', t: 6000, at: 7000, stepId: 'task_1', data: { questionId: 'seq', value: 6, source: 'voice', text: 'fine' } },
    { seq: 3, kind: 'answer', t: 6500, at: 7500, data: { stepId: 'warmup', questionId: 'warmup_q', text: 'I shop online weekly', source: 'voice' } },
    { seq: 4, kind: 'eyetracking.calibrated', t: 50, at: 900, data: { errorPx: 142.5 } },
    { seq: 5, kind: 'app.click', t: 'nope', at: 1 }, // invalid → rejected
    { seq: 6, kind: 'mouse', t: 1, at: 1, data: { blob: 'x'.repeat(300 * 1024) } }, // oversize → rejected
  ];
  assert.deepEqual(m.ingestEvents(sid, batch), { accepted: 5, rejected: 2 });
  assert.deepEqual(m.ingestEvents(sid, batch), { accepted: 0, rejected: 2 }, 'resend is a no-op');

  const tr = (db.prepare('SELECT * FROM task_results WHERE session_id = ?').all(sid) as Row[]).map(repo.taskResultFromRow);
  assert.deepEqual(tr, [
    { sessionId: sid, stepId: 'task_1', outcome: 'success', source: 'rule', startedAt: 1000, endedAt: 6000, durationMs: 5000, evidence: 'url matched', completionScore: 2, assistance: { general: 0, direct: 0 } },
  ]);

  const answers = (db.prepare('SELECT * FROM answers WHERE session_id = ? ORDER BY at').all(sid) as Row[]).map(repo.answerFromRow);
  assert.equal(answers.length, 2);
  assert.deepEqual(answers[0], { sessionId: sid, stepId: 'task_1', questionId: 'seq', value: 6, text: 'fine', source: 'voice', at: 7000 });
  assert.equal(answers[1].stepId, 'warmup');

  const s = repo.sessionFromRow(db.prepare('SELECT * FROM sessions WHERE id = ?').get(sid) as Row);
  assert.equal(s.gazeErrorPx, 142.5);

  const ev = (db.prepare('SELECT * FROM events WHERE session_id = ? ORDER BY seq').all(sid) as Row[]).map(repo.eventFromRow);
  assert.deepEqual(ev.map((e) => e.seq), [0, 1, 2, 3, 4]);
  assert.equal(ev[0].stepId, 'task_1');
  assert.equal(ev[4].stepId, null);
});

test('completion score: 2 independent, 1 after general prompts, 0 after a direct cue', () => {
  const sid = seedSession();
  const end = (seq: number, stepId: string, outcome = 'success') => ({
    seq, kind: 'task.end', t: seq, at: seq, stepId, data: { outcome, source: 'ai', startedAt: 0, endedAt: seq, durationMs: seq },
  });
  const assist = (seq: number, stepId: string, level: 'general' | 'direct') => ({ seq, kind: 'task.assist', t: seq, at: seq, stepId, data: { stepId, level, text: 'What are you looking for right now?', atMs: 61_000 } });
  m.ingestEvents(sid, [
    end(1, 'a'),
    assist(2, 'b', 'general'),
    end(3, 'b'),
    assist(4, 'c', 'general'),
    assist(5, 'c', 'general'),
    assist(6, 'c', 'direct'),
    end(7, 'c'),
    end(8, 'd', 'partial'),
    end(9, 'e', 'abandoned'),
  ]);
  const score = (step: string) => repo.taskResultFromRow(db.prepare('SELECT * FROM task_results WHERE session_id = ? AND step_id = ?').get(sid, step) as Row);
  assert.equal(score('a').completionScore, 2);
  assert.equal(score('b').completionScore, 1);
  assert.deepEqual(score('b').assistance, { general: 1, direct: 0 });
  assert.equal(score('c').completionScore, 0);
  assert.deepEqual(score('c').assistance, { general: 2, direct: 1 });
  assert.equal(score('d').completionScore, 1);
  assert.equal(score('e').completionScore, 0);
  // an assist that arrives after the end (separate batch) still updates the score
  m.ingestEvents(sid, [assist(10, 'a', 'general')]);
  assert.equal(score('a').completionScore, 1);
});

test('answers are upserted; researcher task overrides are never overwritten', () => {
  const sid = seedSession();
  m.ingestEvents(sid, [{ seq: 1, kind: 'answer', t: 1, at: 1, stepId: 'q', data: { questionId: 'x', value: 2, source: 'screen' } }]);
  m.ingestEvents(sid, [{ seq: 2, kind: 'answer', t: 2, at: 2, stepId: 'q', data: { questionId: 'x', value: 4, choices: ['a'], source: 'screen' } }]);
  const a = db.prepare('SELECT * FROM answers WHERE session_id = ?').all(sid) as Row[];
  assert.equal(a.length, 1);
  assert.deepEqual(repo.answerFromRow(a[0]).choices, ['a']);
  assert.equal(repo.answerFromRow(a[0]).value, 4);

  db.prepare("INSERT INTO task_results (session_id, step_id, outcome, source, started_at, ended_at, duration_ms, evidence) VALUES (?, 't', 'failure', 'researcher', 1, 2, 1, NULL)").run(sid);
  m.ingestEvents(sid, [{ seq: 3, kind: 'task.end', t: 3, at: 3, stepId: 't', data: { outcome: 'success', source: 'ai', startedAt: 1, endedAt: 3, durationMs: 2 } }]);
  const r = db.prepare('SELECT outcome, source FROM task_results WHERE session_id = ?').get(sid) as Row;
  assert.deepEqual({ ...r }, { outcome: 'failure', source: 'researcher' });
});

test('events without seq get server-assigned sequence numbers', () => {
  const sid = seedSession();
  m.ingestEvents(sid, [{ seq: 10, kind: 'note', t: 1, at: 1, data: {} }]);
  assert.deepEqual(m.ingestEvents(sid, [{ kind: 'note', t: 2, at: 2, data: {} }, { kind: 'note', t: 3, at: 3 }]), { accepted: 2, rejected: 0 });
  const seqs = (db.prepare('SELECT seq FROM events WHERE session_id = ? ORDER BY seq').all(sid) as { seq: number }[]).map((r) => r.seq);
  assert.deepEqual(seqs, [10, 11, 12]);
});

test('withdrawSession deletes captured data and files', () => {
  const sid = seedSession();
  m.ingestEvents(sid, [
    { seq: 1, kind: 'answer', t: 1, at: 1, stepId: 'q', data: { questionId: 'x', text: 'hi', source: 'text' } },
    { seq: 2, kind: 'task.end', t: 3, at: 3, stepId: 't', data: { outcome: 'success', startedAt: 1, endedAt: 3, durationMs: 2 } },
  ]);
  fs.mkdirSync(paths.session(sid), { recursive: true });
  fs.writeFileSync(path.join(paths.session(sid), 'rrweb-000001.json'), '[]');
  m.withdrawSession(sid);
  for (const t of ['events', 'answers', 'task_results']) {
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE session_id = ?`).get(sid) as { n: number }).n, 0, t);
  }
  assert.equal(fs.existsSync(paths.session(sid)), false);
  assert.equal((db.prepare('SELECT status FROM sessions WHERE id = ?').get(sid) as Row).status, 'withdrawn');
});

test('realtimeTargets: self-hosted is the default, OpenAI is offered next to it when a key is set', () => {
  const self = { realtimeBaseUrl: 'http://127.0.0.1:8787/v1', realtimePublicUrl: 'https://rt.example.com/v1', realtimeKey: 'ort', openaiKey: 'sk-x' };
  const t = m.realtimeTargets(self);
  assert.deepEqual(t.all.map((x) => x.provider), ['openrealtime', 'openai']);
  assert.equal(t.default!.provider, 'openrealtime');
  assert.equal(t.default!.publicUrl, 'https://rt.example.com/v1');
  const oa = t.all[1];
  assert.equal(oa.base, 'https://api.openai.com/v1');
  assert.equal(oa.key, 'sk-x');
  assert.equal(oa.selfHosted, false);

  // No OpenAI key: only the self-hosted server.
  assert.deepEqual(m.realtimeTargets({ ...self, openaiKey: '' }).all.map((x) => x.provider), ['openrealtime']);
  // OpenAI only (no REALTIME_BASE_URL): OpenAI with the realtime key.
  const only = m.realtimeTargets({ realtimeBaseUrl: 'https://api.openai.com/v1', realtimePublicUrl: 'https://api.openai.com/v1', realtimeKey: 'sk-r', openaiKey: 'sk-r' });
  assert.deepEqual(only.all.map((x) => [x.provider, x.key]), [['openai', 'sk-r']]);
  // Nothing configured.
  assert.equal(m.realtimeTargets({ realtimeBaseUrl: 'https://api.openai.com/v1', realtimePublicUrl: 'https://api.openai.com/v1', realtimeKey: '', openaiKey: '' }).default, null);
});

// ── over HTTP: resume contract, age gate, writes after withdrawal / end ──────

import http from 'node:http';
import type { AddressInfo } from 'node:net';

let api: http.Server | undefined;
let base = '';
after(() => api?.close());

function client() {
  let cookie = '';
  return async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json };
  };
}

const device = { userAgent: 'test', viewportW: 1, viewportH: 1, screenW: 1, screenH: 1, dpr: 1, timezone: 'UTC', language: 'en' };
const consentOf = (over: Record<string, unknown> = {}) => ({ version: '1', acceptedAt: Date.now(), audio: true, screen: true, eyeTracking: false, ageConfirmed: true, ...over });
let owner: ReturnType<typeof client>;
let studyId = '';
let linkToken = '';
let protocolId = '';

async function startHttp() {
  const anon = client();
  const r = await anon('POST', `/api/p/links/${linkToken}/sessions`, { urlParams: {}, device, consent: consentOf() });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const id = r.json.session.id as string;
  const auth = { 'X-Session-Secret': r.json.secret as string };
  return {
    id,
    auth,
    secret: r.json.secret as string,
    steps: r.json.steps as Step[],
    post: (p: string, body?: unknown, headers: Record<string, string> = {}) => anon('POST', `/api/p/sessions/${id}${p}`, body ?? {}, { ...auth, ...headers }),
    resume: () => anon('GET', `/api/p/sessions/${id}/resume`, undefined, auth),
  };
}

test('setup (HTTP): a live study', async () => {
  const { createApp } = await import('../app.ts');
  api = await new Promise<http.Server>((resolve) => {
    const s = http.createServer(createApp());
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  owner = client();
  assert.equal((await owner('POST', '/api/auth/signup', { email: 'resume@example.com', password: 'password123', name: 'Resume' })).status, 201);
  studyId = (await owner('POST', '/api/studies', { name: 'Resume', template: 'starter' })).json.study.id;
  const detail = (await owner('GET', `/api/studies/${studyId}`)).json;
  linkToken = detail.links[0].token;
  protocolId = detail.protocols[0].id;
  assert.equal((await owner('PATCH', `/api/studies/${studyId}`, { status: 'live' })).status, 200);
});

test('resume: the server reports where a running session stands, and continues its numbering', async () => {
  const ses = await startHttp();
  const ids = ses.steps.map((s) => s.id);
  const taskIndex = ses.steps.findIndex((s) => s.type === 'task');
  const task = ses.steps[taskIndex];

  // Consented but never begun: nothing to restore, numbering starts at 1.
  let r = await ses.resume();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.startedAt, null);
  assert.equal(r.json.secret, undefined, 'the secret is never sent back');
  assert.deepEqual(
    { ...r.json.progress, lastActivityAt: 0 },
    { stepIndex: -1, completedStepIds: [], answers: [], taskResults: [], currentTask: null, skippedQuestionIds: [], lastActivityAt: 0, nextEventSeq: 1, nextRrwebSeq: 1, audioTrack: 'mixed', resumeCount: 0 },
  );
  assert.equal(r.json.session.id, ses.id);
  assert.deepEqual(r.json.steps.map((s: Step) => s.id), ids, 'the resolved step order of this session');
  assert.equal(r.json.protocol.steps.length, ids.length, 'the protocol snapshot of this session');
  // Only with the session secret.
  assert.equal((await client()('GET', `/api/p/sessions/${ses.id}/resume`, undefined, { 'X-Session-Secret': 'wrong' })).status, 403);
  assert.equal((await client()('GET', `/api/p/sessions/${ses.id}/resume`)).status, 403);

  const begun = (await ses.post('/begin')).json.startedAt as number;
  const now = Date.now();
  const ev = (seq: number, kind: string, stepId: string | null, data: Record<string, unknown> = {}, at = now) => ({ seq, kind, t: seq * 10, at, stepId, data });
  const enter = (seq: number, index: number, at = now) => ev(seq, 'step.enter', index < 0 ? 'intro' : ids[index], { index, type: 'x', title: 'x' }, at);
  const up = await ses.post('/events', {
    events: [
      ev(1, 'session.start', 'intro'),
      enter(2, -1),
      enter(3, 0),
      ev(4, 'answer', ids[0], { questionId: 'warmup_q', text: 'Weekly', source: 'voice' }),
      ...Array.from({ length: taskIndex - 1 }, (_, i) => enter(5 + i, i + 1)),
      enter(20, taskIndex, now - 60_000),
      ev(21, 'task.start', task.id, { startedAt: now - 50_000 }, now - 50_000),
      ev(22, 'app.click', task.id, {}, now - 8_000),
    ],
  });
  assert.equal(up.json.rejected, 0, JSON.stringify(up.json));
  await ses.post('/rrweb?seq=1', { events: [{ type: 4, timestamp: 1 }] });
  await ses.post('/rrweb?seq=7', { events: [{ type: 3, timestamp: 2 }] });
  assert.equal((await ses.post('/audio?seq=1&track=mixed', Buffer.from('webm'), { 'Content-Type': 'audio/webm' })).status, 200);

  // Mid-task: same session, same step, earlier steps complete, the saved answer, time already spent.
  r = await ses.resume();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const p = r.json.progress;
  assert.equal(r.json.startedAt, begun);
  assert.ok(r.json.now >= begun);
  assert.equal(p.stepIndex, taskIndex);
  assert.deepEqual(p.completedStepIds, ids.slice(0, taskIndex));
  assert.deepEqual(p.answers, [{ stepId: ids[0], questionId: 'warmup_q', text: 'Weekly', source: 'voice' }]);
  assert.deepEqual(p.taskResults, []);
  assert.deepEqual(p.currentTask, { stepId: task.id, startedAt: now - 50_000, activeMs: 50_000 }, 'time on the task up to the last sign of life');
  assert.equal(p.nextEventSeq, 22 + 1 + m.RESUME_SEQ_GAP, 'a late upload of the old page cannot collide');
  assert.equal(p.nextRrwebSeq, 8);
  assert.equal(p.audioTrack, 'mixed_r1', 'a new recording is a new file');
  assert.equal(p.resumeCount, 0);
  assert.ok(Math.abs(p.lastActivityAt - now) < 5000);

  // The resumed client logs session.resumed with the new numbering; its recording goes to the new track.
  const s0 = p.nextEventSeq as number;
  const after1 = await ses.post('/events', { events: [ev(s0, 'session.resumed', null, { stepIndex: taskIndex, gapMs: 1000, count: 1 }), enter(s0 + 1, taskIndex), ev(s0 + 2, 'task.start', task.id, { startedAt: now - 50_000, resumed: true, priorMs: 50_000 })] });
  assert.deepEqual(after1.json, { ok: true, accepted: 3, rejected: 0 });
  assert.equal((await ses.post('/audio?seq=1&track=mixed_r1', Buffer.from('webm2'), { 'Content-Type': 'audio/webm' })).status, 200);
  assert.equal((await ses.post('/audio?seq=1&track=..%2Fx', Buffer.from('x'), { 'Content-Type': 'audio/webm' })).status, 400);
  assert.equal((await ses.post('/audio?seq=1&track=mixed_r0', Buffer.from('x'), { 'Content-Type': 'audio/webm' })).status, 400);
  // A late event of the old page still lands in the gap, in order.
  assert.equal((await ses.post('/events', { events: [ev(23, 'app.click', task.id)] })).json.accepted, 1);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND kind = 'session.resumed'").get(ses.id) as { n: number }).n, 1);

  // The task ends and a question is skipped: the task is not run again, its answered / skipped questions are not asked again.
  await ses.post('/events', {
    events: [
      ev(s0 + 3, 'task.end', task.id, { outcome: 'partial', source: 'ai', startedAt: now - 50_000, endedAt: now, durationMs: 50_000 }),
      ev(s0 + 4, 'observation', task.id, { kind: 'question_skipped', questionId: 'seq', reason: 'x' }),
      ev(s0 + 5, 'observation', ids[0], { kind: 'question_skipped', questionId: 'other_step_q' }),
    ],
  });
  r = await ses.resume();
  assert.equal(r.json.progress.stepIndex, taskIndex);
  assert.equal(r.json.progress.currentTask, null);
  assert.deepEqual(r.json.progress.taskResults, [{ stepId: task.id, outcome: 'partial', source: 'ai', startedAt: now - 50_000, endedAt: now }]);
  assert.deepEqual(r.json.progress.skippedQuestionIds, ['seq'], 'only of the current step');
  assert.equal(r.json.progress.resumeCount, 1);
  assert.equal(r.json.progress.audioTrack, 'mixed_r2');
  assert.equal(r.json.progress.nextEventSeq, s0 + 5 + 1 + m.RESUME_SEQ_GAP);

  // The closing: index = steps.length.
  await ses.post('/events', { events: [enter(s0 + 6, ids.length), ev(s0 + 7, 'step.enter', 'closing', { index: 999 })] });
  assert.equal((await ses.resume()).json.progress.stepIndex, ids.length, 'clamped to the closing');

  // Idle for longer than the resume window: not resumed (the session itself is left alone).
  const old = Date.now() - 3 * 3_600_000;
  db.prepare('UPDATE events SET at = ? WHERE session_id = ?').run(old, ses.id);
  db.prepare('UPDATE sessions SET created_at = ?, started_at = ? WHERE id = ?').run(old, old, ses.id);
  r = await ses.resume();
  assert.equal(r.status, 409);
  assert.equal(r.json.details.reason, 'expired');
  process.env.SESSION_RESUME_WINDOW_MINUTES = '600';
  try {
    assert.equal((await ses.resume()).status, 200);
  } finally {
    delete process.env.SESSION_RESUME_WINDOW_MINUTES;
  }
});

test('resume: completed, abandoned and withdrawn sessions are never resumed', async () => {
  for (const status of ['completed', 'abandoned'] as const) {
    const ses = await startHttp();
    await ses.post('/begin');
    assert.equal((await ses.resume()).status, 200);
    assert.equal((await ses.post('/complete', { status })).status, 200);
    const r = await ses.resume();
    assert.equal(r.status, 409);
    assert.deepEqual(r.json.details, { reason: 'ended', status });
  }
  const ses = await startHttp();
  await ses.post('/begin');
  assert.equal((await ses.post('/withdraw')).status, 200);
  const r = await ses.resume();
  assert.equal(r.status, 410);
  assert.equal(r.json.details.reason, 'withdrawn');
});

test('finish early: a completed session with endedEarly (kept data), reported to the researcher; a plain completion is not', async () => {
  const early = await startHttp();
  await early.post('/begin');
  assert.equal((await early.post('/events', { events: [{ seq: 1, kind: 'session.finish_early', t: 5000, at: Date.now(), stepId: 'task_1', data: { source: 'button', stepIndex: 1, stepId: 'task_1', remainingSteps: 3 } }] })).status, 200);
  assert.equal((await early.post('/complete', { status: 'completed', endedEarly: true })).status, 200);
  const row = db.prepare('SELECT status, ended_early, ended_at FROM sessions WHERE id = ?').get(early.id) as Row;
  assert.equal(row.status, 'completed');
  assert.equal(row.ended_early, 1);
  assert.ok(Number(row.ended_at) > 0);
  assert.equal(repo.sessionFromRow(db.prepare('SELECT * FROM sessions WHERE id = ?').get(early.id) as Row).endedEarly, true);
  // Nothing was deleted, and it is not resumable (it is over).
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM events WHERE session_id = ?').get(early.id) as { n: number }).n, 1);
  assert.equal((await early.resume()).status, 409);
  // Completing again (a retry) keeps the flag.
  assert.equal((await early.post('/complete', { status: 'completed' })).status, 200);
  assert.equal((db.prepare('SELECT ended_early FROM sessions WHERE id = ?').get(early.id) as Row).ended_early, 1);

  const normal = await startHttp();
  await normal.post('/begin');
  assert.equal((await normal.post('/complete', { status: 'completed' })).status, 200);
  assert.equal(repo.sessionFromRow(db.prepare('SELECT * FROM sessions WHERE id = ?').get(normal.id) as Row).endedEarly, undefined);

  // The completion call was lost but the session.end event arrived: the flag is still set.
  const lost = await startHttp();
  await lost.post('/begin');
  await lost.post('/events', { events: [{ seq: 1, kind: 'session.end', t: 9000, at: Date.now(), data: { status: 'completed', endedEarly: true, source: 'voice' } }] });
  assert.equal((db.prepare('SELECT ended_early FROM sessions WHERE id = ?').get(lost.id) as Row).ended_early, 1);

  // The researcher's session list and detail carry it ("Finished early").
  const list = (await owner('GET', `/api/studies/${studyId}/sessions`)).json.sessions as { id: string; endedEarly?: boolean; effectiveStatus: string }[];
  assert.equal(list.find((x) => x.id === early.id)!.endedEarly, true);
  assert.equal(list.find((x) => x.id === early.id)!.effectiveStatus, 'completed');
  assert.equal(list.find((x) => x.id === normal.id)!.endedEarly, undefined);
  assert.equal((await owner('GET', `/api/sessions/${early.id}`)).json.session.endedEarly, true);
});

test('resume after a reload: time the participant had the session paused is not time on the task', () => {
  const sid = seedSession();
  const steps = starterProtocol().steps;
  const taskIndex = steps.findIndex((s) => s.type === 'task');
  const task = steps[taskIndex];
  const now = Date.now();
  const batch = [
    { seq: 1, kind: 'step.enter', t: 1000, at: now - 110_000, stepId: task.id, data: { index: taskIndex, type: 'task', title: task.title } },
    { seq: 2, kind: 'task.start', t: 2000, at: now - 100_000, stepId: task.id, data: { startedAt: now - 100_000 } },
    { seq: 3, kind: 'session.paused', t: 12_000, at: now - 90_000, stepId: task.id, data: { source: 'button', stepIndex: taskIndex } },
    { seq: 4, kind: 'session.resumed_from_pause', t: 72_000, at: now - 30_000, stepId: task.id, data: { pausedMs: 60_000, stepIndex: taskIndex, source: 'button' } },
    { seq: 5, kind: 'app.click', t: 92_000, at: now - 10_000, stepId: task.id, data: {} },
  ];
  assert.deepEqual(m.ingestEvents(sid, batch), { accepted: 5, rejected: 0 });
  const p = m.sessionProgress(db.prepare('SELECT * FROM sessions WHERE id = ?').get(sid) as Row, steps, now);
  assert.equal(p.stepIndex, taskIndex);
  assert.deepEqual(p.currentTask, { stepId: task.id, startedAt: now - 100_000, activeMs: 30_000 }, '90 s since the task began, 60 s of them paused');
});

test('eye tracking agreed to but not used (poor calibration): on the consent record, no calibration error kept; pause events are stored', async () => {
  const ses = await startHttp();
  await ses.post('/begin');
  const now = Date.now();
  const r = await ses.post('/events', {
    events: [
      { seq: 1, kind: 'eyetracking.calibrated', t: 10, at: now, data: { errorPx: 352, points: 9 } },
      { seq: 2, kind: 'eyetracking.disabled', t: 20, at: now, data: { reason: 'poor_calibration', errorPx: 352, attempts: 3 } },
      { seq: 3, kind: 'session.paused', t: 3000, at: now, stepId: 'task_1', data: { source: 'button', stepIndex: 1 } },
      { seq: 4, kind: 'session.resumed_from_pause', t: 63_000, at: now, stepId: 'task_1', data: { pausedMs: 60_000, stepIndex: 1, source: 'button' } },
    ],
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.accepted, 4);
  const s = repo.sessionFromRow(db.prepare('SELECT * FROM sessions WHERE id = ?').get(ses.id) as Row);
  assert.equal(s.consent?.eyeTrackingEffective, false);
  assert.equal(s.gazeErrorPx, null);
  const kinds = (db.prepare('SELECT kind FROM events WHERE session_id = ? ORDER BY seq').all(ses.id) as { kind: string }[]).map((e) => e.kind);
  assert.deepEqual(kinds, ['eyetracking.calibrated', 'eyetracking.disabled', 'session.paused', 'session.resumed_from_pause']);
  // A reload continues without calibrating again: the resumed session's consent says eye tracking is off.
  assert.equal((await ses.resume()).json.session.consent.eyeTrackingEffective, false);
});

test('writes after withdrawal are refused with 410; an ended session takes late uploads only for a short grace window', async () => {
  const audio = { 'Content-Type': 'audio/webm' };
  const one = (seq: number) => ({ events: [{ seq, kind: 'app.click', t: 1, at: Date.now(), stepId: 'x', data: {} }] });
  const count = (id: string) => (db.prepare('SELECT COUNT(*) AS n FROM events WHERE session_id = ?').get(id) as { n: number }).n;

  // Withdrawn: events, answers, chunks and tokens are all refused, permanently (410), and nothing is stored.
  const w = await startHttp();
  await w.post('/begin');
  assert.equal((await w.post('/events', one(1))).status, 200);
  assert.equal((await w.post('/withdraw')).status, 200);
  const answer = { events: [{ seq: 2, kind: 'answer', t: 1, at: Date.now(), stepId: 'warmup', data: { questionId: 'warmup_q', text: 'late', source: 'voice' } }] };
  for (const res of [
    await w.post('/events', answer),
    await w.post('/rrweb?seq=1', { events: [{}] }),
    await w.post('/audio?seq=1&track=mixed', Buffer.from('x'), audio),
    await w.post('/begin'),
    await w.post('/complete', { status: 'completed' }),
    await w.post('/realtime-token'),
    await client()('POST', `/api/p/sessions/${w.id}/events?secret=${w.secret}`, answer), // the pagehide beacon
  ]) {
    assert.equal(res.status, 410, JSON.stringify(res.json));
    assert.equal(res.json.details.reason, 'withdrawn');
  }
  assert.equal(count(w.id), 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM answers WHERE session_id = ?').get(w.id) as { n: number }).n, 0);
  assert.equal(fs.existsSync(paths.session(w.id)), false);
  assert.equal((db.prepare('SELECT status FROM sessions WHERE id = ?').get(w.id) as Row).status, 'withdrawn');

  // Completed: the last uploads still arrive for a few minutes …
  const c = await startHttp();
  await c.post('/begin');
  assert.equal((await c.post('/complete', { status: 'completed' })).status, 200);
  assert.equal((await c.post('/events', one(1))).json.accepted, 1);
  assert.equal((await c.post('/rrweb?seq=1', { events: [{}] })).status, 200);
  assert.equal((await c.post('/audio?seq=1&track=mixed', Buffer.from('x'), audio)).status, 200);
  assert.equal((await c.post('/realtime-token')).status, 409, 'but no voice');
  // … and are refused for good afterwards.
  db.prepare('UPDATE sessions SET ended_at = ? WHERE id = ?').run(Date.now() - 11 * 60_000, c.id);
  for (const res of [await c.post('/events', one(2)), await c.post('/rrweb?seq=2', { events: [{}] }), await c.post('/audio?seq=2&track=mixed', Buffer.from('x'), audio)]) {
    assert.equal(res.status, 410, JSON.stringify(res.json));
    assert.deepEqual(res.json.details, { reason: 'ended', status: 'completed' });
  }
  assert.equal(count(c.id), 1);
  assert.equal((await c.post('/complete', { status: 'completed' })).status, 200, 'completing again stays idempotent');
  assert.equal((await c.post('/begin')).status, 200);
  process.env.SESSION_LATE_UPLOAD_GRACE_MINUTES = '30';
  try {
    assert.equal((await c.post('/events', one(2))).json.accepted, 1, 'the window is configurable');
  } finally {
    delete process.env.SESSION_LATE_UPLOAD_GRACE_MINUTES;
  }
});

test('age gate is enforced by the server whenever the protocol has it on', async () => {
  const count = () => (db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE study_id = ?').get(studyId) as { n: number }).n;
  const start = (consent: Record<string, unknown>, participantInfo?: Record<string, unknown>) =>
    client()('POST', `/api/p/links/${linkToken}/sessions`, { urlParams: {}, device, consent, ...(participantInfo ? { participantInfo } : {}) });
  const setGate = async (ageGate: boolean) => {
    const proto = starterProtocol();
    proto.consent.ageGate = ageGate;
    const r = await owner('PUT', `/api/protocols/${protocolId}`, { protocol: proto });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  assert.equal(starterProtocol().consent.ageGate, true);

  // No consent form: the confirmation is required (it used to be checked in the browser only).
  const n0 = count();
  const refused = await start(consentOf({ ageConfirmed: false }));
  assert.equal(refused.status, 400);
  assert.equal(refused.json.details.reason, 'age_not_confirmed');
  assert.equal((await client()('POST', `/api/p/links/${linkToken}/sessions`, { urlParams: {}, device, consent: { ...consentOf(), ageConfirmed: undefined } })).status, 400);
  assert.equal(count(), n0, 'nothing is stored');
  assert.equal((await start(consentOf())).status, 201);

  // Gate off: no confirmation needed.
  await setGate(false);
  assert.equal((await start(consentOf({ ageConfirmed: false }))).status, 201);
  await setGate(true);

  // A consent form whose age field is optional: leaving it blank does not skip the gate.
  const sig = { mode: 'checkbox', agreed: true };
  const form = await owner('PUT', `/api/studies/${studyId}/consent`, { enabled: true, signature: { mode: 'checkbox' }, fields: [{ id: 'age', enabled: true, required: false }] });
  assert.equal(form.status, 200, JSON.stringify(form.json));
  const n1 = count();
  const blank = await start(consentOf({ ageConfirmed: false, signature: sig }), {});
  assert.equal(blank.status, 400, JSON.stringify(blank.json));
  assert.equal(blank.json.details.reason, 'age_not_confirmed');
  assert.equal(count(), n1);
  // Blank age + explicit confirmation, or an age that passes: accepted. Under-age stays refused.
  const confirmed = await start(consentOf({ ageConfirmed: true, signature: sig }), {});
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.json));
  assert.equal(JSON.parse((db.prepare('SELECT consent FROM sessions WHERE id = ?').get(confirmed.json.session.id) as Row).consent as string).ageConfirmed, true);
  assert.equal((await start(consentOf({ ageConfirmed: false, signature: sig }), { age: 30 })).status, 201);
  const young = await start(consentOf({ ageConfirmed: true, signature: sig }), { age: 12 });
  assert.equal(young.status, 403);
  assert.equal(young.json.details.reason, 'under_age');
  // Gate off with the same form: a blank optional age is fine.
  await setGate(false);
  assert.equal((await start(consentOf({ ageConfirmed: false, signature: sig }), {})).status, 201);
  await setGate(true);
  assert.equal((await owner('PUT', `/api/studies/${studyId}/consent`, { enabled: false })).status, 200);
});

test('assignment by ranking: the participant gets the middle of what they ranked; without a ranking the usual assignment applies', async () => {
  assert.equal(m.middleOf(['a', 'b', 'c']), 'b');
  assert.equal(m.middleOf(['a', 'b', 'c', 'd']), 'b');
  assert.equal(m.middleOf(['a', 'b', 'c', 'd', 'e']), 'c');
  assert.equal(m.middleOf(['a', 'b']), 'a');

  const now = Date.now();
  const first = (db.prepare('SELECT id FROM variants WHERE study_id = ? ORDER BY created_at LIMIT 1').get(studyId) as Row).id as string;
  for (const id of ['var_rank_b', 'var_rank_c']) db.prepare('INSERT INTO variants (id, study_id, name, protocol_id, weight, active, created_at) VALUES (?, ?, ?, ?, 1, 1, ?)').run(id, studyId, id, protocolId, now);
  const options = [
    { variantId: first, label: 'Topic A' },
    { variantId: 'var_rank_b', label: 'Topic B' },
    { variantId: 'var_rank_c', label: 'Topic C' },
  ];
  db.prepare('UPDATE studies SET assignment = ? WHERE id = ?').run(JSON.stringify({ kind: 'rank_middle', prompt: 'Which do you know best?', options }), studyId);

  // The question is offered before consent.
  const info = (await client()('GET', `/api/p/links/${linkToken}`)).json;
  assert.deepEqual(info.assignment, { prompt: 'Which do you know best?', options: options.map((o) => ({ id: o.variantId, label: o.label })) });

  const start = (assignmentRanking?: string[]) => client()('POST', `/api/p/links/${linkToken}/sessions`, { urlParams: {}, device, consent: consentOf(), ...(assignmentRanking ? { assignmentRanking } : {}) });
  for (const order of [['var_rank_c', first, 'var_rank_b'], ['var_rank_b', 'var_rank_c', first], [first, 'var_rank_b', 'var_rank_c']]) {
    const r = await start(order);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(r.json.variant.id, order[1]);
    assert.deepEqual(r.json.session.assignment, { kind: 'rank_middle', ranking: order.map((id) => options.find((o) => o.variantId === id)), chosenVariantId: order[1] });
  }
  // No ranking, an incomplete one, a repeated or unknown option: assigned as usual, nothing recorded.
  for (const bad of [undefined, ['var_rank_b'], ['var_rank_b', 'var_rank_b', first], ['var_rank_b', 'var_rank_c', 'var_nope']]) {
    const r = await start(bad);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(r.json.session.assignment, undefined);
  }
  // A switched-off option leaves the question with the remaining two; with one left there is no question.
  db.prepare("UPDATE variants SET active = 0 WHERE id = 'var_rank_c'").run();
  assert.equal((await client()('GET', `/api/p/links/${linkToken}`)).json.assignment.options.length, 2);
  db.prepare("UPDATE variants SET active = 0 WHERE id = 'var_rank_b'").run();
  assert.equal((await client()('GET', `/api/p/links/${linkToken}`)).json.assignment, undefined);
  db.prepare('UPDATE studies SET assignment = NULL WHERE id = ?').run(studyId);
});

test('a session.end event completes the session even when the completion call never arrives; a withdrawn one stays withdrawn', () => {
  const sid = seedSession();
  assert.deepEqual(m.ingestEvents(sid, [{ seq: 0, kind: 'session.end', t: 5, at: 4242, data: { status: 'completed' } }]), { accepted: 1, rejected: 0 });
  const row = db.prepare('SELECT status, ended_at, ended_early FROM sessions WHERE id = ?').get(sid) as Row;
  assert.deepEqual({ ...row }, { status: 'completed', ended_at: 4242, ended_early: 0 });
  const w = seedSession();
  db.prepare("UPDATE sessions SET status = 'withdrawn' WHERE id = ?").run(w);
  m.ingestEvents(w, [{ seq: 0, kind: 'session.end', t: 5, at: 4242, data: { status: 'completed' } }]);
  assert.equal((db.prepare('SELECT status FROM sessions WHERE id = ?').get(w) as Row).status, 'withdrawn');
});
