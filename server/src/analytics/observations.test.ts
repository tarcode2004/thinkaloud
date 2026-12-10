// Observation checklist + desktop-only requirement, end to end over HTTP on a throwaway DATA_DIR:
// protocol save → link info → session start rule → event ingest → resume → analytics → export.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { starterProtocol, type Protocol, type SessionEvent, type Step } from '@thinkaloud/shared';

// No static imports of app modules: lib/paths.ts reads DATA_DIR when it is first loaded.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-observations-test-'));
process.env.DATA_DIR = dataDir;
process.env.OPENAI_API_KEY = '';
process.env.BUILD_MODE = 'local';

let obs: typeof import('./observations.ts');
let participant: typeof import('../routes/participant.ts');
let api: http.Server;
let base = '';

before(async () => {
  const { paths } = await import('../lib/paths.ts');
  assert.equal(paths.root, dataDir, 'tests must never run against the real data directory');
  obs = await import('./observations.ts');
  participant = await import('../routes/participant.ts');
  const { createApp } = await import('../app.ts');
  api = await new Promise<http.Server>((resolve) => {
    const s = http.createServer(createApp());
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});
after(() => {
  api?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client() {
  let cookie = '';
  return async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json, text };
  };
}

const ev = (kind: string, t: number, stepId: string | null, data: Record<string, unknown> = {}): SessionEvent => ({ kind: kind as SessionEvent['kind'], t, at: 1_700_000_000_000 + t, stepId, data });
const hit = (id: string, stepId: string, t: number, over: Record<string, unknown> = {}) =>
  ev('observation', t, stepId, { kind: 'checklist', id, label: id, stepId, rule: 'click_matches', t, detail: 'x', afterAssist: false, ...over });

const steps: Step[] = [
  { id: 'intro_q', type: 'question', title: 'Warm-up', question: { id: 'q', prompt: '?', kind: 'open', required: false } },
  { id: 't1', type: 'task', title: 'Find the thread', instruction: 'x', successCriteria: 'y' },
  { id: 'look', type: 'instruction', title: 'Look around', script: 's', showApp: true },
  { id: 't2', type: 'task', title: 'Reply', instruction: 'x', successCriteria: 'y' },
];
const items = [
  { id: 'pill', label: 'Clicked a category pill', rules: [{ type: 'click_matches' as const, selector: '.pill' }] },
  { id: 'clutter', label: 'Complained about clutter', steps: ['t2'], rules: [{ type: 'said_matches' as const, pattern: 'clutter' }] },
  { id: 'modified', label: 'Noticed "Modified"', rules: [{ type: 'hover_matches' as const, text: 'Modified' }] },
];

test('session checklist: scope, first hit per step, duplicates, organic vs after a hint', () => {
  const events = [
    ev('step.enter', 0, 'intro_q'),
    ev('step.enter', 1000, 't1'),
    hit('pill', 't1', 5000),
    hit('pill', 't1', 9000, { detail: 'again' }), // the same item in the same step, logged twice (reload)
    ev('task.assist', 20_000, 't1', { level: 'general' }),
    hit('modified', 't1', 25_000, { afterAssist: true, rule: 'hover_matches' }),
    ev('step.enter', 40_000, 'look'),
    hit('pill', 'look', 41_000),
    // A session-wide noise observation of another kind is never a checklist hit.
    ev('observation', 42_000, 'look', { kind: 'turn_end', id: 'pill' }),
  ];
  const r = obs.sessionObservations(items, steps, events);
  assert.deepEqual(r.map((x) => x.id), ['pill', 'clutter', 'modified']);
  const [pill, clutter, modified] = r;
  assert.deepEqual(pill.stepIds, ['t1', 'look', 't2'], 'no scope = every step that shows the app');
  assert.deepEqual(pill.hits.map((h) => [h.stepId, h.t, h.stepTitle]), [['t1', 5000, 'Find the thread'], ['look', 41_000, 'Look around']]);
  assert.equal(pill.observed && pill.organic && pill.reached, true);
  assert.deepEqual(clutter.stepIds, ['t2']);
  assert.equal(clutter.reached, false, 'the session never got to the only step this item is watched in');
  assert.equal(clutter.observed, false);
  assert.equal(modified.observed, true);
  assert.equal(modified.organic, false, 'only seen after a hint');
  assert.equal(modified.hits[0].afterAssist, true);

  // The flag is also derived from the event log (a reloaded page no longer knows about the earlier hint).
  const derived = obs.sessionObservations(items, steps, [ev('step.enter', 0, 't1'), ev('task.assist', 100, 't1'), hit('pill', 't1', 200)]);
  assert.equal(derived[0].hits[0].afterAssist, true);
  assert.equal(derived[0].organic, false);
  // A hint in another step, or after the hit, does not count.
  const other = obs.sessionObservations(items, steps, [ev('step.enter', 0, 't1'), ev('task.assist', 100, 't2'), hit('pill', 't1', 200), ev('moderator.probe', 300, 't1')]);
  assert.equal(other[0].organic, true);

  // Sessions of older protocols: nothing to report, and hits without a snapshot item still show.
  assert.deepEqual(obs.sessionObservations(undefined, steps, [ev('step.enter', 0, 't1')]), []);
  assert.deepEqual(obs.sessionObservations(undefined, steps, [hit('gone', 't1', 5)]).map((x) => [x.id, x.observed]), [['gone', true]]);
});

test('study summary: k of n per variant, n = sessions that reached a watched step', () => {
  const s = (variantId: string, events: SessionEvent[]) => ({ variantId, observations: obs.sessionObservations(items, steps, events) });
  const sum = obs.summarizeObservations(
    [
      s('A', [ev('step.enter', 0, 't1'), hit('pill', 't1', 10)]),
      s('A', [ev('step.enter', 0, 't1'), ev('task.assist', 5, 't1'), hit('pill', 't1', 10, { afterAssist: true })]),
      s('A', [ev('step.enter', 0, 'intro_q')]), // dropped out before any watched step
      s('B', [ev('step.enter', 0, 't1'), ev('step.enter', 9, 't2'), hit('clutter', 't2', 10, { rule: 'said_matches' })]),
    ],
    [{ id: 'A', name: 'Current' }, { id: 'B', name: 'New' }],
    items,
  );
  const pill = sum.find((x) => x.id === 'pill')!;
  assert.deepEqual(pill.variants, [
    { variantId: 'A', name: 'Current', n: 2, observed: 2, organic: 1 },
    { variantId: 'B', name: 'New', n: 1, observed: 0, organic: 0 },
  ]);
  assert.deepEqual([pill.n, pill.observed, pill.organic], [3, 2, 1]);
  const clutter = sum.find((x) => x.id === 'clutter')!;
  assert.deepEqual(clutter.variants.map((v) => [v.n, v.observed]), [[0, 0], [1, 1]]);
  assert.equal(clutter.label, 'Complained about clutter');
});

test('desktop-only: only an unmistakable phone is refused by the server', () => {
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
  const android = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
  const ipad = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
  const { clearlyPhone } = participant;
  assert.equal(clearlyPhone({ userAgent: iphone, screenW: 390, screenH: 844, viewportW: 390 }), true);
  assert.equal(clearlyPhone({ userAgent: android, screenW: 412, screenH: 915, viewportW: 412, finePointer: false }), true);
  assert.equal(clearlyPhone({ userAgent: 'x', uaMobile: true, screenW: 360, screenH: 800 }), true);
  // Accepted: desktops, touch-screen laptops, tablets, a phone UA with a mouse, missing or odd data.
  assert.equal(clearlyPhone({ userAgent: mac, screenW: 1440, screenH: 900, viewportW: 1200 }), false);
  assert.equal(clearlyPhone({ userAgent: mac, screenW: 1440, screenH: 900, finePointer: true, uaMobile: false }), false);
  assert.equal(clearlyPhone({ userAgent: mac, screenW: 500, screenH: 400, viewportW: 480 }), false, 'a small desktop window is not a phone');
  assert.equal(clearlyPhone({ userAgent: ipad, screenW: 820, screenH: 1180, viewportW: 820 }), false);
  assert.equal(clearlyPhone({ userAgent: android, screenW: 412, screenH: 915, finePointer: true }), false);
  assert.equal(clearlyPhone({ userAgent: 'test', screenW: 1, screenH: 1, viewportW: 1 }), false);
  assert.equal(clearlyPhone(null), false);
});

test('over HTTP: protocol save, link info, start rule, ingest, resume, analytics and export', async () => {
  const owner = client();
  assert.equal((await owner('POST', '/api/auth/signup', { email: 'obs@example.com', password: 'password123', name: 'Obs' })).status, 201);
  const studyId = (await owner('POST', '/api/studies', { name: 'Obs study', template: 'starter' })).json.study.id as string;
  const detail = (await owner('GET', `/api/studies/${studyId}`)).json;
  const token = detail.links[0].token as string;
  const protocolId = detail.protocols[0].id as string;

  // Before: the link says nothing about requirements (older clients see exactly what they saw).
  assert.equal((await owner('PATCH', `/api/studies/${studyId}`, { status: 'live' })).status, 200);
  assert.equal('requirements' in (await client()('GET', `/api/p/links/${token}`)).json, false);

  const proto: Protocol = starterProtocol();
  proto.consent.ageGate = false;
  const task = proto.steps.find((s) => s.type === 'task')!;
  proto.observations = [
    { id: 'pill', label: 'Clicked a category pill', rules: [{ type: 'click_matches', selector: '.pill' }, { type: 'hover_matches', selector: '.pill', minMs: 800 }] },
    { id: 'clutter', label: 'Complained about clutter', steps: [task.id], rules: [{ type: 'said_matches', pattern: 'overwhelm|clutter|too much' }] },
  ];
  proto.requirements = { desktopOnly: true };
  const bad = await owner('PUT', `/api/protocols/${protocolId}`, { protocol: { ...proto, observations: [{ id: 'x', label: 'X', rules: [{ type: 'said_matches', pattern: '(a+)+' }] }] } });
  assert.equal(bad.status, 400, 'a catastrophic pattern is refused');
  const saved = await owner('PUT', `/api/protocols/${protocolId}`, { protocol: proto });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.deepEqual(saved.json.protocol.protocol.observations, proto.observations);
  assert.deepEqual(saved.json.protocol.protocol.requirements, { desktopOnly: true });

  const info = (await client()('GET', `/api/p/links/${token}`)).json;
  assert.deepEqual(info.requirements, { desktopOnly: true });
  assert.equal(info.observations, undefined, 'the checklist is never part of the public link info');

  // Start rule.
  const consent = { version: '1', acceptedAt: Date.now(), audio: false, screen: true, eyeTracking: false, ageConfirmed: true };
  const desktop = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/126', viewportW: 1280, viewportH: 800, screenW: 1920, screenH: 1080, dpr: 1, timezone: 'UTC', language: 'en', finePointer: true, maxTouchPoints: 10, uaMobile: false };
  const phone = { ...desktop, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148 Safari/604.1', viewportW: 390, viewportH: 760, screenW: 390, screenH: 844, finePointer: false, maxTouchPoints: 5, uaMobile: true };
  const { db } = await import('../db.ts');
  const count = () => (db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE study_id = ?').get(studyId) as { n: number }).n;
  const refused = await client()('POST', `/api/p/links/${token}/sessions`, { urlParams: {}, device: phone, consent });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.details.reason, 'desktop_required');
  assert.equal(count(), 0, 'no session is created, so it never counts against the participant limit');
  // The owner's preview is only warned in the browser, never refused.
  assert.equal((await owner('POST', `/api/p/links/${token}/sessions`, { urlParams: {}, device: phone, consent, preview: true })).status, 201);

  const start = async () => {
    const anon = client();
    const r = await anon('POST', `/api/p/links/${token}/sessions`, { urlParams: {}, device: desktop, consent });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const auth = { 'X-Session-Secret': r.json.secret as string };
    const id = r.json.session.id as string;
    return { id, r, post: (p: string, body?: unknown) => anon('POST', `/api/p/sessions/${id}${p}`, body ?? {}, auth), get: (p: string) => anon('GET', `/api/p/sessions/${id}${p}`, undefined, auth) };
  };
  const a = await start();
  assert.equal(a.r.json.session.device.finePointer, true, 'the new device fields are stored');
  assert.deepEqual(a.r.json.protocol.observations, proto.observations, 'the participant client gets the checklist to evaluate');
  const b = await start();
  const c = await start(); // begins, but never reaches the task
  for (const s of [a, b, c]) assert.equal((await s.post('/begin')).status, 200);

  const stepIds = (a.r.json.steps as Step[]).map((s) => s.id);
  const taskIndex = stepIds.indexOf(task.id);
  const seq = (list: SessionEvent[]) => list.map((e, i) => ({ ...e, seq: i + 1 }));
  // A: clicks a pill unprompted, hovers (new event kind), says "cluttered" after a hint.
  let r = await a.post('/events', {
    events: seq([
      ev('step.enter', 100, task.id, { index: taskIndex, type: 'task', title: task.title }),
      ev('app.hover', 900, task.id, { el: { selector: 'a.pill', tag: 'a', text: 'Design', interactive: true }, dwellMs: 420, x: 10, y: 10, vw: 1000, vh: 700, path: '/', watch: ['.pill'], region: true }),
      ev('app.click', 1000, task.id, { x: 1, y: 1, pageX: 1, pageY: 1, vw: 1000, vh: 700, path: '/', el: { selector: 'a.pill', tag: 'a', text: 'Design', interactive: true }, watch: ['.pill'] }),
      hit('pill', task.id, 1000, { label: 'Clicked a category pill', detail: 'Design' }),
      ev('task.assist', 5000, task.id, { level: 'general', text: 'Take your time.' }),
      hit('clutter', task.id, 9000, { label: 'Complained about clutter', rule: 'said_matches', detail: 'cluttered', afterAssist: true }),
    ]),
  });
  assert.deepEqual([r.status, r.json.accepted, r.json.rejected], [200, 6, 0], 'app.hover and the observation payload are accepted');
  // B: reaches the task, does none of it.
  r = await b.post('/events', { events: seq([ev('step.enter', 100, task.id, { index: taskIndex, type: 'task', title: task.title })]) });
  assert.equal(r.json.accepted, 1);
  r = await c.post('/events', { events: seq([ev('step.enter', 50, stepIds[0], { index: 0, type: 'instruction', title: 'x' })]) });
  assert.equal(r.json.accepted, 1);

  // Resume: what is already logged is reported, so the reloaded page does not log it again.
  const resumed = await a.get('/resume');
  assert.equal(resumed.status, 200, JSON.stringify(resumed.json));
  assert.deepEqual(resumed.json.progress.observed, [{ id: 'pill', stepId: task.id }, { id: 'clutter', stepId: task.id }]);
  assert.equal((await b.get('/resume')).json.progress.observed, undefined);
  // …and a duplicate that slips through anyway is counted once.
  r = await a.post('/events', { events: [{ ...hit('pill', task.id, 30_000, { label: 'Clicked a category pill', afterAssist: true }), seq: 5000 }] });
  assert.equal(r.json.accepted, 1);

  // Session detail.
  const sd = (await owner('GET', `/api/sessions/${a.id}`)).json;
  assert.deepEqual(sd.observations.map((o: any) => [o.id, o.observed, o.organic, o.hits.length]), [['pill', true, true, 1], ['clutter', true, false, 1]]);
  assert.deepEqual([sd.observations[0].hits[0].t, sd.observations[0].hits[0].stepTitle, sd.observations[0].hits[0].afterAssist], [1000, task.title, false]);
  assert.equal(sd.observations[1].hits[0].detail, 'cluttered');
  assert.deepEqual((await owner('GET', `/api/sessions/${b.id}`)).json.observations.map((o: any) => [o.reached, o.observed]), [[true, false], [true, false]]);

  // Study analytics: k of n, with n = sessions that reached a watched step (c never did; previews excluded).
  const an = (await owner('GET', `/api/studies/${studyId}/analytics`)).json;
  assert.deepEqual(an.observations.map((o: any) => [o.id, o.label, o.n, o.observed, o.organic]), [['pill', 'Clicked a category pill', 2, 1, 1], ['clutter', 'Complained about clutter', 2, 1, 0]]);
  assert.deepEqual(an.observations[0].variants.map((v: any) => [v.n, v.observed, v.organic]), [[2, 1, 1]]);

  // Export: one 0/1 column per item plus its _organic companion; empty when no watched step was reached.
  const rows = (await owner('GET', `/api/studies/${studyId}/export?table=sessions&format=json`)).json as Record<string, unknown>[];
  const row = (id: string) => rows.find((x) => x.sessionId === id)!;
  assert.deepEqual([row(a.id).obs_pill, row(a.id).obs_pill_organic, row(a.id).obs_clutter, row(a.id).obs_clutter_organic], [1, 1, 1, 0]);
  assert.deepEqual([row(b.id).obs_pill, row(b.id).obs_pill_organic, row(b.id).obs_clutter, row(b.id).obs_clutter_organic], [0, 0, 0, 0]);
  assert.deepEqual([row(c.id).obs_pill, row(c.id).obs_pill_organic], [null, null]);
  const csv = (await owner('GET', `/api/studies/${studyId}/export?table=sessions`)).text;
  assert.match(csv.split('\r\n')[0], /,obs_pill,obs_pill_organic,obs_clutter,obs_clutter_organic$/);

  // A study without a checklist is unchanged: no columns, an empty list.
  const plainId = (await owner('POST', '/api/studies', { name: 'Plain', template: 'starter' })).json.study.id as string;
  assert.deepEqual((await owner('GET', `/api/studies/${plainId}/analytics`)).json.observations, []);
});
