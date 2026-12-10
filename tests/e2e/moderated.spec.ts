// Human-moderated sessions (no AI voice) against local mocks only: the realtime layer is
// tests/e2e/mockRealtime.ts and the token endpoint is answered by the test. Nothing reaches OpenAI or
// the production voice server.
//
//   npx playwright test tests/e2e/moderated.spec.ts
//
// Ports: API 4890, app host 4891, Vite 5890; DATA_DIR ./data-moderated.
//
// Opt-in check of the real transcription path, MODERATED_REAL_STT=1 (ports 4895/4896/5895): the test
// server is pointed at the speech server already running on this machine (REALTIME_* from the root
// .env, OPENAI_API_KEY blank) and a recorded sentence is played into the microphone. Only the speech
// server's local speech-to-text runs: the page never requests a response, so no language model is called.
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { MOCK_REALTIME } from './mockRealtime.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const REAL = process.env.MODERATED_REAL_STT === '1';
const API_PORT = REAL ? '4895' : '4890';
const APP_PORT = REAL ? '4896' : '4891';
const WEB_PORT = REAL ? '5895' : '5890';
/** REALTIME_* of the root .env (the local speech server), for the opt-in test only. */
function realtimeEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(path.join(path.resolve(import.meta.dirname, '../..'), '.env'), 'utf8').split('\n')) {
    const m = /^(REALTIME_[A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}
const API = `http://localhost:${API_PORT}`;
const WEB = `http://localhost:${WEB_PORT}`;
const CHROME = path.join(os.homedir(), '.cache/ms-playwright/chromium-1234/chrome-linux/chrome');
const FIX = path.join(ROOT, 'tests/fixtures');
const OUT = path.join(ROOT, 'tests/e2e/participant-screens');

const procs: ChildProcess[] = [];
const env = { ...process.env, OPENAI_API_KEY: '', REALTIME_BASE_URL: '', REALTIME_PUBLIC_URL: '', REALTIME_API_KEY: '', STRIPE_SECRET_KEY: '' };
async function up(url: string) {
  try {
    return (await fetch(url)).status < 500;
  } catch {
    return false;
  }
}
async function waitUp(url: string, ms = 90_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await up(url)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${url} did not come up`);
}

let cookie = '';
async function call<T>(method: string, url: string, body?: unknown, raw?: BodyInit, auth = true): Promise<T> {
  const res = await fetch(API + url, {
    method,
    headers: { ...(auth && cookie ? { cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} → ${res.status} ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}

const PROTOCOL = {
  schemaVersion: 1,
  title: 'Lumen Home usability study',
  researchGoals: ['Can people find a product?'],
  productContext: 'Lumen Home is an online shop.',
  intro: 'Thanks for joining. We are testing the website, not you. Please think aloud as you go.',
  closing: "That's everything. Thank you.",
  moderation: { style: 'think_aloud_concurrent', probingLevel: 'none', allowClosedQuestions: false, silencePromptSeconds: 0, maxProbesPerStep: 0, probeOnBehavior: false, language: 'en', voice: 'marin', tone: 'neutral', customRules: [], allowTextFallback: false },
  consent: { text: '## Before we start\n\nWe record your voice and clicks.', storeAudio: false, recordScreen: false, offerEyeTracking: false, ageGate: true, version: '1' },
  steps: [
    { id: 'baseline', type: 'question', title: 'Baseline', question: { id: 'habit', prompt: 'How often do you shop online?', kind: 'open', required: false } },
    {
      id: 'task_find',
      type: 'task',
      title: 'Find a lamp',
      instruction: 'Imagine you want a new lamp for your desk. Find the Aurora desk lamp.',
      successCriteria: 'Opens the Aurora lamp page.',
      successRules: [{ type: 'url_matches', pattern: '/c/lighting' }],
      timeLimitSec: 600,
      probes: ['What were you looking for first?'],
      askSEQ: true,
      startPath: '/',
      assistance: { generalPrompts: ['What are you looking for right now?'], directCue: 'Point at Lighting.' },
    },
    { id: 'debrief', type: 'interview', title: 'Debrief', goal: 'Overall impression', questions: ['How would you describe this shop to a friend?'], maxFollowUps: 0 },
  ],
  randomizeTasks: false,
  estimatedMinutes: 5,
};

let browser: Browser;
let studyId = '';
let partToken = '';
let modToken = '';
test.use({ screenshot: 'off' });
test.beforeAll(async () => {
  test.setTimeout(240_000);
  if (!(await up(`${API}/api/health`))) {
    procs.push(spawn('npx', ['tsx', 'src/index.ts'], { cwd: path.join(ROOT, 'server'), env: { ...env, ...(REAL ? realtimeEnv() : {}), OPENAI_API_KEY: '', PORT: API_PORT, APP_HOST_PORT: APP_PORT, APP_HOST_URL: `http://localhost:${APP_PORT}`, PUBLIC_URL: WEB, DATA_DIR: REAL ? './data-moderated-real' : './data-moderated', BUILD_MODE: 'local', SESSION_SECRET: 'mock-tests' }, stdio: 'inherit', detached: true }));
    await waitUp(`${API}/api/health`);
  }
  if (!(await up(`${WEB}/`))) {
    procs.push(spawn('npx', ['vite', '--port', WEB_PORT, '--strictPort'], { cwd: path.join(ROOT, 'web'), env: { ...env, PORT: API_PORT, VITE_NO_HMR: '1' }, stdio: 'inherit', detached: true }));
    await waitUp(`${WEB}/`);
  }
  await call('POST', '/api/auth/signup', { email: `moderated-${Date.now()}@example.com`, password: 'password123', name: 'Mock Researcher' });
  const { study } = await call<{ study: { id: string } }>('POST', '/api/studies', { name: 'Moderated mock', template: 'blank' });
  studyId = study.id;
  const detail = await call<{ protocols: { id: string }[]; variants: { id: string }[] }>('GET', `/api/studies/${studyId}`);
  await call('PUT', `/api/protocols/${detail.protocols[0].id}`, { protocol: PROTOCOL });
  const zip = new AdmZip();
  zip.addLocalFile(path.join(ROOT, 'tests/mocks/shop-app/index.html'));
  const fd = new FormData();
  fd.append('name', 'Lumen shop');
  fd.append('file', new Blob([new Uint8Array(zip.toBuffer())], { type: 'application/zip' }), 'shop.zip');
  let { app } = await call<{ app: { id: string; status: string } }>('POST', `/api/studies/${studyId}/apps`, undefined, fd);
  for (let i = 0; i < 120 && app.status !== 'ready'; i++) {
    if (app.status === 'failed') throw new Error('app build failed');
    await new Promise((r) => setTimeout(r, 500));
    ({ app } = await call<{ app: typeof app }>('GET', `/api/apps/${app.id}`));
  }
  await call('PATCH', `/api/variants/${detail.variants[0].id}`, { appId: app.id });
  await call('PATCH', `/api/studies/${studyId}`, { status: 'live' });
  partToken = (await call<{ link: { token: string } }>('POST', `/api/studies/${studyId}/links`, { name: 'In person', mode: 'moderated' })).link.token;
  modToken = (await call<{ url: string }>('POST', `/api/studies/${studyId}/moderator-link`, {})).url.split('/m/')[1];
  browser = await chromium.launch({
    headless: true,
    executablePath: fs.existsSync(CHROME) ? CHROME : undefined,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${path.join(FIX, 'fake-mic.wav')}`, '--autoplay-policy=no-user-gesture-required'],
  });
});
test.afterAll(async () => {
  await browser?.close();
  for (const p of procs) {
    try {
      process.kill(-p.pid!, 'SIGTERM');
    } catch {
      p.kill('SIGTERM');
    }
  }
});

type LogEvent = { kind: string; t: number; stepId?: string; data: Record<string, unknown> };
const log = (page: Page) => page.evaluate(() => ((window as unknown as { __taRunner?: { queue: { log: unknown[] } } }).__taRunner?.queue.log ?? []) as LogEvent[]);
const says = (page: Page, text: string) => page.evaluate((t) => (window as unknown as { __mockRt: { userSays: (t: string) => Promise<void> } }).__mockRt.userSays(t), text);
const cmd = (sid: string, command: Record<string, unknown>) => call<{ id: number }>('POST', `/api/m/${modToken}/sessions/${sid}/commands`, { command }, undefined, false);
type Detail = { session: { live: boolean; status: string }; state: null | { index: number; taskPhase: string | null; taskOutcome: string | null; transcription: string; ruleHit: string | null; assists: { general: number; direct: number }; answers: Record<string, { value?: number; text?: string }> }; feed: { text: string }[]; notes: { text: string }[]; pendingCommands: number };
const detailOf = (sid: string) => call<Detail>('GET', `/api/m/${modToken}/sessions/${sid}`, undefined, undefined, false);

async function participant() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone', 'camera'] });
  await context.addInitScript(MOCK_REALTIME);
  const outside: string[] = [];
  await context.route('https://api.openai.com/**', (r) => {
    outside.push(r.request().url());
    return r.abort('blockedbyclient');
  });
  let tokens = 0;
  await context.route('**/api/p/sessions/*/realtime-token', (r) => {
    tokens++;
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ value: 'ek_mock', expiresAt: 0, model: 'mock-realtime', voice: 'marin', transcription: { model: 'mock-transcribe', language: 'en' }, callsUrl: 'https://api.openai.com/v1/realtime/calls' }) });
  });
  // (The SDP exchange of the mock goes to the callsUrl: answered locally.)
  await context.unroute('https://api.openai.com/**');
  await context.route('https://api.openai.com/**', (r) => {
    if (r.request().url().endsWith('/v1/realtime/calls')) return r.fulfill({ status: 200, contentType: 'application/sdp', body: 'v=0 mock-answer' });
    outside.push(r.request().url());
    return r.abort('blockedbyclient');
  });
  const page = await context.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log(`[participant:${m.type()}] ${m.text()}`);
  });
  return { context, page, outside, tokens: () => tokens };
}

test('a person moderates: no AI turn is ever requested; the page records, transcribes and obeys the console', async () => {
  test.skip(REAL, 'mock test');
  const { context, page, outside } = await participant();
  await page.goto(`${WEB}/s/${partToken}`);
  await expect(page.getByTestId('landing')).toContainText('a researcher is with you');
  await page.getByTestId('get-started').click();
  await expect(page.getByTestId('opt-voice')).toBeVisible();
  await expect(page.getByTestId('consent')).toContainText('Record what is said during the session');
  await page.getByTestId('opt-age').click();
  await page.getByTestId('accept-consent').click();
  await expect(page.getByTestId('device-check')).toContainText('Check your microphone');
  await expect(page.getByTestId('mic-meter')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('device-continue')).toBeEnabled({ timeout: 20_000 });
  await page.getByTestId('device-continue').click();

  const session = page.getByTestId('session');
  await expect(session).toHaveAttribute('data-moderated', '1', { timeout: 20_000 });
  await expect(session).toHaveAttribute('data-mode', 'manual');
  await expect(session).toHaveAttribute('data-step', 'intro');
  await expect(page.getByTestId('manual-panel')).toContainText('Your moderator will get you started.');
  await expect(page.getByTestId('im-done')).toHaveCount(0);
  await expect(page.getByTestId('mute')).toHaveCount(0);

  // The console sees it, live, with transcription on.
  const { sessions } = await call<{ sessions: { id: string; live: boolean; moderated: boolean }[] }>('GET', `/api/m/${modToken}`, undefined, undefined, false);
  const sid = sessions[0].id;
  await expect.poll(async () => (await detailOf(sid)).state?.transcription, { timeout: 20_000 }).toBe('on');
  expect((await detailOf(sid)).session.live).toBe(true);

  // Next → the question step: nothing is asked on screen.
  await cmd(sid, { type: 'next' });
  await expect(session).toHaveAttribute('data-step', 'baseline', { timeout: 8000 });
  await expect(page.getByTestId('question-card')).toHaveCount(0);
  await expect(page.getByTestId('manual-panel')).toContainText('Your moderator will take you through this part.');

  // What is said in the room is transcribed.
  await says(page, 'I shop online about once a week.');
  await expect.poll(async () => (await log(page)).some((e) => e.kind === 'transcript.participant' && /once a week/.test(String(e.data.text)) && e.data.room === true), { timeout: 10_000 }).toBe(true);
  await cmd(sid, { type: 'answer', stepId: 'baseline', questionId: 'habit', text: 'Weekly' });

  // Next → the task: shown in the panel; the clock waits for the first click (or the moderator).
  await cmd(sid, { type: 'next' });
  await expect(session).toHaveAttribute('data-step', 'task_find', { timeout: 8000 });
  await expect(session).toHaveAttribute('data-app-visible', '1');
  await expect(session).toHaveAttribute('data-task-phase', 'briefing');
  await expect(page.getByTestId('task-instruction-text')).toContainText('Find the Aurora desk lamp');
  await page.waitForTimeout(2500);
  await expect(session).toHaveAttribute('data-task-phase', 'briefing'); // no timer by itself
  const app = page.frameLocator('[data-testid=app-frame]');
  await app.locator('a[href="/c/furniture"]').click();
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 8000 });

  // A hint, then the success rule matches: the moderator is told, the task goes on.
  await cmd(sid, { type: 'assist', level: 'general', text: 'What are you looking for right now?' });
  await app.locator('a[href="/c/lighting"]').click();
  await expect.poll(async () => (await detailOf(sid)).state?.ruleHit ?? null, { timeout: 10_000 }).not.toBeNull();
  await expect(session).toHaveAttribute('data-task-phase', 'active');
  await expect.poll(async () => (await detailOf(sid)).state?.assists.general, { timeout: 8000 }).toBe(1);

  // Outcome from the console; the app stays on screen; the outcome can be corrected.
  await cmd(sid, { type: 'task_end', outcome: 'partial' });
  await expect(session).toHaveAttribute('data-task-phase', 'post', { timeout: 8000 });
  await expect(session).toHaveAttribute('data-app-visible', '1');
  await cmd(sid, { type: 'task_end', outcome: 'success' });
  await cmd(sid, { type: 'answer', stepId: 'task_find', questionId: 'seq', value: 3 });
  await cmd(sid, { type: 'note', text: 'Went to furniture first' });
  await expect.poll(async () => (await detailOf(sid)).state?.taskOutcome, { timeout: 8000 }).toBe('success');
  await expect.poll(async () => (await detailOf(sid)).notes.map((n) => n.text), { timeout: 15_000 }).toEqual(['Went to furniture first']);
  const d = await detailOf(sid);
  expect(Object.values(d.state!.answers).some((a) => a.value === 3)).toBe(true);
  expect(d.feed.some((f) => /Clicked “Lighting”/.test(f.text))).toBe(true);
  expect(d.feed.some((f) => /once a week/.test(f.text))).toBe(true);

  // Pause / resume from the console.
  await cmd(sid, { type: 'pause' });
  await expect(page.getByTestId('paused')).toBeVisible({ timeout: 8000 });
  await cmd(sid, { type: 'resume' });
  await expect(page.getByTestId('paused')).toHaveCount(0, { timeout: 8000 });

  // Back and forward; the on-screen Next works too (a moderator sitting next to the participant).
  await cmd(sid, { type: 'prev' });
  await expect(session).toHaveAttribute('data-step', 'baseline', { timeout: 8000 });
  await cmd(sid, { type: 'goto', index: 2 });
  await expect(session).toHaveAttribute('data-step', 'debrief', { timeout: 8000 });
  await page.getByTestId('moderated-next').click();
  await expect(session).toHaveAttribute('data-step', 'closing', { timeout: 8000 });
  fs.mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: path.join(OUT, 'moderated-closing.png') });

  // Never a model turn: no response.create, no instructions, no tools were sent to the speech server.
  const sent = await page.evaluate(() => (window as unknown as { __mockRt: { sent: { type: string; session?: { instructions?: string; tools?: unknown[] } }[] } }).__mockRt.sent.map((e) => ({ type: e.type, instructions: Boolean(e.session?.instructions), tools: Boolean(e.session?.tools?.length) })));
  expect(sent.filter((e) => e.type === 'response.create')).toEqual([]);
  expect(sent.some((e) => e.instructions || e.tools)).toBe(false);
  expect(sent.some((e) => e.type === 'session.update')).toBe(true);
  expect(outside).toEqual([]);

  await cmd(sid, { type: 'next' }); // at the closing: ends the session
  await expect(page.getByTestId('done')).toBeVisible({ timeout: 30_000 });

  const res = await call<{ session: { status: string; moderated?: boolean }; answers: { questionId: string; value?: number; text?: string }[]; taskResults: { stepId: string; outcome: string; source: string; completionScore?: number }[] }>('GET', `/api/sessions/${sid}`);
  expect(res.session.status).toBe('completed');
  expect(res.taskResults).toHaveLength(1);
  expect(res.taskResults[0]).toMatchObject({ stepId: 'task_find', outcome: 'success', source: 'researcher' });
  expect(res.answers.find((a) => a.questionId === 'seq')?.value).toBe(3);
  expect(res.answers.find((a) => a.questionId === 'habit')?.text).toBe('Weekly');
  expect((await detailOf(sid)).session.status).toBe('completed');
  await context.close();
});

test('the moderator console (another device) lists the session and drives it', async () => {
  test.skip(REAL, 'mock test');
  const { context, page } = await participant();
  await page.goto(`${WEB}/s/${partToken}`);
  await page.getByTestId('get-started').click();
  await page.getByTestId('opt-age').click();
  await page.getByTestId('accept-consent').click();
  await expect(page.getByTestId('device-continue')).toBeEnabled({ timeout: 20_000 });
  await page.getByTestId('device-continue').click();
  const session = page.getByTestId('session');
  await expect(session).toHaveAttribute('data-step', 'intro', { timeout: 20_000 });

  const modCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const mod = await modCtx.newPage();
  mod.on('console', (m) => {
    if (m.type() === 'error') console.log(`[console:${m.type()}] ${m.text()}`);
  });
  await mod.goto(`${WEB}/m/${modToken}`);
  await expect(mod.getByTestId('mod-list')).toBeVisible({ timeout: 20_000 });
  fs.mkdirSync(OUT, { recursive: true });
  await mod.screenshot({ path: path.join(OUT, 'moderator-list.png') });
  await mod.getByTestId('mod-session-row').first().click();
  await expect(mod.getByTestId('mod-console')).toBeVisible({ timeout: 20_000 });
  await expect(mod.getByTestId('mod-status')).toContainText('Live', { timeout: 15_000 });
  await mod.screenshot({ path: path.join(OUT, 'moderator-intro.png') });

  await mod.getByTestId('mod-next').click();
  await expect(session).toHaveAttribute('data-step', 'baseline', { timeout: 8000 });
  await mod.getByTestId('mod-next').click();
  await expect(session).toHaveAttribute('data-step', 'task_find', { timeout: 8000 });
  await expect(mod.locator('[data-testid=mod-step][data-state=current]')).toContainText('Find a lamp', { timeout: 8000 });
  await mod.getByTestId('mod-start-timer').click();
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 8000 });
  await page.frameLocator('[data-testid=app-frame]').locator('a[href="/c/lighting"]').click();
  await says(page, 'I would expect lamps to be under lighting.');
  await mod.getByTestId('mod-note-input').fill('Found it right away');
  await mod.getByTestId('mod-note-input').press('Enter');
  await expect(mod.getByTestId('mod-console')).toContainText('Found it right away', { timeout: 15_000 });
  await expect(mod.getByTestId('mod-console')).toContainText('lamps to be under lighting', { timeout: 15_000 });
  await mod.screenshot({ path: path.join(OUT, 'moderator-task.png'), fullPage: true });
  await page.screenshot({ path: path.join(OUT, 'moderated-task.png') });

  // Next with no outcome: asked first.
  await mod.getByTestId('mod-next').click();
  await expect(mod.getByTestId('mod-ask-outcome')).toBeVisible();
  await mod.getByTestId('mod-ask-outcome').getByRole('button', { name: 'Completed', exact: true }).click();
  await expect(session).toHaveAttribute('data-step', 'debrief', { timeout: 10_000 });

  // The same console on a phone.
  await mod.setViewportSize({ width: 390, height: 800 });
  await mod.waitForTimeout(600);
  await mod.screenshot({ path: path.join(OUT, 'moderator-phone.png') });

  await mod.getByTestId('mod-pause').click();
  await expect(page.getByTestId('paused')).toBeVisible({ timeout: 8000 });
  await expect(mod.getByTestId('mod-pause')).toHaveAttribute('aria-label', 'Resume', { timeout: 8000 });
  await expect(mod.getByTestId('mod-status')).toContainText('Paused');
  await mod.getByTestId('mod-pause').click();
  await expect(page.getByTestId('paused')).toHaveCount(0, { timeout: 8000 });

  await mod.getByTestId('mod-more').click();
  await mod.getByTestId('mod-finish').click();
  await mod.getByTestId('mod-finish-confirm').click();
  await expect(page.getByTestId('done')).toBeVisible({ timeout: 30_000 });
  await expect(mod.getByTestId('mod-status')).toContainText('Ended', { timeout: 15_000 });

  const { sessions } = await call<{ sessions: { id: string }[] }>('GET', `/api/studies/${studyId}/sessions`);
  const res = await call<{ session: { status: string }; taskResults: { outcome: string; source: string }[] }>('GET', `/api/sessions/${sessions[0].id}`);
  expect(res.session.status).toBe('completed');
  expect(res.taskResults[0]).toMatchObject({ outcome: 'success', source: 'researcher' });
  await modCtx.close();
  await context.close();
});

test('opt-in: speech is transcribed by the local speech server, and nothing else is asked of it', async () => {
  test.skip(!REAL, 'set MODERATED_REAL_STT=1');
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone', 'camera'] });
  const outside: string[] = [];
  await context.route('https://api.openai.com/**', (r) => {
    outside.push(r.request().url());
    return r.abort('blockedbyclient');
  });
  // The microphone: silence, plus whatever wav the test plays into it.
  await context.addInitScript(() => {
    if (window.top !== window) return;
    const md = navigator.mediaDevices;
    const orig = md.getUserMedia.bind(md);
    let ctx: AudioContext | null = null;
    let dest: MediaStreamAudioDestinationNode | null = null;
    md.getUserMedia = async (c?: MediaStreamConstraints) => {
      const s = await orig(c);
      if (!c?.audio) return s;
      ctx = ctx ?? new AudioContext();
      dest = dest ?? ctx.createMediaStreamDestination();
      return new MediaStream([...dest.stream.getAudioTracks(), ...s.getVideoTracks()]);
    };
    (window as unknown as { __taSpeak: (b64: string) => Promise<number> }).__taSpeak = async (b64: string) => {
      if (!ctx || !dest) throw new Error('mic not started');
      await ctx.resume();
      const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
      const buf = await ctx.decodeAudioData(bytes.buffer);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(dest);
      src.start();
      await new Promise((r) => (src.onended = r));
      return buf.duration;
    };
  });
  const page = await context.newPage();
  const sent: string[] = [];
  page.on('websocket', (ws) => ws.on('framesent', (f) => {
    try {
      const t = JSON.parse(String(f.payload)).type;
      if (typeof t === 'string' && t !== 'input_audio_buffer.append') sent.push(t);
    } catch {
      /* binary audio */
    }
  }));
  const speak = (name: string) => page.evaluate((b) => (window as unknown as { __taSpeak: (b: string) => Promise<number> }).__taSpeak(b), fs.readFileSync(path.join(FIX, name)).toString('base64'));
  await page.goto(`${WEB}/s/${partToken}`);
  await page.getByTestId('get-started').click();
  await page.getByTestId('opt-age').click();
  await page.getByTestId('accept-consent').click();
  await expect(page.getByTestId('mic-meter')).toBeVisible({ timeout: 20_000 });
  await speak('mic_check.wav');
  await expect(page.getByTestId('device-continue')).toBeEnabled({ timeout: 20_000 });
  await page.getByTestId('device-continue').click();
  await expect(page.getByTestId('session')).toHaveAttribute('data-moderated', '1', { timeout: 20_000 });
  const { sessions } = await call<{ sessions: { id: string }[] }>('GET', `/api/m/${modToken}`, undefined, undefined, false);
  const sid = sessions[0].id;
  await expect.poll(async () => (await detailOf(sid)).state?.transcription, { timeout: 40_000 }).toBe('on');
  await page.waitForTimeout(1500);
  await speak('price_told.wav');
  await expect.poll(async () => (await log(page)).filter((e) => e.kind === 'transcript.participant').map((e) => String(e.data.text)).join(' | '), { timeout: 40_000 }).toMatch(/eighty[- ]nine dollars|\$89/i);
  console.log('transcripts:', (await log(page)).filter((e) => e.kind === 'transcript.participant').map((e) => e.data.text));
  console.log('client events sent to the speech server:', [...new Set(sent)].join(', '));
  expect(sent.filter((t) => t === 'response.create')).toEqual([]);
  expect(outside).toEqual([]);
  await cmd(sid, { type: 'finish' });
  await expect(page.getByTestId('done')).toBeVisible({ timeout: 30_000 });
  await context.close();
});

test('researcher: Recruit shows the moderator console link and creates a moderated participant link', async () => {
  test.skip(REAL, 'mock test');
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const [name, value] = cookie.split('=');
  await ctx.addCookies([{ name, value: decodeURIComponent(value), url: WEB }]);
  const page = await ctx.newPage();
  await page.goto(`${WEB}/studies/${studyId}/recruit`);
  await expect(page.getByTestId('moderator-card')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('moderator-url').locator('input')).toHaveValue(new RegExp(`/m/${modToken}$`));
  await page.getByTestId('new-link').click();
  await page.getByTestId('link-mode-moderated').click();
  await page.getByRole('dialog').getByRole('textbox').first().fill('Lab sessions');
  await page.screenshot({ path: path.join(OUT, 'recruit-new-moderated-link.png') });
  await page.getByTestId('save-link').click();
  await expect.poll(async () => (await call<{ links: { name: string; mode: string }[] }>('GET', `/api/studies/${studyId}`)).links.find((l) => l.name === 'Lab sessions')?.mode, { timeout: 10_000 }).toBe('moderated');
  await page.screenshot({ path: path.join(OUT, 'recruit-moderated.png'), fullPage: true });
  await ctx.close();
});
