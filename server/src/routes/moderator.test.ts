// Human-moderated sessions: link mode → session flag, the sync / command channel, the moderator console API.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-moderator-'));
process.env.SESSION_SECRET = 'test-secret';
process.env.OPENAI_API_KEY = '';
process.env.REALTIME_BASE_URL = '';
process.env.REALTIME_API_KEY = '';
process.env.STRIPE_SECRET_KEY = '';

const { createApp } = await import('../app.ts');
const { db } = await import('../db.ts');
const { ingestEvents } = await import('./participant.ts');

const server = createApp().listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => server.close());

async function call(method: string, url: string, opts: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(opts.cookie ? { Cookie: opts.cookie } : {}), ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json().catch(() => null)) as any, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0] };
}

const signup = await call('POST', '/api/auth/signup', { body: { email: 'mod@test.dev', password: 'correct horse battery', name: 'Owner' } });
const cookie = signup.cookie;
const study = (await call('POST', '/api/studies', { cookie, body: { name: 'Moderated study' } })).body;
const studyId: string = study.study.id;
const detail0 = (await call('GET', `/api/studies/${studyId}`, { cookie })).body;

const proto = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../../../examples/stacky/protocol.json'), 'utf8'));
const steps = proto.steps;
const taskStep = steps.find((s: { type: string }) => s.type === 'task');

/** A session row as the start route would store it (the consent flow is covered elsewhere). */
function addSession(id: string, linkId: string, moderated: boolean) {
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare(
    `INSERT INTO sessions (id, study_id, variant_id, link_id, secret, participant_code, status, consent, device, url_params, step_order, steps, protocol_snapshot, preview, created_at, started_at, moderated)
     VALUES (?, ?, 'var_x', ?, 'sec', ?, 'in_progress', '{}', '{}', '{}', ?, ?, ?, 0, ?, ?, ?)`,
  ).run(id, studyId, linkId, `P-${id.slice(-4)}`, JSON.stringify(steps.map((s: { id: string }) => s.id)), JSON.stringify(steps), JSON.stringify(proto), Date.now(), Date.now(), moderated ? 1 : 0);
  db.exec('PRAGMA foreign_keys = ON');
}

test('links carry a mode; the study gets a moderator link that can be rotated and turned off', async () => {
  assert.equal(detail0.moderatorUrl, null);
  assert.equal(detail0.links[0].mode, 'ai');
  const made = await call('POST', `/api/studies/${studyId}/links`, { cookie, body: { name: 'In person', mode: 'moderated' } });
  assert.equal(made.status, 201);
  assert.equal(made.body.link.mode, 'moderated');
  const patched = await call('PATCH', `/api/links/${detail0.links[0].id}`, { cookie, body: { mode: 'moderated' } });
  assert.equal(patched.body.link.mode, 'moderated');
  await call('PATCH', `/api/links/${detail0.links[0].id}`, { cookie, body: { mode: 'ai' } });

  const info = await call('GET', `/api/p/links/${made.body.link.token}`);
  assert.equal(info.body.moderated, true);
  assert.equal((await call('GET', `/api/p/links/${detail0.links[0].token}`)).body.moderated, undefined);

  const a = await call('POST', `/api/studies/${studyId}/moderator-link`, { cookie });
  assert.match(a.body.url, /\/m\/[\w-]{20,}$/);
  const b = await call('POST', `/api/studies/${studyId}/moderator-link`, { cookie });
  assert.notEqual(a.body.url, b.body.url);
  assert.equal((await call('GET', `/api/m/${a.body.url.split('/m/')[1]}`)).status, 404, 'the old link stops working');
  assert.equal((await call('GET', `/api/studies/${studyId}`, { cookie })).body.moderatorUrl, b.body.url);
  assert.equal((await call('POST', `/api/studies/${studyId}/moderator-link`)).status, 401, 'needs the owner');
});

