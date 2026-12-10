// Hardening regression tests: proxy trust, request-body handling, rate limits, per-session storage
// budgets, and participant events that must not pass as researcher decisions.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-hardening-test-'));
process.env.DATA_DIR = dataDir;
process.env.OPENAI_API_KEY = ''; // never call OpenAI from unit tests
delete process.env.TRUST_PROXY;

let createApp: typeof import('./app.ts').createApp;
let db: typeof import('./db.ts').db;
let api: http.Server;
let base = '';

function listen(app: http.RequestListener): Promise<http.Server> {
  return new Promise((resolve) => {
    const s = http.createServer(app);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}
const urlOf = (s: http.Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;

before(async () => {
  ({ createApp } = await import('./app.ts'));
  ({ db } = await import('./db.ts'));
  api = await listen(createApp());
  base = urlOf(api);
});
after(() => {
  api?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** Minimal client with its own cookie jar. */
function client(root = () => base) {
  let cookie = '';
  return async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(root() + url, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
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
    return { status: res.status, json, headers: res.headers };
  };
}

const startBody = (over: Record<string, unknown> = {}) => ({
  urlParams: {},
  device: { userAgent: 'test', viewportW: 1, viewportH: 1, screenW: 1, screenH: 1, dpr: 1, timezone: 'UTC', language: 'en' },
  consent: { version: '1', acceptedAt: Date.now(), audio: true, screen: true, eyeTracking: false, ageConfirmed: true, ...over },
});

let owner: ReturnType<typeof client>;
let studyId = '';
let linkToken = '';
let protocolId = '';

async function startSession(over: Record<string, unknown> = {}) {
  const r = await client()('POST', `/api/p/links/${linkToken}/sessions`, startBody(over));
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const auth = { 'X-Session-Secret': r.json.secret as string };
  const id = r.json.session.id as string;
  return { id, auth, taskId: (r.json.steps as { id: string; type: string }[]).find((s) => s.type === 'task')!.id, post: (p: string, body?: unknown) => client()('POST', `/api/p/sessions/${id}${p}`, body ?? {}, auth) };
}

test('setup: a live study', async () => {
  owner = client();
  assert.equal((await owner('POST', '/api/auth/signup', { email: 'hard@example.com', password: 'password123', name: '  Hardy  ' })).status, 201);
  studyId = (await owner('POST', '/api/studies', { name: 'Hardening', template: 'starter' })).json.study.id;
  const detail = (await owner('GET', `/api/studies/${studyId}`)).json;
  linkToken = detail.links[0].token;
  protocolId = detail.protocols[0].id;
  const live = await owner('PATCH', `/api/studies/${studyId}`, { status: 'live' });
  assert.equal(live.status, 200, JSON.stringify(live.json));
});

test('only private-network proxies are trusted, so X-Forwarded-For cannot pick the rate-limit key', async () => {
  const trust = createApp().get('trust proxy fn') as (addr: string, i: number) => boolean;
  assert.equal(trust('127.0.0.1', 0), true, 'cloudflared / nginx on loopback');
  assert.equal(trust('172.17.0.1', 0), true, 'Docker bridge');
  assert.equal(trust('8.8.8.8', 0), false, 'a public client is never a trusted proxy');
  assert.equal(trust('203.0.113.9', 1), false);
  const { config } = await import('./lib/config.ts');
  assert.notEqual(config.trustProxy, true);
});

test('malformed and oversized bodies are client errors, not 500s', async () => {
  const c = client();
  const bad = await c('POST', '/api/auth/login', '{"email":');
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, 'Malformed request body');
  // Researcher/auth endpoints take small JSON only; the 25 MB allowance is for participant uploads.
  const big = await c('POST', '/api/auth/login', { email: 'a@example.com', password: 'x'.repeat(3 * 1024 * 1024) });
  assert.equal(big.status, 413);
  const ses = await startSession();
  const rr = await ses.post('/rrweb?seq=1', { events: [{ blob: 'x'.repeat(3 * 1024 * 1024) }] });
  assert.equal(rr.status, 200, 'participant chunks above 2 MB are still accepted');
  // Passwords are capped before they reach scrypt.
  assert.equal((await c('POST', '/api/auth/login', { email: 'hard@example.com', password: 'x'.repeat(5000) })).status, 400);
  assert.equal((await c('GET', '/api/health')).headers.get('x-content-type-options'), 'nosniff');
});

test('sign-up trims the name and a damaged password hash fails closed', async () => {
  assert.equal((await owner('GET', '/api/auth/me')).json.user.name, 'Hardy');
  assert.equal((await client()('POST', '/api/auth/signup', { email: 'blank@example.com', password: 'password123', name: '   ' })).status, 400);
  const { hashPassword, verifyPassword } = await import('./lib/auth.ts');
  const good = hashPassword('correct horse');
  assert.equal(verifyPassword('correct horse', good), true);
  assert.equal(verifyPassword('correct horse', good.slice(0, -8)), false, 'truncated hash: false, not an exception');
  assert.equal(verifyPassword('correct horse', 'scrypt$zz$zz'), false);
  assert.equal(verifyPassword('x', ''), false);
});

test('expired sign-in tokens are purged at the next sign-in', async () => {
  const userId = (await owner('GET', '/api/auth/me')).json.user.id;
  db.prepare('INSERT INTO auth_sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run('stale-token', userId, 1, 2);
  assert.equal((await client()('POST', '/api/auth/login', { email: 'hard@example.com', password: 'password123' })).status, 200);
  assert.equal(db.prepare("SELECT 1 FROM auth_sessions WHERE token = 'stale-token'").get(), undefined);
  assert.equal((await owner('GET', '/api/auth/me')).status, 200, 'live sessions are untouched');
});

test('a participant cannot record a task result as a researcher decision, or undo a real one', async () => {
  const ses = await startSession();
  const end = (seq: number, outcome: string, source?: string) => ({ seq, kind: 'task.end', t: 1, at: Date.now(), stepId: ses.taskId, data: { outcome, ...(source ? { source } : {}), startedAt: 1, endedAt: 2, durationMs: 1 } });
  const row = () => db.prepare('SELECT outcome, source FROM task_results WHERE session_id = ? AND step_id = ?').get(ses.id, ses.taskId) as { outcome: string; source: string } | undefined;

  assert.equal((await ses.post('/events', { events: [end(1, 'success', 'researcher')] })).json.accepted, 1);
  assert.deepEqual({ ...row() }, { outcome: 'success', source: 'ai' }, "'researcher' from a participant client is not kept");
  // Because it was not stored as a researcher decision, later results still update it.
  await ses.post('/events', { events: [end(2, 'failure', 'participant')] });
  assert.deepEqual({ ...row() }, { outcome: 'failure', source: 'participant' });

  // A real override (researcher API) survives both a new task.end and a task.resume from the participant.
  const over = await owner('PUT', `/api/sessions/${ses.id}/tasks/${ses.taskId}`, { outcome: 'partial' });
  assert.equal(over.status, 200, JSON.stringify(over.json));
  await ses.post('/events', { events: [end(3, 'success'), { seq: 4, kind: 'task.resume', t: 2, at: Date.now(), stepId: ses.taskId, data: {} }] });
  assert.deepEqual({ ...row() }, { outcome: 'partial', source: 'researcher' });
});

test('task.resume still clears a participant-side result', async () => {
  const ses = await startSession();
  await ses.post('/events', { events: [{ seq: 1, kind: 'task.end', t: 1, at: 1, stepId: ses.taskId, data: { outcome: 'success', source: 'participant', startedAt: 1, endedAt: 2, durationMs: 1 } }] });
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM task_results WHERE session_id = ?').get(ses.id) as { n: number }).n, 1);
  await ses.post('/events', { events: [{ seq: 2, kind: 'task.resume', t: 2, at: 2, stepId: ses.taskId, data: {} }] });
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM task_results WHERE session_id = ?').get(ses.id) as { n: number }).n, 0);
});

test('a session cannot store more recording data than its budget; retried chunks are not double-counted', async () => {
  const ses = await startSession();
  process.env.SESSION_MAX_UPLOAD_BYTES = '5000';
  try {
    const chunk = { events: [{ blob: 'x'.repeat(2000) }] };
    assert.equal((await ses.post('/rrweb?seq=1', chunk)).status, 200);
    assert.equal((await ses.post('/rrweb?seq=1', chunk)).status, 200, 'retry of the same chunk');
    assert.equal((await ses.post('/rrweb?seq=1', chunk)).status, 200);
    assert.equal((await ses.post('/rrweb?seq=2', chunk)).status, 200);
    const over = await ses.post('/rrweb?seq=3', chunk);
    assert.equal(over.status, 413);
    const audio = await fetch(`${base}/api/p/sessions/${ses.id}/audio?seq=1&track=mic`, { method: 'POST', headers: { ...ses.auth, 'Content-Type': 'audio/webm' }, body: Buffer.alloc(2000, 1) });
    assert.equal(audio.status, 413, 'audio shares the same budget');
    const { paths } = await import('./lib/paths.ts');
    assert.deepEqual(fs.readdirSync(paths.session(ses.id)).sort(), ['rrweb-000001.json', 'rrweb-000002.json']);
    // Another session has its own budget.
    assert.equal((await (await startSession()).post('/rrweb?seq=1', chunk)).status, 200);
  } finally {
    delete process.env.SESSION_MAX_UPLOAD_BYTES;
  }
});

test('a session cannot store more event data than its budget', async () => {
  const ses = await startSession();
  process.env.SESSION_MAX_EVENT_BYTES = '3500'; // room for three ~1 KB events
  try {
    const ev = (seq: number) => ({ seq, kind: 'app.custom', t: seq, at: seq, data: { blob: 'y'.repeat(1000) } });
    const a = await ses.post('/events', { events: [ev(1), ev(2), ev(2)] });
    assert.deepEqual([a.json.accepted, a.json.rejected], [2, 0], 'a duplicate seq is neither stored nor counted');
    const b = await ses.post('/events', { events: [ev(3), ev(4), ev(5)] });
    assert.deepEqual([b.json.accepted, b.json.rejected], [1, 2]);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM events WHERE session_id = ?').get(ses.id) as { n: number }).n, 3);
  } finally {
    delete process.env.SESSION_MAX_EVENT_BYTES;
  }
});

test('screen replay chunks are refused when the protocol turns screen recording off', async () => {
  const p = (await owner('GET', `/api/studies/${studyId}`)).json.protocols[0].protocol;
  assert.equal((await owner('PUT', `/api/protocols/${protocolId}`, { protocol: { ...p, consent: { ...p.consent, recordScreen: false } } })).status, 200);
  try {
    const ses = await startSession({ screen: true }); // a client that claims consent anyway
    assert.equal((await ses.post('/rrweb?seq=1', { events: [{}] })).status, 403);
  } finally {
    await owner('PUT', `/api/protocols/${protocolId}`, { protocol: p });
  }
  assert.equal((await (await startSession({ screen: false })).post('/rrweb?seq=1', { events: [{}] })).status, 403);
  assert.equal((await (await startSession()).post('/rrweb?seq=1', { events: [{}] })).status, 200);
});

test('rate limits: session starts per network, AI helpers per signed-in user', async () => {
  process.env.SESSION_RATE_LIMIT = '2';
  process.env.AI_RATE_LIMIT = '2';
  const limited = await listen(createApp());
  delete process.env.SESSION_RATE_LIMIT;
  delete process.env.AI_RATE_LIMIT;
  const root = () => urlOf(limited);
  try {
    const starts: number[] = [];
    for (let i = 0; i < 3; i++) starts.push((await client(root)('POST', `/api/p/links/${linkToken}/sessions`, startBody())).status);
    assert.deepEqual(starts, [201, 201, 429]);
    assert.equal((await client(root)('GET', `/api/p/links/${linkToken}`)).status, 200, 'loading the link is not limited');

    // Without an API key review-protocol answers with the offline lint, so nothing leaves the machine.
    const a = client(root);
    const b = client(root);
    assert.equal((await a('POST', '/api/auth/login', { email: 'hard@example.com', password: 'password123' })).status, 200);
    assert.equal((await b('POST', '/api/auth/signup', { email: 'other@example.com', password: 'password123', name: 'Other' })).status, 201);
    const protocol = (await a('GET', `/api/studies/${studyId}`)).json.protocols[0].protocol;
    const ai: number[] = [];
    for (let i = 0; i < 3; i++) ai.push((await a('POST', '/api/ai/review-protocol', { protocol })).status);
    assert.deepEqual(ai, [200, 200, 429]);
    assert.equal((await a('POST', `/api/studies/${studyId}/consent/check`, { ai: false })).status, 429, 'consent AI check shares the budget');
    assert.equal((await b('POST', '/api/ai/review-protocol', { protocol })).status, 200, 'another user (same IP) has their own budget');
  } finally {
    limited.close();
  }
});