test('console: lists sessions, shows the script, queues commands; the page picks them up once', async () => {
  const url: string = (await call('POST', `/api/studies/${studyId}/moderator-link`, { cookie })).body.url;
  const token = url.split('/m/')[1];
  const linkId: string = detail0.links[0].id;
  addSession('ses_mod1', linkId, true);
  addSession('ses_ai01', linkId, false);

  const list = await call('GET', `/api/m/${token}`);
  assert.equal(list.status, 200);
  assert.equal(list.body.studyName, 'Moderated study');
  assert.equal(list.body.participantLinks.length, 1);
  assert.deepEqual(list.body.sessions.map((s: { id: string }) => s.id).sort(), ['ses_ai01', 'ses_mod1']);
  assert.equal(list.body.sessions.find((s: { id: string }) => s.id === 'ses_mod1').live, false);

  // No state yet: not connected.
  let d = await call('GET', `/api/m/${token}/sessions/ses_mod1`);
  assert.equal(d.status, 200);
  assert.equal(d.body.state, null);
  assert.equal(d.body.steps.length, steps.length);
  assert.equal(typeof d.body.protocol.intro, 'string');

  // Commands: validated, refused for AI sessions and unknown tokens.
  assert.equal((await call('POST', `/api/m/${token}/sessions/ses_mod1/commands`, { body: { command: { type: 'explode' } } })).status, 400);
  assert.equal((await call('POST', `/api/m/${token}/sessions/ses_ai01/commands`, { body: { command: { type: 'next' } } })).status, 409);
  assert.equal((await call('POST', `/api/m/nope-nope-nope-nope-nope/sessions/ses_mod1/commands`, { body: { command: { type: 'next' } } })).status, 404);
  const c1 = await call('POST', `/api/m/${token}/sessions/ses_mod1/commands`, { body: { command: { type: 'next' } } });
  const c2 = await call('POST', `/api/m/${token}/sessions/ses_mod1/commands`, { body: { command: { type: 'task_end', outcome: 'success' } } });
  assert.equal(c1.status, 201);
  assert.ok(c2.body.id > c1.body.id);
  assert.equal((await call('GET', `/api/m/${token}/sessions/ses_mod1`)).body.pendingCommands, 2);

  // The page syncs: needs the session secret; reports its state; gets both commands in order.
  const state = { index: 0, total: steps.length, stepId: steps[0].id, taskPhase: null, taskStartedAt: null, taskOutcome: null, assists: { general: 0, direct: 0 }, paused: false, ended: false, appVisible: false, appStatus: 'ready', appPath: '/', recording: true, mic: true, transcription: 'on', eyeTracking: false, answers: {}, ruleHit: null };
  assert.equal((await call('POST', '/api/p/sessions/ses_mod1/sync', { body: { state, ack: 0 } })).status, 403);
  const h = { 'X-Session-Secret': 'sec' };
  const s1 = await call('POST', '/api/p/sessions/ses_mod1/sync', { headers: h, body: { state, ack: 0 } });
  assert.deepEqual(s1.body.commands.map((c: { command: { type: string } }) => c.command.type), ['next', 'task_end']);
  // Not acknowledged yet (e.g. the page reloaded): delivered again.
  assert.equal((await call('POST', '/api/p/sessions/ses_mod1/sync', { headers: h, body: { state, ack: 0 } })).body.commands.length, 2);
  // Acknowledged: gone.
  const s3 = await call('POST', '/api/p/sessions/ses_mod1/sync', { headers: h, body: { state: { ...state, index: 1 }, ack: c2.body.id } });
  assert.deepEqual(s3.body.commands, []);

  d = await call('GET', `/api/m/${token}/sessions/ses_mod1`);
  assert.equal(d.body.pendingCommands, 0);
  assert.equal(d.body.state.index, 1);
  assert.equal(d.body.session.live, true);
  assert.equal(d.body.session.stepTitle, steps[1].title);

  // A session of another study is not reachable through this link.
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare("INSERT INTO sessions (id, study_id, variant_id, link_id, secret, participant_code, status, consent, device, url_params, step_order, steps, preview, created_at) VALUES ('ses_other', 'std_other', 'v', 'l', 's', 'P-OTHR', 'in_progress', '{}', '{}', '{}', '[]', '[]', 0, 1)").run();
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal((await call('GET', `/api/m/${token}/sessions/ses_other`)).status, 404);
});

test('moderated sessions: the moderator\'s task outcome is the researcher\'s, stays editable, and notes / feed show up', async () => {
  const token = String((db.prepare('SELECT moderator_token FROM studies WHERE id = ?').get(studyId) as { moderator_token: string }).moderator_token);
  const now = Date.now();
  const end = (seq: number, outcome: string) => ({ seq, kind: 'task.end', t: 1000 * seq, at: now, stepId: taskStep.id, data: { outcome, source: 'participant', startedAt: now - 5000, endedAt: now, durationMs: 5000, by: 'moderator' } });
  ingestEvents('ses_mod1', [
    { seq: 1, kind: 'step.enter', t: 100, at: now, stepId: taskStep.id, data: { index: 1, type: 'task', title: taskStep.title } },
    { seq: 2, kind: 'app.click', t: 200, at: now, stepId: taskStep.id, data: { el: { tag: 'button', text: 'Evidence', selector: 'button', interactive: true } } },
    { seq: 3, kind: 'transcript.participant', t: 300, at: now, stepId: taskStep.id, data: { text: 'I think this shows other posts.', source: 'voice' } },
    { seq: 4, kind: 'transcript.participant', t: 310, at: now, stepId: taskStep.id, data: { text: 'Thank you.', source: 'voice', noise: true } },
    { seq: 5, kind: 'observation', t: 400, at: now, stepId: taskStep.id, data: { kind: 'moderator_note', note: 'Hesitated at the pills' } },
    end(6, 'failure'),
  ]);
  const row = () => db.prepare('SELECT outcome, source FROM task_results WHERE session_id = ? AND step_id = ?').get('ses_mod1', taskStep.id) as { outcome: string; source: string } | undefined;
  assert.deepEqual({ ...row() }, { outcome: 'failure', source: 'researcher' });
  ingestEvents('ses_mod1', [end(7, 'success')]);
  assert.equal(row()?.outcome, 'success', 'the moderator can correct it');
  ingestEvents('ses_mod1', [{ seq: 8, kind: 'task.resume', t: 9000, at: now, stepId: taskStep.id, data: {} }]);
  assert.equal(row(), undefined, 'and reopen the task');

  // An AI-moderated session can never claim a researcher decision.
  ingestEvents('ses_ai01', [end(1, 'success')]);
  assert.equal((db.prepare('SELECT source FROM task_results WHERE session_id = ?').get('ses_ai01') as { source: string }).source, 'participant');

  const d = (await call('GET', `/api/m/${token}/sessions/ses_mod1`)).body;
  assert.deepEqual(d.notes.map((n: { text: string }) => n.text), ['Hesitated at the pills']);
  const texts: string[] = d.feed.map((f: { text: string }) => f.text);
  assert.ok(texts.includes('Clicked “Evidence” (button)'));
  assert.ok(texts.includes('I think this shows other posts.'));
  assert.ok(!texts.includes('Thank you.'), 'noise is left out');

  // Ended sessions take no more commands.
  db.prepare("UPDATE sessions SET status = 'completed', ended_at = ? WHERE id = 'ses_mod1'").run(now);
  assert.equal((await call('POST', `/api/m/${token}/sessions/ses_mod1/commands`, { body: { command: { type: 'next' } } })).status, 409);
  assert.deepEqual((await call('POST', '/api/p/sessions/ses_mod1/sync', { headers: { 'X-Session-Secret': 'sec' }, body: { state: {}, ack: 0 } })).body.commands, []);
});
