// Participant runtime against a LOCAL MOCK of the OpenAI realtime layer (tests/e2e/mockRealtime.ts).
// No OpenAI calls at all: the servers start with OPENAI_API_KEY empty, the realtime token endpoint is
// answered by the test, and every request to api.openai.com is fulfilled or aborted locally.
//
//   npx playwright test tests/e2e/participant-mock.spec.ts
//
// Ports: API 4810, app host 4811, Vite 5810 (MOCK_*_PORT to move them), DATA_DIR ./data-fix2.
// Regressions from the real CrossWeave session pilot-1 (tests/fixtures/real-sessions).
import { test, expect, chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { MOCK_REALTIME } from './mockRealtime.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const API_PORT = process.env.MOCK_API_PORT || '4810';
const APP_PORT = process.env.MOCK_APP_PORT || '4811';
const WEB_PORT = process.env.MOCK_WEB_PORT || '5810';
const DATA_DIR = process.env.MOCK_DATA_DIR || './data-fix2';
const API = `http://localhost:${API_PORT}`;
const WEB = `http://localhost:${WEB_PORT}`;
const OUT = path.join(ROOT, 'tests/e2e/participant-screens');
const CHROME = path.join(os.homedir(), '.cache/ms-playwright/chromium-1234/chrome-linux/chrome');
const FIX = path.join(ROOT, 'tests/fixtures');

// ── servers (no OpenAI key, ever) ────────────────────────────────────────────
const procs: ChildProcess[] = [];
const noOpenAI = { ...process.env, OPENAI_API_KEY: '' };
async function up(url: string) {
  try {
    return (await fetch(url)).status < 500;
  } catch {
    return false;
  }
}
async function waitUp(url: string, ms = 60_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await up(url)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${url} did not come up`);
}
async function ensureServers() {
  if (!(await up(`${API}/api/health`))) {
    procs.push(
      spawn('npx', ['tsx', 'src/index.ts'], {
        cwd: path.join(ROOT, 'server'),
        env: { ...noOpenAI, PORT: API_PORT, APP_HOST_PORT: APP_PORT, APP_HOST_URL: `http://localhost:${APP_PORT}`, PUBLIC_URL: WEB, DATA_DIR, BUILD_MODE: 'local', SESSION_SECRET: 'mock-tests' },
        stdio: 'inherit',
        detached: true, // own process group: afterAll stops npx and the server it started
      }),
    );
    await waitUp(`${API}/api/health`);
  }
  if (!(await up(`${WEB}/`))) {
    procs.push(spawn('npx', ['vite', '--port', WEB_PORT, '--strictPort'], { cwd: path.join(ROOT, 'web'), env: { ...noOpenAI, PORT: API_PORT, VITE_NO_HMR: '1' }, stdio: 'inherit', detached: true }));
    await waitUp(`${WEB}/`);
  }
}

// ── researcher API ───────────────────────────────────────────────────────────
let cookie = '';
async function call<T>(method: string, url: string, body?: unknown, raw?: BodyInit): Promise<T> {
  const res = await fetch(API + url, {
    method,
    headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} → ${res.status} ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}
type Json = Record<string, unknown>;
function protocol(steps: Json[], moderation: Json = {}) {
  return {
    schemaVersion: 1,
    title: 'Lumen Home usability study',
    researchGoals: ['Can people find a product?'],
    productContext: 'Lumen Home is an online shop for furniture and lighting.',
    intro: "Hi, and thanks for joining. I'm an AI moderator, and I'll guide you through this session. We're testing the website, not you, so there are no wrong answers. Please think out loud as you go. Are you ready to begin?",
    closing: "That's everything. Thank you so much for your time.",
    moderation: {
      style: 'think_aloud_concurrent',
      probingLevel: 'none',
      allowClosedQuestions: false,
      silencePromptSeconds: 0,
      maxProbesPerStep: 0,
      probeOnBehavior: false,
      language: 'en',
      voice: 'marin',
      tone: 'warm, calm and strictly neutral',
      customRules: [],
      allowTextFallback: true,
      ...moderation,
    },
    consent: { text: '## Before we start\n\nWe record your voice and clicks.', storeAudio: false, recordScreen: false, offerEyeTracking: false, ageGate: true, version: '1' },
    steps,
    randomizeTasks: false,
    estimatedMinutes: 5,
  };
}
async function createStudy(name: string, proto: Json): Promise<{ token: string; studyId: string }> {
  const { study } = await call<{ study: { id: string } }>('POST', '/api/studies', { name, template: 'blank' });
  const detail = await call<{ protocols: { id: string }[]; variants: { id: string }[]; links: { token: string }[] }>('GET', `/api/studies/${study.id}`);
  await call('PUT', `/api/protocols/${detail.protocols[0].id}`, { protocol: proto });
  const zip = new AdmZip();
  zip.addLocalFile(path.join(ROOT, 'tests/mocks/shop-app/index.html'));
  const fd = new FormData();
  fd.append('name', 'Lumen shop');
  fd.append('file', new Blob([new Uint8Array(zip.toBuffer())], { type: 'application/zip' }), 'shop.zip');
  let { app } = await call<{ app: { id: string; status: string } }>('POST', `/api/studies/${study.id}/apps`, undefined, fd);
  for (let i = 0; i < 120 && app.status !== 'ready'; i++) {
    if (app.status === 'failed') throw new Error('app build failed');
    await new Promise((r) => setTimeout(r, 500));
    ({ app } = await call<{ app: typeof app }>('GET', `/api/apps/${app.id}`));
  }
  await call('PATCH', `/api/variants/${detail.variants[0].id}`, { appId: app.id });
  await call('PATCH', `/api/studies/${study.id}`, { status: 'live' });
  return { token: detail.links[0].token, studyId: study.id };
}
type LogEvent = { kind: string; t: number; stepId?: string; data: Record<string, unknown> };
async function lastSession(studyId: string) {
  const { sessions } = await call<{ sessions: { id: string }[] }>('GET', `/api/studies/${studyId}/sessions`);
  return call<{ answers: { questionId: string; declined?: boolean; text?: string }[]; taskResults: { stepId: string; outcome: string; source: string }[] }>('GET', `/api/sessions/${sessions[0].id}`);
}

// ── browser ──────────────────────────────────────────────────────────────────
const MIC_HOOK = () => {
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
    ctx.createMediaStreamSource(s).connect(dest);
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
};

let browser: Browser;
test.use({ screenshot: 'off' });
test.beforeAll(async () => {
  test.setTimeout(180_000);
  await ensureServers();
  await call('POST', '/api/auth/signup', { email: `mock-${Date.now()}@example.com`, password: 'password123', name: 'Mock Researcher' });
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

async function newPage(): Promise<{ context: BrowserContext; page: Page; openaiHits: string[] }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone', 'camera'] });
  await context.addInitScript(MOCK_REALTIME);
  await context.addInitScript(MIC_HOOK);
  const openaiHits: string[] = [];
  // Nothing may reach OpenAI: the SDP exchange is answered locally, anything else is aborted.
  await context.route('https://api.openai.com/**', (r) => {
    openaiHits.push(r.request().url());
    if (r.request().url().endsWith('/v1/realtime/calls')) return r.fulfill({ status: 200, contentType: 'application/sdp', body: 'v=0 mock-answer' });
    return r.abort('blockedbyclient');
  });
  await context.route('**/api/p/sessions/*/realtime-token', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ value: 'ek_mock', expiresAt: 0, model: 'mock-realtime', voice: 'marin', transcription: { model: 'mock-transcribe', language: 'en' } }) }),
  );
  const page = await context.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error' || m.text().includes('[realtime]')) console.log(`[browser:${m.type()}] ${m.text()}`);
  });
  return { context, page, openaiHits };
}

const log = (page: Page) => page.evaluate(() => ((window as unknown as { __taRunner?: { queue: { log: unknown[] } } }).__taRunner?.queue.log ?? []) as LogEvent[]);
async function waitEvent(page: Page, pred: (e: LogEvent) => boolean, ms = 30_000, label = 'event') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const hit = (await log(page)).find(pred);
    if (hit) return hit;
    await page.waitForTimeout(150);
  }
  throw new Error(`Timed out waiting for ${label}. Log:\n${fmt(await log(page))}`);
}
function fmt(evs: LogEvent[]) {
  return evs
    .filter((e) => !['mouse', 'gaze', 'app.scroll', 'app.focus'].includes(e.kind))
    .map((e) => `${(e.t / 1000).toFixed(1).padStart(6)}s ${(e.stepId ?? '').padEnd(12)} ${e.kind.padEnd(22)} ${e.kind.startsWith('transcript') ? String(e.data.text) + (e.data.noise ? ' [noise]' : '') + (e.data.truncated ? ' [cut]' : '') : JSON.stringify(e.data).slice(0, 200)}`)
    .join('\n');
}
function save(name: string, evs: LogEvent[]) {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, `mock-${name}.txt`), fmt(evs));
}
const says = (page: Page, text: string, ms?: number) => page.evaluate(([t, d]) => (window as unknown as { __mockRt: { userSays: (t: string, d?: number) => Promise<void> } }).__mockRt.userSays(t as string, d as number | undefined), [text, ms] as const);
const setRules = (page: Page, rules: [string, string][], extra: Json = {}) =>
  page.evaluate(([r, x]) => Object.assign((window as unknown as { __mockRt: { config: Json } }).__mockRt.config, { rules: r }, x), [rules, extra] as const);
/** Shorten the runner's pacing floors (shared/pacing.ts) so a test does not have to wait a real minute. */
const setPacing = (page: Page, p: Json) => page.evaluate((x) => Object.assign((window as unknown as { __taRunner: { pacing: Json } }).__taRunner.pacing, x), p);
const modLines = (evs: LogEvent[], after = -1) => evs.filter((e) => e.kind === 'transcript.moderator' && e.t > after).map((e) => String(e.data.text));
async function waitIdle(page: Page, quietMs = 600) {
  const t0 = Date.now();
  let since = 0;
  while (Date.now() - t0 < 30_000) {
    const orb = await page.getAttribute('[data-testid=session]', 'data-orb');
    if (orb === 'listening') {
      if (!since) since = Date.now();
      if (Date.now() - since >= quietMs) return;
    } else since = 0;
    await page.waitForTimeout(100);
  }
  throw new Error('moderator never went idle');
}

/** Landing → consent → mic check (local wav) → session; intro; "ready". */
async function start(page: Page, token: string, query = '') {
  await page.goto(`${WEB}/s/${token}${query}`);
  await page.getByTestId('get-started').click();
  await page.getByTestId('opt-age').click();
  await page.getByTestId('accept-consent').click();
  await expect(page.getByTestId('mic-meter')).toBeVisible({ timeout: 20_000 });
  const b64 = fs.readFileSync(path.join(FIX, 'mic_check.wav')).toString('base64');
  await page.evaluate((b) => (window as unknown as { __taSpeak: (b: string) => Promise<number> }).__taSpeak(b), b64);
  await expect(page.getByText('We can hear you.')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('device-continue').click();
}

const task = (over: Json) => ({ type: 'task', successCriteria: 'Done.', successRules: [], timeLimitSec: 600, probes: [], askSEQ: false, startPath: '/', ...over });

// ─────────────────────────────────────────────────────────────────────────────
test('M1 · captions follow the voice; "I\'m done" asks at once even while a classification blocks responses; a paused answer is not cut off; silence → asked once more, then "Okay, let\'s continue."', async () => {
  const steps = [
    task({ id: 'task_find', title: 'Find', instruction: 'Imagine you want a new lamp for your desk. Find the Aurora desk lamp.', askSEQ: true }),
    task({ id: 'task_decor', title: 'Decor', instruction: 'Have a look at the decor section.' }),
    { id: 'wrapup', type: 'interview', title: 'Wrap-up', goal: 'Impression', questions: ['How would you describe the website to a friend?'], maxFollowUps: 0 },
  ];
  const { token } = await createStudy('Mock done', protocol(steps));
  const { context, page, openaiHits } = await newPage();
  await start(page, token);

  // (a) Captions: the whole intro transcript arrives at once, but the caption grows with the audio.
  const samples: { sec: number; words: number }[] = [];
  const t0 = Date.now();
  while (Date.now() - t0 < 9000) {
    const x = await page.evaluate(() => {
      const r = (window as unknown as { __taRunner?: { queue: { now(): number; log: LogEvent[] }; snapshot: { captions: { role: string; text: string; final: boolean }[] } } }).__taRunner;
      if (!r) return null;
      const start = r.queue.log.find((e) => e.kind === 'speech.start' && e.data.who === 'moderator');
      const cap = r.snapshot.captions.filter((c) => c.role === 'moderator').at(-1);
      return start && cap && !cap.final ? { sec: (r.queue.now() - start.t) / 1000, words: cap.text.split(/\s+/).filter(Boolean).length } : null;
    });
    if (x) samples.push(x);
    await page.waitForTimeout(120);
  }
  console.log('captions:', samples.map((s) => `${s.sec.toFixed(1)}s:${s.words}w`).join(' '));
  expect(samples.length).toBeGreaterThan(10);
  for (const s of samples) expect(s.words).toBeLessThanOrEqual(Math.ceil(s.sec * 3.3) + 2); // never ahead of a 2.8 w/s voice
  expect(samples.at(-1)!.words).toBeLessThan(42); // the 42-word intro was not shown at once

  await waitIdle(page);
  await says(page, "Yes, I'm ready. Let's start.");
  const session = page.getByTestId('session');
  await expect(session).toHaveAttribute('data-step', 'task_find', { timeout: 15_000 });
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);

  // (b) The 17 s stall: a think-aloud line starts a slow classification that blocks in-band responses
  // (conversation_already_has_active_response); then the participant presses "I'm done".
  await setRules(page, [['.*', 'NO']], { oobDelayMs: 16_000, oobBlocksResponses: true });
  await says(page, "So this post that I'm looking at is basically saying we are falling behind.");
  await page.waitForTimeout(500);
  await page.getByTestId('im-done').click();
  const pressed = await waitEvent(page, (e) => e.kind === 'observation' && e.data.kind === 'participant_done_button', 5000, 'done');
  const askStart = await waitEvent(page, (e) => e.kind === 'speech.start' && e.data.who === 'moderator' && e.t > pressed.t, 20_000, 'question audio');
  console.log(`question audible ${((askStart.t - pressed.t) / 1000).toFixed(1)}s after the button`);
  expect(askStart.t - pressed.t).toBeLessThan(2500);
  const ask = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > pressed.t, 15_000, 'how did it go');
  expect(String(ask.data.text)).toBe('How do you feel that went?');
  await setRules(page, [['.*', 'NO']], { oobDelayMs: 300 });
  await waitIdle(page, 300);

  // (c) "The interfaces" … 3 s pause … rest of the answer: no "Thanks" in between.
  await says(page, 'The interfaces', 1500);
  await page.waitForTimeout(3000);
  await says(page, 'were a bit confusing at first, but I found it with the search in the end.');
  const end1 = await waitEvent(page, (e) => e.kind === 'task.end' && e.stepId === 'task_find', 20_000, 'task.end 1');
  let evs = await log(page);
  const part2 = evs.find((e) => e.kind === 'transcript.participant' && /confusing/.test(String(e.data.text)))!;
  expect(end1.t).toBeGreaterThan(part2.t + 1500); // ~2 s of quiet after the complete answer
  expect(modLines(evs.filter((e) => e.t <= end1.t), ask.t)).toEqual([]);
  expect(String(end1.data.evidence)).toContain('The interfaces were a bit confusing');
  const after1 = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > end1.t, 15_000, 'after answer');
  expect(String(after1.data.text)).toMatch(/^Thanks\. Overall, how difficult or easy/);
  await expect(page.getByTestId('question-card')).toBeVisible();
  await page.locator('[data-testid=question-card] [data-value="6"]').click();

  // (d) Done, then silence → ~10 s → asked once more ("Take your time."), never "Thanks" for silence;
  // still silent → ~20 s, then "Okay, let's continue." (silence is never taken as the answer).
  await expect(session).toHaveAttribute('data-step', 'task_decor', { timeout: 15_000 });
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);
  await page.getByTestId('im-done').click();
  const ask2 = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.stepId === 'task_decor' && /how do you feel/i.test(String(e.data.text)), 10_000, 'ask 2');
  const reask = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.stepId === 'task_decor' && /take your time/i.test(String(e.data.text)), 20_000, 're-ask');
  expect(reask.t - ask2.t).toBeGreaterThan(9500);
  const end2 = await waitEvent(page, (e) => e.kind === 'task.end' && e.stepId === 'task_decor', 35_000, 'task.end 2');
  expect(end2.t - reask.t).toBeGreaterThan(19_000);
  const after2 = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > end2.t, 15_000, 'after silence');
  expect(String(after2.data.text)).toBe("Okay, let's continue. How would you describe the website to a friend?");
  evs = await log(page);
  save('done', evs);
  expect(openaiHits.filter((u) => !u.endsWith('/v1/realtime/calls'))).toEqual([]);
  await context.close();
});

test('M2 · a tell-me answer never ends the task by itself ("Is that all for this task?", then a yes ends it); stuck twice → one skip reminder; after a skip every question has a card and "I don\'t know" / "I\'m not sure" are accepted; noise is ignored', async () => {
  const steps = [
    task({ id: 'task_price', title: 'Price', instruction: 'Open the Aurora desk lamp and tell me what it costs.' }),
    task({
      id: 'task_poster',
      title: 'Posters',
      instruction: 'Find the poster section of this shop and tell me which poster you like best.',
      postTaskQuestions: [
        { id: 'who', prompt: 'Who do you think designed the posters?', kind: 'open', required: true },
        { id: 'liked', prompt: 'Did you like the posters?', kind: 'yes_no', required: true },
        { id: 'rate', prompt: 'How appealing were the posters?', kind: 'rating', scale: { min: 1, max: 5 }, required: true },
      ],
    }),
    { id: 'wrapup', type: 'interview', title: 'Wrap-up', goal: 'Impression', questions: ['How would you describe the website to a friend?'], maxFollowUps: 0 },
  ];
  const { token, studyId } = await createStudy('Mock verbal', protocol(steps));
  const { context, page } = await newPage();
  await start(page, token);
  await waitEvent(page, (e) => e.kind === 'transcript.moderator', 30_000, 'intro');
  await waitIdle(page);
  await says(page, "Yes, I'm ready.");
  const session = page.getByTestId('session');
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);

  // (a) What sounds like the requested answer never ends the task by itself (it may be ongoing
  // narration): after a quiet moment the moderator asks once whether that is all; a "no" lets them
  // carry on, and a later yes ends it.
  await setRules(page, [['costs', 'DELIVERED'], ['^done', 'DONE'], ["don't see|can't find", 'STUCK']]);
  const said = (await log(page)).at(-1)!.t;
  await says(page, 'Okay, here it is. The Aurora desk lamp costs eighty-nine dollars.');
  const remind = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > said && /is that all for this task/i.test(String(e.data.text)), 20_000, 'is that all');
  let evs = await log(page);
  expect(evs.some((e) => e.kind === 'task.end' && e.stepId === 'task_price')).toBe(false);
  expect(remind.t - said).toBeGreaterThan(3000);
  const checks = await page.evaluate(() => (window as unknown as { __taRunner: { turnChecks: { label: string }[] } }).__taRunner.turnChecks);
  expect(checks.map((c) => c.label)).toContain('DELIVERED');
  await waitIdle(page);
  await says(page, 'Yes, that is all.');
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.stepId === 'task_price' && /how do you feel/i.test(String(e.data.text)), 15_000, 'how did it go');
  await waitIdle(page);
  await says(page, 'It was easy, the price was right on the page.');
  const end1 = await waitEvent(page, (e) => e.kind === 'task.end' && e.stepId === 'task_price', 15_000, 'task.end after done');
  expect(end1.data.source).toBe('ai');
  evs = await log(page);

  // (b) Stuck: first time quiet, second time one reminder that skipping is fine.
  await expect(session).toHaveAttribute('data-step', 'task_poster', { timeout: 15_000 });
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);
  // (By default the reminder waits for a quarter of the time limit — at least a minute; see M18 and pacing.test.ts.)
  await setPacing(page, { skipReminderShare: 0, skipReminderMinMs: 0 });
  const from = (await log(page)).at(-1)!.t;
  await says(page, "Hmm. I don't see any poster.");
  await page.waitForTimeout(2500);
  expect(modLines(await log(page), from)).toEqual([]);
  await says(page, "Ugh. I really can't find any poster anywhere.");
  const reminder = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > from, 10_000, 'skip reminder');
  expect(String(reminder.data.text)).toMatch(/you can skip this one/i);
  await waitIdle(page);

  // (c) Skip → the open post-task question has a card (text, typed answer, "I'm not sure").
  await page.getByTestId('skip-task').click();
  await expect(page.getByTestId('question-prompt')).toHaveText('Who do you think designed the posters?', { timeout: 10_000 });
  await expect(page.getByTestId('decline-question')).toBeVisible();
  await expect(page.getByTestId('type-answer')).toBeVisible();
  fs.mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: path.join(OUT, 'mock-post-skip-card.png') });
  await waitIdle(page);
  // Background noise in the wrong language is not an answer.
  await says(page, 'Wortfrieden-Text.', 900);
  await page.waitForTimeout(1500);
  evs = await log(page);
  expect(evs.find((e) => e.kind === 'transcript.participant' && /Wortfrieden/.test(String(e.data.text)))?.data.noise).toBe(true);
  expect(evs.some((e) => e.kind === 'answer' && e.data.questionId === 'who')).toBe(false);
  const deleted = await page.evaluate(() => (window as unknown as { __mockRt: { sent: { type: string }[] } }).__mockRt.sent.filter((e) => e.type === 'conversation.item.delete').length);
  expect(deleted).toBeGreaterThan(0);
  // "I'm not sure" on screen.
  await page.getByTestId('decline-question').click();
  const a1 = await waitEvent(page, (e) => e.kind === 'answer' && e.data.questionId === 'who', 5000, 'who declined');
  expect(a1.data).toMatchObject({ declined: true, source: 'screen' });
  // Yes/no by voice: "I don't know" (the real session's error: "value must be 1 (yes) or 0 (no)").
  await expect(page.getByTestId('question-prompt')).toHaveText('Did you like the posters?', { timeout: 10_000 });
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && /like the posters/.test(String(e.data.text)), 15_000, 'yes/no asked');
  await waitIdle(page);
  await says(page, "I don't know.");
  const a2 = await waitEvent(page, (e) => e.kind === 'answer' && e.data.questionId === 'liked', 10_000, 'liked');
  expect(a2.data.declined).toBe(true);
  // Rating: "not sure" without the declined flag is still accepted.
  await expect(page.getByTestId('question-prompt')).toHaveText('How appealing were the posters?', { timeout: 10_000 });
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && /How appealing/.test(String(e.data.text)), 15_000, 'rating asked');
  await waitIdle(page);
  await says(page, "Not sure, honestly. I didn't see any.");
  const a3 = await waitEvent(page, (e) => e.kind === 'answer' && e.data.questionId === 'rate', 10_000, 'rate');
  expect(a3.data.declined).toBe(true);
  await waitEvent(page, (e) => e.kind === 'step.enter' && e.stepId === 'wrapup', 15_000, 'next step');
  evs = await log(page);
  save('verbal', evs);
  expect(evs.filter((e) => e.kind === 'moderator.tool' && e.data.ok === false).map((e) => e.data.error)).toEqual([]);
  // Interview questions get a card too.
  await expect(page.getByTestId('question-prompt')).toHaveText('How would you describe the website to a friend?', { timeout: 10_000 });
  await page.waitForTimeout(1500); // let the event queue flush
  const d = await lastSession(studyId);
  expect(d.answers.filter((a) => a.declined).map((a) => a.questionId).sort()).toEqual(['liked', 'rate', 'who']);
  expect(d.taskResults.find((r) => r.stepId === 'task_poster')).toMatchObject({ outcome: 'abandoned' });
  await context.close();
});

test('M3 · "Back to task" after an accidental "I\'m done": during "How do you feel that went?" the wrap-up is dropped; after the outcome (before any post-task answer) it is withdrawn; finishing again records one result', async () => {
  const steps = [
    task({ id: 'task_find', title: 'Find', instruction: 'Imagine you want a new lamp for your desk. Find the Aurora desk lamp.', askSEQ: true }),
    { id: 'wrapup', type: 'interview', title: 'Wrap-up', goal: 'Impression', questions: ['How would you describe the website to a friend?'], maxFollowUps: 0 },
  ];
  const { token, studyId } = await createStudy('Mock resume', protocol(steps));
  const { context, page, openaiHits } = await newPage();
  await start(page, token);
  await waitIdle(page);
  await says(page, "Yes, I'm ready. Let's start.");
  const session = page.getByTestId('session');
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);

  // (a) Pressed by accident: the question is asked, the participant goes back before answering.
  await page.getByTestId('im-done').click();
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && /how do you feel/i.test(String(e.data.text)), 15_000, 'ask');
  await page.getByTestId('back-to-task').click();
  await waitEvent(page, (e) => e.kind === 'observation' && e.data.kind === 'wrap_up_cancelled', 5000, 'cancelled');
  const back1 = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && /take your time/i.test(String(e.data.text)), 15_000, 'no problem');
  expect(String(back1.data.text)).toMatch(/^No problem\./);
  await expect(session).toHaveAttribute('data-task-phase', 'active');
  await expect(page.getByTestId('im-done')).toBeVisible();
  let evs = await log(page);
  expect(evs.filter((e) => e.kind === 'task.end')).toEqual([]);
  await waitIdle(page);

  // (b) Done again and answered, outcome recorded; the SEQ card shows — then "Back to task" before rating.
  await page.getByTestId('im-done').click();
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > back1.t && /how do you feel/i.test(String(e.data.text)), 15_000, 'ask 2');
  await waitIdle(page, 300);
  await says(page, 'I think I found it with the search.');
  await waitEvent(page, (e) => e.kind === 'task.end' && e.stepId === 'task_find', 20_000, 'task.end 1');
  await expect(page.getByTestId('back-to-task')).toBeVisible();
  await page.getByTestId('back-to-task').click();
  await waitEvent(page, (e) => e.kind === 'task.resume' && e.stepId === 'task_find', 5000, 'task.resume');
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 5000 });
  await waitIdle(page);

  // (c) Finish for real: one task result, with the original start time.
  await page.getByTestId('im-done').click();
  const pressed = await waitEvent(page, (e) => e.kind === 'observation' && e.data.kind === 'participant_done_button' && e.t > back1.t + 1, 5000, 'done 3');
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > pressed.t && /how do you feel/i.test(String(e.data.text)), 15_000, 'ask 3');
  await waitIdle(page, 300);
  await says(page, 'Now I really found the Aurora lamp.');
  await waitEvent(page, (e) => e.kind === 'task.end' && e.stepId === 'task_find' && e.t > pressed.t, 20_000, 'task.end 2');
  await expect(page.getByTestId('question-card')).toBeVisible({ timeout: 15_000 });
  await page.locator('[data-testid=question-card] [data-value="6"]').click();
  await expect(page.getByTestId('back-to-task')).toHaveCount(0);
  evs = await log(page);
  save('resume', evs);
  const ends = evs.filter((e) => e.kind === 'task.end');
  expect(ends).toHaveLength(2);
  expect(ends[1].data.startedAt).toBe(ends[0].data.startedAt);
  await page.waitForTimeout(2500); // event upload
  const d = await lastSession(studyId);
  expect(d.taskResults.filter((r) => r.stepId === 'task_find')).toHaveLength(1);
  expect(String((d.taskResults.find((r) => r.stepId === 'task_find') as { evidence?: string }).evidence ?? '')).toContain('really found');
  expect(openaiHits.filter((u) => !u.endsWith('/v1/realtime/calls'))).toEqual([]);
  await context.close();
});

test('M4 · status: "Listening" while they talk, "Got it" right after they stop, "Still thinking" when the reply is slow, "Your turn" when the moderator waits; tasks are announced ("Task one of two." + how to finish, then "Task two of two.") with a banner', async () => {
  const steps = [
    task({ id: 'task_a', title: 'Lamp', instruction: 'Find the Aurora desk lamp.' }),
    task({ id: 'task_b', title: 'Posters', instruction: 'Have a look at the poster section.' }),
  ];
  const { token } = await createStudy('Mock status', protocol(steps));
  const { context, page, openaiHits } = await newPage();
  await start(page, token);
  const session = page.getByTestId('session');
  await waitEvent(page, (e) => e.kind === 'transcript.moderator', 30_000, 'intro');
  await waitIdle(page);
  await expect(session).toHaveAttribute('data-status', 'your_turn', { timeout: 5000 });
  await expect(page.getByTestId('orb-label')).toContainText('Your turn');

  // A slow reply: acknowledged at once, then "no need to repeat".
  await setRules(page, [], { responseDelayMs: 7500 });
  const talking = says(page, "Yes, I'm ready.", 1500);
  await expect(session).toHaveAttribute('data-status', 'listening', { timeout: 1500 });
  await talking;
  const stoppedAt = Date.now();
  await expect(session).toHaveAttribute('data-status', 'heard', { timeout: 500 });
  await expect(page.getByTestId('orb-label')).toContainText('Got it');
  await expect(session).toHaveAttribute('data-status', 'slow', { timeout: 9000 });
  expect(Date.now() - stoppedAt).toBeGreaterThan(5000);
  await expect(page.getByTestId('orb-label').first()).toContainText('no need to repeat');
  await page.screenshot({ path: path.join(OUT, 'mock-status-slow.png') });
  await setRules(page, [], { responseDelayMs: 250 });

  // Task one of two: banner + spoken number + how to finish (first task only).
  await expect(session).toHaveAttribute('data-step', 'task_a', { timeout: 20_000 });
  await expect(page.getByTestId('task-text')).toContainText('Task 1 of 2');
  await page.screenshot({ path: path.join(OUT, 'mock-task-banner.png') });
  const a = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.stepId === 'task_a' && /task one of two/i.test(String(e.data.text)), 15_000, 'task one of two');
  expect(String(a.data.text)).toMatch(/just tell me, or press I'm done/);
  await expect(page.getByTestId('step-label')).toContainText('Task 1 of 2');
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  // Once it has been said, the task stays in the panel in writing (no transcript needed).
  await expect(page.getByTestId('task-text')).toHaveAttribute('data-revealed', '1');
  await expect(page.getByTestId('task-instruction-text')).toHaveText('Find the Aurora desk lamp.');
  await expect(page.getByTestId('panel-steps').getByTestId('panel-step').nth(0)).toHaveAttribute('data-state', 'current');
  await expect(page.getByTestId('captions')).toHaveCount(0); // conversation collapsed by default
  await waitIdle(page);
  // During the task the dock shows the status too (quiet phase: just "Listening").
  await expect(page.getByTestId('panel-status')).toContainText('Listening');
  await page.screenshot({ path: path.join(OUT, 'mock-task-dock.png') });

  await page.getByTestId('skip-task').click();
  await expect(session).toHaveAttribute('data-step', 'task_b', { timeout: 20_000 });
  await expect(page.getByTestId('task-text')).toContainText('Task 2 of 2');
  await expect(page.getByTestId('panel-steps').getByTestId('panel-step').nth(0)).toHaveAttribute('data-state', 'done');
  const b = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.stepId === 'task_b' && /task two of two/i.test(String(e.data.text)), 15_000, 'task two of two');
  expect(String(b.data.text)).not.toMatch(/just tell me/);
  save('status', await log(page));
  expect(openaiHits.filter((u) => !u.endsWith('/v1/realtime/calls'))).toEqual([]);
  await context.close();
});

test('M5 · assistance ladder: a stuck participant gets the general prompts verbatim, one per gap, then the direct cue; a click resets "stuck"; the soft limit asks once; the result scores 0 with the assistance recorded', async () => {
  test.setTimeout(150_000);
  const steps = [
    task({
      id: 'task_stuck',
      title: 'Find',
      instruction: 'Find the Aurora desk lamp.',
      softLimitSec: 45,
      assistance: { generalPrompts: ['What are you looking for right now?', 'What on the page might help?'], firstAfterSec: 3, gapSec: 5, directCue: 'Try the search box at the top.' },
    }),
    { id: 'wrapup', type: 'interview', title: 'Wrap-up', goal: 'Impression', questions: ['How would you describe the website to a friend?'], maxFollowUps: 0 },
  ];
  const { token, studyId } = await createStudy('Mock assistance', protocol(steps));
  const { context, page, openaiHits } = await newPage();
  await start(page, token);
  await waitIdle(page);
  await says(page, "Yes, I'm ready.");
  const session = page.getByTestId('session');
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  const active = await waitEvent(page, (e) => e.kind === 'task.start', 5000, 'task start');
  // The real floors (45 s into a task, 60 s between prompts) are unit-tested; here they are shortened
  // to the ladder's own 3 s / 5 s. "Stuck" still needs 15 s without speech and without app activity.
  await setPacing(page, { minTaskMs: 3000, minGapMs: 5000 });

  // Working (a click every few seconds) is not stuck: no prompt for 20 s although firstAfterSec is 3.
  const app = page.frameLocator('iframe').locator('body');
  for (let i = 0; i < 5; i++) {
    await app.click({ position: { x: 40, y: 40 } });
    await page.waitForTimeout(4000);
  }
  expect((await log(page)).some((e) => e.kind === 'task.assist')).toBe(false);

  // Then stuck: 15 s without clicks → first general prompt, said verbatim.
  const g1 = await waitEvent(page, (e) => e.kind === 'task.assist', 25_000, 'first prompt');
  expect(g1.data).toMatchObject({ level: 'general', text: 'What are you looking for right now?', via: 'stuck' });
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > g1.t && /What are you looking for right now\?/.test(String(e.data.text)), 10_000, 'prompt 1 spoken');
  await says(page, "I'm looking for a lamp but I can't see one.");
  const spoke = (await log(page)).filter((e) => e.kind === 'speech.stop' && e.data.who === 'participant').at(-1)!;
  const g2 = await waitEvent(page, (e) => e.kind === 'task.assist' && e.data.level === 'general' && e.t > g1.t, 35_000, 'second prompt');
  expect(g2.data.text).toBe('What on the page might help?');
  expect(g2.t - g1.t).toBeGreaterThanOrEqual(5000);
  // Never right after they spoke: the next prompt waits for 15 s of silence (and no app activity).
  expect(g2.t - spoke.t).toBeGreaterThanOrEqual(15_000);
  const d = await waitEvent(page, (e) => e.kind === 'task.assist' && e.data.level === 'direct', 20_000, 'direct cue');
  expect(d.data.text).toBe('Try the search box at the top.');
  expect(d.t - g2.t).toBeGreaterThanOrEqual(5000);
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > d.t && /search box/.test(String(e.data.text)), 10_000, 'cue spoken');

  // Soft limit: asked once.
  await waitEvent(page, (e) => e.kind === 'moderator.nudge' && e.data.kind === 'soft_limit', 30_000, 'soft limit');
  await page.waitForTimeout(8000);
  expect((await log(page)).filter((e) => e.kind === 'moderator.nudge' && e.data.kind === 'soft_limit')).toHaveLength(1);
  expect((await log(page)).filter((e) => e.kind === 'task.assist')).toHaveLength(3);
  expect(active.t).toBeLessThan(g1.t);

  // Finish: success, but assisted with a direct cue → score 0.
  await page.getByTestId('im-done').click();
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.stepId === 'task_stuck' && /how do you feel/i.test(String(e.data.text)), 15_000, 'how did it go');
  await says(page, 'It was okay, I found it in the end.');
  await expect(session).toHaveAttribute('data-step', 'wrapup', { timeout: 30_000 });
  save('assistance', await log(page));
  let r: { completionScore?: number; assistance?: { general: number; direct: number }; outcome: string } | undefined;
  for (let i = 0; i < 20 && r?.completionScore == null; i++) {
    await page.waitForTimeout(500);
    r = (await lastSession(studyId)).taskResults.find((x) => x.stepId === 'task_stuck') as typeof r;
  }
  expect(r?.outcome).toBe('success');
  expect(r?.assistance).toEqual({ general: 2, direct: 1 });
  expect(r?.completionScore).toBe(0);
  expect(openaiHits.filter((u) => !u.endsWith('/v1/realtime/calls'))).toEqual([]);
  await context.close();
});

test('M6 · layout: the app gets the full height beside the panel (wide); under 900 px the panel is a bottom sheet in the flow that never covers the app, and its collapsed row keeps the status, the task and Done', async () => {
  const steps = [
    task({ id: 'task_a', title: 'Find a lamp', instruction: 'Imagine you want a new lamp for your desk. Find the Aurora desk lamp.' }),
    task({ id: 'task_b', title: 'Posters', instruction: 'Have a look at the poster section.' }),
    { id: 'wrapup', type: 'interview', title: 'Wrap-up', goal: 'Impression', questions: ['How would you describe the website to a friend?'], maxFollowUps: 0 },
  ];
  const { token } = await createStudy('Mock layout', protocol(steps));
  const { context, page, openaiHits } = await newPage();
  await start(page, token);
  await waitIdle(page);
  await page.screenshot({ path: path.join(OUT, 'layout-wide-intro.png') });
  await says(page, "Yes, I'm ready.");
  const session = page.getByTestId('session');
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);

  // Wide: no bars; the iframe spans the full height and ends where the panel starts.
  await expect(session).toHaveAttribute('data-layout', 'panel');
  const frame = (await page.getByTestId('app-frame').boundingBox())!;
  const panel = (await page.getByTestId('panel').boundingBox())!;
  expect(frame.y).toBe(0);
  expect(frame.height).toBe(800);
  expect(Math.round(frame.x + frame.width)).toBeLessThanOrEqual(Math.round(panel.x));
  expect(panel.width).toBeGreaterThanOrEqual(340);
  await expect(page.getByTestId('task-instruction-text')).toContainText('Aurora desk lamp');
  await page.screenshot({ path: path.join(OUT, 'layout-wide-task.png') });
  await page.getByTestId('toggle-conversation').click();
  await expect(page.getByTestId('captions')).toContainText(/task one of two/i);
  await page.screenshot({ path: path.join(OUT, 'layout-wide-conversation.png') });
  await page.getByTestId('toggle-conversation').click();

  // Narrow: bottom sheet below the app.
  await page.setViewportSize({ width: 820, height: 900 });
  await expect(session).toHaveAttribute('data-layout', 'sheet');
  const sheet = page.getByTestId('panel');
  await expect(sheet).toHaveAttribute('data-sheet', 'closed');
  await expect(sheet).toContainText('Find a lamp');
  await expect(sheet.getByTestId('im-done')).toBeVisible();
  await expect(sheet.getByTestId('panel-status')).toBeVisible();
  const f2 = (await page.getByTestId('app-frame').boundingBox())!;
  const s2 = (await sheet.boundingBox())!;
  expect(f2.width).toBe(820);
  expect(Math.round(f2.y + f2.height)).toBeLessThanOrEqual(Math.round(s2.y));
  await page.screenshot({ path: path.join(OUT, 'layout-narrow-collapsed.png') });
  await page.getByTestId('sheet-toggle').click();
  await expect(sheet).toHaveAttribute('data-sheet', 'open');
  await expect(page.getByTestId('task-instruction-text')).toBeVisible();
  const f3 = (await page.getByTestId('app-frame').boundingBox())!;
  const s3 = (await sheet.boundingBox())!;
  expect(Math.round(f3.y + f3.height)).toBeLessThanOrEqual(Math.round(s3.y));
  expect(f3.height).toBeGreaterThan(250);
  await page.waitForTimeout(2800); // let the open animation and the task highlight settle
  await page.screenshot({ path: path.join(OUT, 'layout-narrow-open.png') });
  expect(openaiHits.filter((u) => !u.endsWith('/v1/realtime/calls'))).toEqual([]);
  await context.close();
});

// ─────────────────────────────────────────────────────────────────────────────
test('M7 · preview voice-engine switch: OpenRealtime ↔ OpenAI at any point (idle, and mid-sentence); the new engine gets the instructions and the conversation, says nothing about a dropped connection, re-says a cut-off turn; reply times per engine', async () => {
  const steps = [
    task({ id: 'task_a', title: 'Lamp', instruction: 'Find the Aurora desk lamp.' }),
    task({ id: 'task_b', title: 'Posters', instruction: 'Have a look at the poster section and tell me which one you like best.' }),
  ];
  const { token } = await createStudy('Mock engine switch', protocol(steps));
  const { context, page, openaiHits } = await newPage();
  // Both engines are local mocks (WebRTC): OpenAI's SDP endpoint is answered by newPage's route.
  const asked: (string | null)[] = [];
  await context.route('https://ort.mock/**', (r) => r.fulfill({ status: 200, contentType: 'application/sdp', body: 'v=0 mock-answer' }));
  await context.route('**/api/p/sessions/*/realtime-token', (r) => {
    const provider = (r.request().postDataJSON() as { provider?: string } | null)?.provider ?? null;
    asked.push(provider);
    const p = provider ?? 'openrealtime';
    const callsUrl = p === 'openai' ? 'https://api.openai.com/v1/realtime/calls' : 'https://ort.mock/v1/realtime/calls';
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ value: `ek_${p}`, expiresAt: 0, model: 'mock-realtime', voice: 'marin', transcription: { model: 'mock-transcribe', language: 'en' }, callsUrl, provider: p, providers: ['openrealtime', 'openai'] }),
    });
  });
  await start(page, token); // the token route offers both engines, as the server does for owner previews
  const session = page.getByTestId('session');
  const sw = page.getByTestId('engine-switch');
  await waitEvent(page, (e) => e.kind === 'transcript.moderator', 30_000, 'intro');
  await expect(sw).toHaveAttribute('data-engine', 'openrealtime');
  await waitIdle(page);

  // 1 · idle → OpenAI: the new engine gets the instructions and the conversation so far.
  const sentBefore = await page.evaluate(() => (window as unknown as { __mockRt: { sent: unknown[] } }).__mockRt.sent.length);
  await page.getByTestId('engine-openai').click();
  await expect(sw).toHaveAttribute('data-engine', 'openai', { timeout: 10_000 });
  await expect(page.getByTestId('engine-openai')).toBeEnabled();
  const after = await page.evaluate((n) => (window as unknown as { __mockRt: { sent: { type: string; session?: { instructions?: string }; item?: { content?: { text?: string }[] } }[] } }).__mockRt.sent.slice(n), sentBefore);
  expect(after.some((e) => e.type === 'session.update' && (e.session?.instructions ?? '').length > 200)).toBe(true);
  const ctx = after.find((e) => e.type === 'conversation.item.create' && /different voice system/.test(e.item?.content?.[0]?.text ?? ''));
  expect(ctx, 'conversation handed over').toBeTruthy();
  expect(ctx!.item!.content![0].text).toMatch(/moderator: /);
  let evs = await log(page);
  expect(evs.some((e) => e.kind === 'observation' && e.data.kind === 'voice_engine_switch' && e.data.to === 'openai')).toBe(true);
  expect(evs.some((e) => e.kind === 'observation' && e.data.kind === 'voice_engine' && e.data.provider === 'openai')).toBe(true);
  expect(evs.some((e) => e.kind === 'observation' && e.data.kind === 'realtime_reconnected')).toBe(false);
  expect(modLines(evs).some((t) => /connection problem/i.test(t))).toBe(false);
  // Nothing was owed (the moderator waits for "ready"): the new engine stays quiet.
  await page.waitForTimeout(1500);
  expect(modLines(await log(page)).length).toBe(modLines(evs).length);
  await waitIdle(page);

  // The session carries on with the new engine: "ready" → task one.
  await says(page, "Yes, I'm ready.", 900);
  await expect(session).toHaveAttribute('data-step', 'task_a', { timeout: 20_000 });
  await expect(page.getByTestId('engine-latency')).toContainText(/OpenAI \d+\.\d s \(\d+\)/, { timeout: 15_000 });

  // 2 · mid-sentence → back to OpenRealtime: the cut-off turn is said again by the new engine.
  await expect(session).toHaveAttribute('data-orb', 'assistant', { timeout: 15_000 });
  await page.waitForTimeout(1500); // a few words in
  const switchAt = (await log(page)).at(-1)!.t;
  await page.getByTestId('engine-openrealtime').click();
  await expect(sw).toHaveAttribute('data-engine', 'openrealtime', { timeout: 10_000 });
  // The new engine says the interrupted turn in full (whatever was heard of the old one is kept as cut).
  const again = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > switchAt && e.stepId === 'task_a' && !e.data.truncated, 15_000, 'turn re-said after switch');
  expect(String(again.data.text)).toMatch(/^Task one of two\. Find the Aurora desk lamp/);
  const heard = (await log(page)).find((e) => e.kind === 'transcript.moderator' && e.t > switchAt - 3000 && e.stepId === 'task_a' && e.data.truncated);
  expect(String(heard?.data.text ?? ''), 'the words heard before the switch are kept, marked cut').toMatch(/^Task one/);
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 10_000 });
  evs = await log(page);
  expect(evs.filter((e) => e.kind === 'observation' && e.data.kind === 'voice_engine_switch').map((e) => e.data.to)).toEqual(['openai', 'openrealtime']);
  expect(asked).toEqual([null, 'openai', 'openrealtime']);
  await expect(page.getByTestId('engine-switch')).toBeVisible();
  await page.screenshot({ path: path.join(OUT, 'mock-engine-switch.png') });
  save('engine-switch', evs);
  expect(openaiHits.every((u) => u.endsWith('/v1/realtime/calls'))).toBe(true);
  await context.close();
});

// ─────────────────────────────────────────────────────────────────────────────
test('M8 · noise that cuts the intro: empty speech → the moderator carries on from the cut sentence; "It could be too." in 0.2 s is noise; a real interruption gets an answer, but the intro is finished before step one', async () => {
  const steps = [task({ id: 'task_a', title: 'Lamp', instruction: 'Find the Aurora desk lamp.' })];
  const { token } = await createStudy('Mock intro barge-in', protocol(steps));
  const { context, page, openaiHits } = await newPage();
  await start(page, token);
  const session = page.getByTestId('session');
  const sayOpts = (text: string, ms: number, opts: Json) =>
    page.evaluate(([t, d, o]) => (window as unknown as { __mockRt: { userSays: (t: string, d: number, o: unknown) => Promise<void> } }).__mockRt.userSays(t as string, d as number, o), [text, ms, opts] as const);

  // 1 · A noise burst cuts the intro after ~2 s and turns out to be nothing.
  await expect(session).toHaveAttribute('data-orb', 'assistant', { timeout: 30_000 });
  await page.waitForTimeout(2200);
  await sayOpts('', 300, { bargeIn: true });
  const resumed = await waitEvent(page, (e) => e.kind === 'observation' && e.data.kind === 'resumed_after_noise', 10_000, 'resumed');
  const cont = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > resumed.t, 15_000, 'continuation');
  expect(String(cont.data.text)).toMatch(/Are you ready to begin\?$/);
  expect(String(cont.data.text)).not.toMatch(/^Hi, and thanks/); // carries on, does not start over

  // 2 · Again, now with an invented transcript: 4 words from 0.17 s of audio.
  await waitIdle(page);
  await sayOpts('It could be too.', 170, {});
  await page.waitForTimeout(2500);
  let evs = await log(page);
  expect(evs.find((e) => e.kind === 'transcript.participant' && /could be too/.test(String(e.data.text)))?.data.noise).toBe(true);
  expect(evs.some((e) => e.kind === 'step.enter' && e.data.index === 0)).toBe(false);

  // 3 · A real interruption early in a fresh intro reading is answered — and the intro is still finished.
  await context.close();
  const b = await newPage();
  await start(b.page, token);
  await expect(b.page.getByTestId('session')).toHaveAttribute('data-orb', 'assistant', { timeout: 30_000 });
  await b.page.waitForTimeout(1500);
  await b.page.evaluate(() => (window as unknown as { __mockRt: { userSays: (t: string, d: number, o: unknown) => Promise<void> } }).__mockRt.userSays("Yes, I'm ready.", 900, { bargeIn: true }));
  const rest = await waitEvent(b.page, (e) => e.kind === 'transcript.moderator' && /Are you ready to begin\?/.test(String(e.data.text)) && !e.data.truncated, 20_000, 'rest of the intro');
  evs = await log(b.page);
  const rejected = evs.find((e) => e.kind === 'moderator.tool' && e.data.name === 'complete_step' && e.data.ok === false);
  expect(String(rejected?.data.error)).toMatch(/whole introduction/);
  expect(evs.find((e) => e.kind === 'step.enter' && e.data.index === 0)?.t ?? Infinity).toBeGreaterThan(rest.t);
  await waitIdle(b.page);
  await b.page.evaluate(() => (window as unknown as { __mockRt: { userSays: (t: string, d?: number) => Promise<void> } }).__mockRt.userSays("Yes, I'm ready.", 900));
  await expect(b.page.getByTestId('session')).toHaveAttribute('data-step', 'task_a', { timeout: 20_000 });
  save('intro-barge-in', await log(b.page));
  expect([...openaiHits, ...b.openaiHits].every((u) => u.endsWith('/v1/realtime/calls'))).toBe(true);
  await b.context.close();
});

// ── reload / resume ──────────────────────────────────────────────────────────
type StoredEvent = { seq: number; kind: string; t: number; stepId?: string | null; data: Record<string, unknown> };
type Detail = {
  session: { id: string; status: string };
  events: StoredEvent[];
  answers: { stepId: string; questionId: string; value?: number; text?: string }[];
  taskResults: { stepId: string; outcome: string; source: string; durationMs: number }[];
};
const storedSession = (page: Page, token: string) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? 'null') as { sessionId: string; secret: string; stepIndex: number } | null, `ta:session:${token}`);
/** Reload the participant page (accepting the "leave site?" prompt) and press "Continue your session". */
async function reloadAndContinue(page: Page) {
  await page.waitForTimeout(2600); // one event flush (the pagehide beacon is the second line of defence)
  await page.reload();
  await expect(page.getByTestId('resume')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('landing')).toHaveCount(0);
  await page.getByTestId('resume-continue').click();
  await expect(page.getByTestId('session')).toBeVisible({ timeout: 20_000 });
}

test('M9 · reload: the same session continues at the same step ("Continue your session") — after a task ended only its open question is asked, a running task is announced again and keeps its time; completed steps are never repeated; numbering and clock carry on; the record is gone when the session is done', async () => {
  test.setTimeout(240_000);
  const steps = [
    task({ id: 'task_a', title: 'Lamp', instruction: 'Find the Aurora desk lamp.', askSEQ: true }),
    task({ id: 'task_b', title: 'Posters', instruction: 'Have a look at the poster section.' }),
    { id: 'wrapup', type: 'interview', title: 'Wrap-up', goal: 'Impression', questions: ['How would you describe the website to a friend?'], maxFollowUps: 0 },
  ];
  const { token, studyId } = await createStudy('Mock resume', protocol(steps));
  const { context, page, openaiHits } = await newPage();
  page.on('dialog', (d) => void d.accept());
  await start(page, token);
  const session = page.getByTestId('session');
  await waitIdle(page);
  await says(page, "Yes, I'm ready.");
  await expect(session).toHaveAttribute('data-step', 'task_a', { timeout: 20_000 });
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);
  const first = (await storedSession(page, token))!;
  expect(first.sessionId).toMatch(/^ses_/);
  expect(page.url()).not.toContain(first.secret); // the secret never goes into the URL

  // (a) The task ends, its question is asked — and the page is reloaded before the answer.
  await page.getByTestId('skip-task').click();
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && /how difficult or easy/i.test(String(e.data.text)), 20_000, 'SEQ asked');
  await waitIdle(page);
  const before1 = await log(page);
  await reloadAndContinue(page);
  expect((await storedSession(page, token))!.sessionId).toBe(first.sessionId);
  await expect(session).toHaveAttribute('data-step', 'task_a');
  await expect(session).toHaveAttribute('data-task-phase', 'post', { timeout: 10_000 });
  const back1 = await waitEvent(page, (e) => e.kind === 'transcript.moderator', 20_000, 'welcome back 1');
  expect(String(back1.data.text)).toMatch(/^Welcome back\. Let's pick up where we left off\. Overall, how difficult or easy/);
  let evs = await log(page);
  const resumed1 = evs.find((e) => e.kind === 'session.resumed')!;
  expect(resumed1.data).toMatchObject({ stepIndex: 0, count: 1 });
  expect(evs.some((e) => e.kind === 'session.start' || e.kind === 'task.start')).toBe(false); // the ended task is not run again
  // The session clock carries on from the original start instead of restarting at 0.
  expect(resumed1.t).toBeGreaterThan(before1.at(-1)!.t);
  await expect(page.getByTestId('question-card')).toBeVisible({ timeout: 10_000 });
  await page.locator('[data-testid=question-card] [data-value="6"]').click();

  // (b) Mid-task reload: task two is announced again, with the time already spent on it.
  await expect(session).toHaveAttribute('data-step', 'task_b', { timeout: 20_000 });
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);
  await says(page, 'Okay, I am looking at the posters now.');
  await page.waitForTimeout(1500);
  expect((await storedSession(page, token))!.stepIndex).toBe(1);
  await reloadAndContinue(page);
  expect((await storedSession(page, token))!.sessionId).toBe(first.sessionId);
  await expect(session).toHaveAttribute('data-step', 'task_b');
  const back2 = await waitEvent(page, (e) => e.kind === 'transcript.moderator', 20_000, 'welcome back 2');
  expect(String(back2.data.text)).toMatch(/^Welcome back\. Let's pick up where we left off\. Task two of two\. Have a look at the poster section\./);
  await expect(page.getByTestId('panel-steps').getByTestId('panel-step').nth(0)).toHaveAttribute('data-state', 'done');
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  evs = await log(page);
  expect(evs.find((e) => e.kind === 'session.resumed')!.data).toMatchObject({ stepIndex: 1, count: 2 });
  const restart = evs.find((e) => e.kind === 'task.start')!;
  expect(restart.data.resumed).toBe(true);
  expect(Number(restart.data.priorMs)).toBeGreaterThan(3000);
  expect(evs.some((e) => e.kind === 'step.enter' && Number(e.data.index) < 1)).toBe(false);
  // Its answered question is not asked again: nothing about task one is said on this page.
  await waitIdle(page);

  // (c) The session finishes normally.
  await page.getByTestId('im-done').click();
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && /how do you feel/i.test(String(e.data.text)), 15_000, 'how did it go');
  await waitIdle(page, 300);
  await says(page, 'It went fine, I found the posters.');
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && /describe the website to a friend/.test(String(e.data.text)), 30_000, 'wrap-up question');
  await waitIdle(page, 300);
  await says(page, 'A tidy little shop for lamps and posters.');
  await expect(page.getByTestId('done')).toBeVisible({ timeout: 60_000 });
  expect(await storedSession(page, token)).toBeNull();

  // One session, completed, every step entered for the first time exactly once, one result per task.
  const { sessions } = await call<{ sessions: { id: string }[] }>('GET', `/api/studies/${studyId}/sessions`);
  expect(sessions.map((s) => s.id)).toEqual([first.sessionId]);
  const d = await call<Detail>('GET', `/api/sessions/${first.sessionId}`);
  expect(d.session.status).toBe('completed');
  const all = [...d.events].sort((a, b) => a.seq - b.seq);
  expect(all.filter((e) => e.kind === 'session.start').length).toBe(1);
  const resumes = all.filter((e) => e.kind === 'session.resumed');
  expect(resumes.map((e) => e.data.stepIndex)).toEqual([0, 1]);
  expect(new Set(all.map((e) => e.seq)).size).toBe(all.length);
  expect(resumes[0].seq).toBeGreaterThan(1000); // numbering continues after what was stored (with a gap)
  expect(resumes[1].seq).toBeGreaterThan(resumes[0].seq + 1000);
  const enters = all.filter((e) => e.kind === 'step.enter');
  for (const index of [-1, 0, 1, 2, 3]) expect(enters.filter((e) => e.data.index === index && !e.data.resumed).length, `step ${index} entered once`).toBe(1);
  expect(enters.filter((e) => e.data.resumed).map((e) => e.data.index)).toEqual([0, 1]);
  // Nothing of a finished step is said again after a resume: no intro, no first task.
  const afterResume = all.filter((e) => e.seq > resumes[0].seq && e.kind === 'transcript.moderator').map((e) => String(e.data.text));
  expect(afterResume.some((t) => /thanks for joining|Aurora desk lamp|Task one of two/i.test(t))).toBe(false);
  expect(afterResume.filter((t) => /how difficult or easy/i.test(t)).length).toBe(1);
  expect(afterResume.filter((t) => /describe the website to a friend/.test(t)).length).toBe(1);
  expect(d.taskResults.map((r) => `${r.stepId}:${r.outcome}`).sort()).toEqual(['task_a:abandoned', 'task_b:success']);
  expect(d.taskResults.find((r) => r.stepId === 'task_b')!.durationMs).toBeGreaterThan(Number(restart.data.priorMs));
  expect(d.answers.map((a) => `${a.stepId}:${a.questionId}`).sort()).toEqual(['task_a:seq', 'wrapup:wrapup_q1']);
  expect(d.answers.find((a) => a.questionId === 'seq')!.value).toBe(6);
  // Session-clock times never run backwards across the reloads.
  const clock = all.filter((e) => ['session.start', 'session.resumed', 'session.end'].includes(e.kind)).map((e) => e.t);
  expect([...clock].sort((a, b) => a - b)).toEqual(clock);

  // The finished session is not offered again: the link starts from the beginning.
  await page.goto(`${WEB}/s/${token}`);
  await expect(page.getByTestId('landing')).toBeVisible({ timeout: 20_000 });
  expect(openaiHits.filter((u) => !u.endsWith('/v1/realtime/calls'))).toEqual([]);
  await context.close();
});

test('M10 · a session the server refuses for good (410) stops uploading instead of retrying forever; "Start a new one" closes the old session as abandoned', async () => {
  test.setTimeout(120_000);
  const { token, studyId } = await createStudy('Mock gone', protocol([task({ id: 'task_a', title: 'Lamp', instruction: 'Find the Aurora desk lamp.' })]));
  const { context, page } = await newPage();
  page.on('dialog', (d) => void d.accept());
  await start(page, token);
  const session = page.getByTestId('session');
  await waitIdle(page);
  await says(page, "Yes, I'm ready.");
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 30_000 });
  const first = (await storedSession(page, token))!;

  // Someone else sits down at this device: the old session is closed (abandoned), a new one starts.
  await page.waitForTimeout(2600);
  await page.reload();
  await expect(page.getByTestId('resume')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('resume-start-over').click();
  await expect(page.getByTestId('landing')).toBeVisible({ timeout: 20_000 });
  expect(await storedSession(page, token)).toBeNull();
  await expect.poll(async () => (await call<Detail>('GET', `/api/sessions/${first.sessionId}`)).session.status, { timeout: 10_000 }).toBe('abandoned');
  await start(page, token);
  await expect(session).toBeVisible({ timeout: 20_000 });
  await waitIdle(page);
  const second = (await storedSession(page, token))!;
  expect(second.sessionId).not.toBe(first.sessionId);
  expect((await call<{ sessions: unknown[] }>('GET', `/api/studies/${studyId}/sessions`)).sessions.length).toBe(2);

  // The server answers 410 from now on (as for a withdrawn session): one refused upload, then silence.
  let refused = 0;
  await context.route('**/api/p/sessions/*/events**', (r) => {
    refused++;
    return r.fulfill({ status: 410, contentType: 'application/json', body: JSON.stringify({ error: 'This session was withdrawn', details: { reason: 'withdrawn' } }) });
  });
  await says(page, "Yes, I'm ready.");
  await expect.poll(() => refused, { timeout: 10_000 }).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __taRunner: { queue: { stopped: boolean } } }).__taRunner.queue.stopped), { timeout: 5000 }).toBe(true);
  const after = refused;
  await says(page, 'Still talking, producing more events.');
  await page.waitForTimeout(7000); // three flush intervals
  expect(refused).toBe(after);
  expect(refused).toBeLessThanOrEqual(2);
  await context.close();
});

// ── hidden observation checklist + desktop-only requirement ─────────────────

/**
 * The app host serves the probe from probe/dist, which is only rebuilt on deploy. This test needs the
 * probe as it is in the source tree (hover events, watched selectors), so it builds one into a temp
 * directory (never into dist) and answers the app's probe request with it. MOCK_PROBE_BUNDLE points
 * at an existing build instead.
 */
let probeBundle: string | undefined;
function sourceProbe(): string {
  if (probeBundle) return probeBundle;
  if (process.env.MOCK_PROBE_BUNDLE) return (probeBundle = process.env.MOCK_PROBE_BUNDLE);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-probe-'));
  execFileSync('npx', ['vite', 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'error'], { cwd: path.join(ROOT, 'probe'), stdio: 'inherit' });
  return (probeBundle = path.join(out, 'probe.js'));
}

test('M11 · hidden observation checklist: a click inside a watched element, a hover (dwell), a spoken phrase and a page visit are logged once per step as `observation` events, flagged when they come after a hint — and neither the moderator nor the participant is ever told; a desktop-only study stops a phone before consent without creating a session', async () => {
  test.setTimeout(240_000);
  // Labels that could not appear anywhere by accident.
  const L = { nav: 'ZQX nav click', card: 'ZQX card hover', said: 'ZQX clutter remark', page: 'ZQX product page', cart: 'ZQX cart hover', never: 'ZQX never happens' };
  const steps = [
    task({
      id: 'task_find',
      title: 'Find',
      instruction: 'Find the Aurora desk lamp.',
      assistance: { generalPrompts: ['What are you looking for right now?'], firstAfterSec: 3, gapSec: 120 },
    }),
    { id: 'wrapup', type: 'interview', title: 'Wrap-up', goal: 'Impression', questions: ['How would you describe the website to a friend?'], maxFollowUps: 0 },
  ];
  const proto = {
    ...protocol(steps),
    requirements: { desktopOnly: true },
    observations: [
      // The click lands on an <a> inside <nav>: the selector matches through its ancestor.
      { id: 'nav_click', label: L.nav, rules: [{ type: 'click_matches', selector: 'header nav' }] },
      // The pointer rests on a child of the card: the card's own dwell counts.
      { id: 'card_hover', label: L.card, steps: ['task_find'], rules: [{ type: 'hover_matches', selector: '.card', minMs: 600 }] },
      { id: 'clutter', label: L.said, rules: [{ type: 'said_matches', pattern: 'overwhelm|clutter|too much' }] },
      { id: 'product_page', label: L.page, rules: [{ type: 'url_matches', pattern: '^/p/' }] },
      { id: 'cart_hover', label: L.cart, rules: [{ type: 'hover_matches', text: 'cart' }] },
      { id: 'never', label: L.never, rules: [{ type: 'click_matches', text: 'Checkout' }, { type: 'custom_event', name: 'nope' }] },
    ],
  };
  const { token, studyId } = await createStudy('Mock observations', proto);
  const sessionCount = async () => (await call<{ sessions: unknown[] }>('GET', `/api/studies/${studyId}/sessions`)).sessions.length;

  // ── Desktop only: a phone is stopped on the landing page, before consent. No session exists.
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  });
  const mobile = await phone.newPage();
  await mobile.goto(`${WEB}/s/${token}`);
  await expect(mobile.getByTestId('desktop-required')).toBeVisible({ timeout: 20_000 });
  await expect(mobile.getByText('This study needs a desktop or laptop computer with a mouse or trackpad.')).toBeVisible();
  await expect(mobile.getByTestId('copy-study-link')).toBeVisible();
  await expect(mobile.getByTestId('get-started')).toHaveCount(0);
  await expect(mobile.locator('button')).toHaveCount(1); // the copy button and nothing else
  expect(await sessionCount()).toBe(0);
  // The owner's preview on the same phone: a warning that can be dismissed, not a block.
  const [name, ...rest] = cookie.split('=');
  await phone.addCookies([{ name, value: rest.join('='), url: WEB }]);
  await mobile.goto(`${WEB}/s/${token}?preview=1`);
  await expect(mobile.getByTestId('desktop-preview-note')).toBeVisible({ timeout: 20_000 });
  await expect(mobile.getByTestId('get-started')).toBeVisible();
  await mobile.getByTestId('desktop-preview-dismiss').click();
  await expect(mobile.getByTestId('desktop-preview-note')).toHaveCount(0);
  await phone.close();
  expect(await sessionCount()).toBe(0);

  // ── A desktop passes the same check and runs the session, with the probe from the source tree.
  const { context, page, openaiHits } = await newPage();
  const bundle = sourceProbe();
  await context.route('**/__thinkaloud/probe.js', (r) => r.fulfill({ path: bundle, contentType: 'application/javascript' }));
  await start(page, token);
  await waitIdle(page);
  await says(page, "Yes, I'm ready.");
  const session = page.getByTestId('session');
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);
  await setPacing(page, { minTaskMs: 3000, minGapMs: 5000 }); // (the real floors: pacing.test.ts)
  const app = page.frameLocator('iframe');
  const hits = async () => (await log(page)).filter((e) => e.kind === 'observation' && e.data.kind === 'checklist');
  const hit = (id: string, ms = 10_000) => waitEvent(page, (e) => e.kind === 'observation' && e.data.kind === 'checklist' && e.data.id === id, ms, `observation ${id}`);

  // Hover: the pointer rests on the card's name (a child of .card) for a moment.
  await app.locator('.card strong').first().hover();
  const hover = await hit('card_hover');
  expect(hover.data).toMatchObject({ label: L.card, stepId: 'task_find', rule: 'hover_matches', afterAssist: false, phase: 'active' });
  expect(hover.stepId).toBe('task_find');
  expect(Number(hover.data.t)).toBe(hover.t);
  const raw = (await log(page)).filter((e) => e.kind === 'app.hover');
  expect(raw.length).toBeGreaterThan(0);
  const region = raw.find((e) => e.data.region === true)!;
  expect(region.data.watch).toContain('.card');
  expect(Number(region.data.dwellMs)).toBeGreaterThanOrEqual(600);
  expect((region.data.el as { selector: string }).selector).toContain('card');
  // A hover that is too short for the rule (the cart link, default 400 ms) does not count.
  await app.locator('#cart-link').hover();
  await page.waitForTimeout(150);
  await app.locator('h1').first().hover();

  // Said: a remark while working (not addressed to the moderator).
  await says(page, 'Hmm, this page feels a bit cluttered to me.');
  const said = await hit('clutter');
  expect(said.data).toMatchObject({ rule: 'said_matches', detail: 'clutter', afterAssist: false, stepId: 'task_find' });

  // Click inside a watched element, twice: logged once.
  await app.getByRole('link', { name: 'Lighting' }).click();
  const click = await hit('nav_click');
  expect(click.data).toMatchObject({ rule: 'click_matches', detail: 'Lighting', afterAssist: false });
  await app.getByRole('link', { name: 'Decor' }).click();

  // URL: opening a product page.
  await app.locator('.card').first().click();
  const url = await hit('product_page');
  expect(url.data.rule).toBe('url_matches');
  expect(String(url.data.detail)).toMatch(/^\/p\//);
  await page.waitForTimeout(1500);
  expect((await hits()).map((e) => e.data.id).sort()).toEqual(['card_hover', 'clutter', 'nav_click', 'product_page']);

  // Stuck → a hint. What is observed after it is flagged.
  const assist = await waitEvent(page, (e) => e.kind === 'task.assist', 40_000, 'assistance prompt');
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > assist.t, 10_000, 'prompt spoken');
  await app.locator('#cart-link').hover();
  const late = await hit('cart_hover');
  expect(late.data).toMatchObject({ rule: 'hover_matches', afterAssist: true });
  expect(late.t).toBeGreaterThan(assist.t);

  // Silent: the session did not change (task still running, the only moderator line since "ready" is
  // the task and the hint), and nothing of the checklist ever went to the model or onto the page.
  await expect(session).toHaveAttribute('data-task-phase', 'active');
  const all = await log(page);
  save('observations', all);
  expect(all.filter((e) => e.kind === 'task.end')).toEqual([]);
  expect(all.filter((e) => e.kind === 'observation' && e.data.kind === 'checklist')).toHaveLength(5);
  const sent = await page.evaluate(() => JSON.stringify((window as unknown as { __mockRt: { sent: unknown[] } }).__mockRt.sent));
  expect(sent.length).toBeGreaterThan(1000); // the instructions, the steps and the app feed did go out
  expect(sent).toContain('clicked link'); // clicks are part of the app feed, as before
  for (const secret of [...Object.values(L), 'ZQX', 'checklist', 'hover', 'card_hover', 'nav_click', 'cart_hover', 'product_page', 'overwhelm|clutter'])
    expect(sent.toLowerCase(), `the moderator was told "${secret}"`).not.toContain(secret.toLowerCase());
  const shown = (await page.locator('body').innerText()).toLowerCase();
  for (const secret of Object.values(L)) expect(shown).not.toContain(secret.toLowerCase());
  expect(openaiHits.filter((u) => !u.endsWith('/v1/realtime/calls'))).toEqual([]);

  // Results: the session's checklist, and "k of n" for the study.
  type Obs = { id: string; reached: boolean; observed: boolean; organic: boolean; hits: { stepId: string; afterAssist: boolean; rule: string }[] };
  let obs: Obs[] = [];
  await expect
    .poll(async () => (obs = ((await lastSession(studyId)) as unknown as { observations: Obs[] }).observations).filter((o) => o.observed).length, { timeout: 15_000 })
    .toBe(5);
  expect(obs.map((o) => [o.id, o.observed, o.organic])).toEqual([
    ['nav_click', true, true],
    ['card_hover', true, true],
    ['clutter', true, true],
    ['product_page', true, true],
    ['cart_hover', true, false],
    ['never', false, false],
  ]);
  expect(obs.every((o) => o.reached && o.hits.every((h) => h.stepId === 'task_find'))).toBe(true);
  const analytics = await call<{ observations: { id: string; n: number; observed: number; organic: number }[] }>('GET', `/api/studies/${studyId}/analytics`);
  expect(analytics.observations.map((o) => [o.id, o.n, o.observed, o.organic])).toEqual([
    ['nav_click', 1, 1, 1],
    ['card_hover', 1, 1, 1],
    ['clutter', 1, 1, 1],
    ['product_page', 1, 1, 1],
    ['cart_hover', 1, 1, 0],
    ['never', 1, 0, 0],
  ]);
  expect(await sessionCount()).toBe(1);
  await context.close();
});

// ── noisy rooms, a model that does not behave, and a lost connection ─────────
const sayO = (page: Page, text: string, ms: number, opts: Json = {}) =>
  page.evaluate(([t, d, o]) => (window as unknown as { __mockRt: { userSays: (t: string, d: number, o: unknown) => Promise<void> } }).__mockRt.userSays(t as string, d as number, o), [text, ms, opts] as const);
const mockConfig = (page: Page, patch: Json) => page.evaluate((x) => void Object.assign((window as unknown as { __mockRt: { config: Json } }).__mockRt.config, x), patch);
const answersOf = (evs: LogEvent[], qid: string) => evs.filter((e) => e.kind === 'answer' && e.data.questionId === qid);
const toolErrors = (evs: LogEvent[]) => evs.filter((e) => e.kind === 'moderator.tool' && e.data.ok === false).map((e) => `${e.data.name}: ${e.data.error}`);
/** Tool errors once the moderator had begun to read the step's first text (the mock model tries to record "I'm ready" before that). */
const errorsAfterAsk = (evs: LogEvent[], stepId: string) => {
  const from = evs.find((e) => e.kind === 'speech.start' && e.data.who === 'moderator' && e.stepId === stepId)?.t ?? 0;
  return toolErrors(evs.filter((e) => e.t > from));
};
const TARIFFS = 'And how familiar are you with the debate about U.S. tariffs?';
const openQ = (id: string, prompt: string) => ({ id, type: 'question', title: id, question: { id, prompt, kind: 'open', required: true } });

test('M12 · a question whose reading was cut off still takes a real answer: the participant\'s own words (all utterances) are stored and it is never asked again — by the runner alone, through the model (its summary kept beside the words), and against a model that re-asks; a reading cut by "Thank you." noise is finished; an open question never gets options', async () => {
  test.setTimeout(240_000);
  const steps = [
    openQ('bg_domain', TARIFFS),
    openQ('bg_news', 'Where do you usually read about economic policy?'),
    { id: 'wrapup', type: 'interview', title: 'Wrap-up', goal: 'Impression', questions: ['How would you describe the website to a friend?'], maxFollowUps: 0 },
  ];
  const A1 = 'Well, I would say I follow it fairly closely, mostly through the newspapers.';
  const A2 = 'I read about the new steel tariffs last month and I talked about them with my colleagues at work.';

  // ── (a) No probing: the runner stores a substantive answer itself.
  const one = await createStudy('Mock cut-off question', protocol(steps));
  const { context, page, openaiHits } = await newPage();
  await start(page, one.token);
  const session = page.getByTestId('session');
  await waitIdle(page);
  await says(page, "Yes, I'm ready.");
  await expect(session).toHaveAttribute('data-step', 'bg_domain', { timeout: 20_000 });
  // The reading has begun (the card is on screen) when the participant starts answering over it.
  await expect(session).toHaveAttribute('data-orb', 'assistant', { timeout: 15_000 });
  await expect(page.getByTestId('question-prompt')).toHaveText(TARIFFS, { timeout: 5000 });
  await page.waitForTimeout(1200);
  await sayO(page, A1, 3000, { bargeIn: true });
  await page.waitForTimeout(900); // a thinking pause
  await says(page, A2);
  const a = await waitEvent(page, (e) => e.kind === 'answer' && e.data.questionId === 'bg_domain', 15_000, 'answer bg_domain');
  expect(a.data.text).toBe(`${A1} ${A2}`);
  expect(a.data.source).toBe('voice');
  let evs = await log(page);
  save('cutoff', evs);
  // The reading really was cut off, and nothing was rejected or asked again.
  expect(evs.some((e) => e.kind === 'transcript.moderator' && e.stepId === 'bg_domain' && e.data.truncated)).toBe(true);
  expect(evs.some((e) => e.kind === 'observation' && e.data.kind === 'answer_recorded_by_system')).toBe(true);
  expect(errorsAfterAsk(evs, 'bg_domain')).toEqual([]);
  const next = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > a.t, 15_000, 'next question');
  expect(String(next.data.text)).toBe('Thanks. Where do you usually read about economic policy?');
  await expect(session).toHaveAttribute('data-step', 'bg_news');
  expect(modLines(await log(page), a.t).some((t) => /how familiar/i.test(t))).toBe(false);

  // A reading cut by noise ("Thank you." — a recogniser artefact): the moderator finishes it; the
  // transcription prompt echoed back and a late "Thank you." are noise too, never an answer.
  await context.close();
  const b = await newPage();
  await start(b.page, one.token);
  await waitIdle(b.page);
  await says(b.page, "Yes, I'm ready.");
  await expect(b.page.getByTestId('session')).toHaveAttribute('data-step', 'bg_domain', { timeout: 20_000 });
  await expect(b.page.getByTestId('session')).toHaveAttribute('data-orb', 'assistant', { timeout: 15_000 });
  await b.page.waitForTimeout(1500);
  const cutAt = (await log(b.page)).at(-1)!.t;
  await sayO(b.page, 'Thank you.', 700, { bargeIn: true });
  const resumed = await waitEvent(b.page, (e) => e.kind === 'observation' && e.data.kind === 'resumed_after_noise', 10_000, 'reading resumed');
  expect(resumed.data.reason).toBe('noise');
  const rest = await waitEvent(b.page, (e) => e.kind === 'transcript.moderator' && e.t > resumed.t, 15_000, 'rest of the question');
  expect(String(rest.data.text)).toMatch(/tariffs\?$/);
  await waitIdle(b.page);
  await sayO(b.page, 'Transcribe only in English.', 900);
  await sayO(b.page, 'Thank you.', 600);
  await b.page.waitForTimeout(1500);
  evs = await log(b.page);
  const noise = evs.filter((e) => e.kind === 'transcript.participant' && e.t > cutAt);
  expect(noise.map((e) => [e.data.text, e.data.noise])).toEqual([['Thank you.', true], ['Transcribe only in English.', true], ['Thank you.', true]]);
  expect(answersOf(evs, 'bg_domain')).toEqual([]);
  expect(evs.filter((e) => e.kind === 'moderator.tool' && e.t > cutAt)).toEqual([]); // the model was never even asked
  // A short real answer goes through the model and is stored in their words.
  await says(b.page, 'Pretty familiar.');
  const short = await waitEvent(b.page, (e) => e.kind === 'answer' && e.data.questionId === 'bg_domain', 15_000, 'short answer');
  expect(short.data.text).toBe('Pretty familiar.');
  expect(errorsAfterAsk(await log(b.page), 'bg_domain')).toEqual([]);
  save('cutoff-noise', await log(b.page));
  await b.context.close();

  // ── (b) With probing the model records: its record_answer is accepted although the reading was cut
  // off, and the stored text is the participant's words (the model's paraphrase is kept as `summary`).
  const two = await createStudy('Mock cut-off question (probing)', protocol(steps, { probingLevel: 'light', maxProbesPerStep: 1 }));
  const c = await newPage();
  await start(c.page, two.token);
  await waitIdle(c.page);
  await mockConfig(c.page, { paraphrase: true });
  await says(c.page, "Yes, I'm ready.");
  await expect(c.page.getByTestId('session')).toHaveAttribute('data-step', 'bg_domain', { timeout: 20_000 });
  await expect(c.page.getByTestId('session')).toHaveAttribute('data-orb', 'assistant', { timeout: 15_000 });
  await c.page.waitForTimeout(1200);
  await sayO(c.page, A1, 3000, { bargeIn: true });
  await c.page.waitForTimeout(900);
  await says(c.page, A2);
  const viaModel = await waitEvent(c.page, (e) => e.kind === 'answer' && e.data.questionId === 'bg_domain', 15_000, 'answer via model');
  expect(viaModel.data.text).toBe(`${A1} ${A2}`);
  expect(String(viaModel.data.summary)).toMatch(/^SUMMARY of \d+ words$/);
  evs = await log(c.page);
  expect(evs.some((e) => e.kind === 'moderator.tool' && e.data.name === 'record_answer' && e.data.ok === true)).toBe(true);
  expect(errorsAfterAsk(evs, 'bg_domain')).toEqual([]);

  // A model that reads the question again instead of recording: that reply is not played, the runner
  // stores the answer and moves on.
  await expect(c.page.getByTestId('session')).toHaveAttribute('data-step', 'bg_news', { timeout: 20_000 });
  await waitEvent(c.page, (e) => e.kind === 'transcript.moderator' && e.stepId === 'bg_news' && /economic policy\?$/.test(String(e.data.text)), 15_000, 'second question');
  await waitIdle(c.page);
  await mockConfig(c.page, { reask: true });
  const before = (await log(c.page)).at(-1)!.t;
  await says(c.page, 'Mostly in the business section of the newspaper, and sometimes on the radio in the morning.');
  const blocked = await waitEvent(c.page, (e) => e.kind === 'observation' && e.data.kind === 'reask_blocked', 15_000, 're-ask blocked');
  const kept = await waitEvent(c.page, (e) => e.kind === 'answer' && e.data.questionId === 'bg_news', 5000, 'answer kept');
  expect(kept.data.text).toBe('Mostly in the business section of the newspaper, and sometimes on the radio in the morning.');
  expect(blocked.t).toBeGreaterThan(before);
  await mockConfig(c.page, { reask: false, paraphrase: false });
  await expect(c.page.getByTestId('session')).toHaveAttribute('data-step', 'wrapup', { timeout: 20_000 });
  await c.page.waitForTimeout(1500);
  evs = await log(c.page);
  save('cutoff-model', evs);
  // The question was heard once; after the answer it was never said again.
  expect(modLines(evs, before).filter((t) => /economic policy/.test(t))).toEqual([]);
  // The moderator's rules keep an open question open.
  const instructions = await c.page.evaluate(() => JSON.stringify((window as unknown as { __mockRt: { sent: unknown[] } }).__mockRt.sent));
  expect(instructions).toContain('An OPEN question stays open');
  expect(instructions).toContain('never offer answer options, a scale or examples');
  await c.page.waitForTimeout(1500);
  const d = await lastSession(two.studyId);
  expect(d.answers.find((x) => x.questionId === 'bg_domain')?.text).toBe(`${A1} ${A2}`);
  expect([...openaiHits, ...b.openaiHits, ...c.openaiHits].every((u) => u.endsWith('/v1/realtime/calls'))).toBe(true);
  await c.context.close();
});

test('M13 · noise after a real answer does not hold the session: the answer is recorded as soon as the noise is known to be noise (not a quiet period later), noise is never part of it, and during a task "Is that all for this task?" is asked although "Thank you." keeps coming', async () => {
  test.setTimeout(180_000);
  const steps = [
    { id: 'opening', type: 'interview', title: 'Opening', goal: 'Background', questions: ['What do you usually buy online?'], maxFollowUps: 0 },
    task({ id: 'task_price', title: 'Price', instruction: 'Open the Aurora desk lamp and tell me what it costs.' }),
  ];
  const { token } = await createStudy('Mock noise', protocol(steps));
  const { context, page, openaiHits } = await newPage();
  await start(page, token);
  const session = page.getByTestId('session');
  await waitIdle(page);
  await says(page, "Yes, I'm ready.");
  await expect(session).toHaveAttribute('data-step', 'opening', { timeout: 20_000 });
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.stepId === 'opening', 15_000, 'question read');
  await waitIdle(page);

  // (a) A complete answer, then 3 s of "speech" from the room that transcribes as "Thank you.".
  const ANSWER = 'Mostly books and small things for the kitchen, a few times a month.';
  await says(page, ANSWER);
  await page.waitForTimeout(500);
  await sayO(page, 'Thank you.', 3000);
  const ans = await waitEvent(page, (e) => e.kind === 'answer' && e.data.questionId === 'opening_q1', 10_000, 'answer');
  let evs = await log(page);
  const noise = evs.find((e) => e.kind === 'transcript.participant' && e.data.noise)!;
  expect(noise.data.text).toBe('Thank you.');
  expect(ans.data.text).toBe(ANSWER);
  // Recorded right when the noise was recognised — not another 2 s of quiet after it.
  expect(ans.t - noise.t).toBeLessThan(900);
  expect(errorsAfterAsk(evs, 'opening')).toEqual([]);

  // (b) Task: the answer the task asked for, then "Thank you." every 1.5 s for 8 s. The moderator
  // still asks whether that is all (≈3.5 s after their last real words), not only once the room is quiet.
  await expect(session).toHaveAttribute('data-step', 'task_price', { timeout: 20_000 });
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);
  await setRules(page, [['costs', 'DELIVERED']]);
  await says(page, 'Okay, here it is. The Aurora desk lamp costs eighty-nine dollars.');
  const said = (await log(page)).filter((e) => e.kind === 'transcript.participant').at(-1)!;
  const bursts = (async () => {
    for (let i = 0; i < 6; i++) {
      await page.waitForTimeout(400);
      await sayO(page, i % 2 ? 'Transcribe only' : 'Thank you.', 800);
    }
  })();
  const check = await waitEvent(page, (e) => e.kind === 'observation' && e.data.kind === 'finish_check', 15_000, 'is that all');
  await bursts;
  evs = await log(page);
  save('noise', evs);
  expect(check.t - said.t).toBeLessThan(7000);
  const noises = evs.filter((e) => e.kind === 'transcript.participant' && e.data.noise && e.stepId === 'task_price');
  expect(noises.length).toBe(6);
  expect(noises.some((e) => e.t < check.t) && noises.some((e) => e.t > check.t)).toBe(true); // it came between the bursts
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && /is that all for this task/i.test(String(e.data.text)), 15_000, 'question audible');
  // Noise is never classified, never an "addressed" turn.
  const checks = await page.evaluate(() => (window as unknown as { __taRunner: { turnChecks: { text: string }[] } }).__taRunner.turnChecks.map((c) => c.text));
  expect(checks.some((t) => /thank you|transcribe/i.test(t))).toBe(false);
  expect(openaiHits.every((u) => u.endsWith('/v1/realtime/calls'))).toBe(true);
  await context.close();
});

test('M14 · the runner, not the model, keeps the session moving: repeated taps store one answer; a model that records the same answers again instead of completing the step gets "already recorded" (no second `answer` event) and the runner advances; a model that never replies → after ~12 s the runner records the answer itself and goes on', async () => {
  test.setTimeout(180_000);
  const steps = [
    task({
      id: 'task_find',
      title: 'Find',
      instruction: 'Find the Aurora desk lamp.',
      probes: ['What did you expect to find on the first page?'],
      postTaskQuestions: [
        { id: 'why', prompt: 'What made that easy or hard?', kind: 'open', required: true },
        { id: 'rate', prompt: 'How confident are you that you found the right lamp?', kind: 'rating', scale: { min: 1, max: 5 }, required: true },
      ],
    }),
    { id: 'wrapup', type: 'interview', title: 'Wrap-up', goal: 'Impression', questions: ['How would you describe the website to a friend?'], maxFollowUps: 0 },
    { id: 'last', type: 'interview', title: 'Last', goal: 'Anything else', questions: ['Is there anything else you would like to add?'], maxFollowUps: 0 },
  ];
  // Probing is on, so after the last post-task answer the step is handed back to the model (it may probe).
  const { token, studyId } = await createStudy('Mock stall', protocol(steps, { probingLevel: 'light', maxProbesPerStep: 1 }));
  const { context, page, openaiHits } = await newPage();
  await start(page, token);
  const session = page.getByTestId('session');
  await waitIdle(page);
  await says(page, "Yes, I'm ready.");
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);
  await page.getByTestId('skip-task').click();
  await expect(page.getByTestId('question-prompt')).toHaveText('What made that easy or hard?', { timeout: 10_000 });
  await waitIdle(page);
  await says(page, 'Nothing really.');
  await waitEvent(page, (e) => e.kind === 'answer' && e.data.questionId === 'why', 10_000, 'why');
  await expect(page.getByTestId('question-prompt')).toHaveText('How confident are you that you found the right lamp?', { timeout: 10_000 });
  await waitIdle(page);

  // From here on the model only repeats record_answer. Five quick taps on "4".
  await mockConfig(page, { loop: true });
  const four = page.locator('[data-testid=question-card] [data-value="4"]');
  await four.click();
  const rated = await waitEvent(page, (e) => e.kind === 'answer' && e.data.questionId === 'rate', 5000, 'rate');
  for (let i = 0; i < 4; i++) await four.click({ timeout: 2000 }).catch(() => {});
  await expect(session).toHaveAttribute('data-step', 'wrapup', { timeout: 12_000 });
  let evs = await log(page);
  const entered = evs.find((e) => e.kind === 'step.enter' && e.stepId === 'wrapup')!;
  expect(entered.t - rated.t).toBeLessThan(9000);
  expect(answersOf(evs, 'rate')).toHaveLength(1);
  expect(answersOf(evs, 'why')).toHaveLength(1);
  const dup = evs.filter((e) => e.kind === 'moderator.tool' && e.data.name === 'record_answer' && e.data.duplicate);
  expect(dup.length).toBeGreaterThan(0);
  expect(evs.some((e) => e.kind === 'observation' && e.data.kind === 'auto_advance')).toBe(true);
  // (The only complete_step so far is the intro's, logged under the step it entered.)
  expect(evs.filter((e) => e.kind === 'moderator.tool' && e.data.name === 'complete_step')).toHaveLength(1);
  const told = await page.evaluate(() => JSON.stringify((window as unknown as { __mockRt: { sent: unknown[] } }).__mockRt.sent));
  expect(told).toContain('already recorded');
  await mockConfig(page, { loop: false });

  // A model that never replies: the answer turn is handed over twice (the client's own retry), nothing
  // comes back, and ~12 s later the runner records the participant's words and enters the next step.
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.stepId === 'wrapup' && /describe the website/.test(String(e.data.text)), 15_000, 'wrap-up asked');
  await waitIdle(page);
  await mockConfig(page, { deadCreates: 2 });
  await says(page, 'A small tidy shop.');
  const turnEnd = await waitEvent(page, (e) => e.kind === 'observation' && e.data.kind === 'turn_end' && e.stepId === 'wrapup', 10_000, 'turn end');
  const rec = await waitEvent(page, (e) => e.kind === 'observation' && e.data.kind === 'stall_recovered', 25_000, 'stall recovered');
  expect(rec.data.action).toBe('record');
  expect(rec.t - turnEnd.t).toBeGreaterThan(11_000);
  expect(rec.t - turnEnd.t).toBeLessThan(16_000);
  await expect(session).toHaveAttribute('data-step', 'last', { timeout: 10_000 });
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.stepId === 'last' && /anything else/.test(String(e.data.text)), 20_000, 'next question audible');
  evs = await log(page);
  save('stall', evs);
  expect(answersOf(evs, 'wrapup_q1').map((e) => e.data.text)).toEqual(['A small tidy shop.']);
  await page.waitForTimeout(2500);
  const d = await lastSession(studyId);
  expect(d.answers.map((x) => x.questionId).sort()).toEqual(['rate', 'why', 'wrapup_q1']);
  expect(openaiHits.every((u) => u.endsWith('/v1/realtime/calls'))).toBe(true);
  await context.close();
});

test('M15 · offline: a calm notice, the session and its task clock pause, the voice connection is rebuilt when the network is back and the moderator picks up at the same step; a reload in the middle of the post-task questions asks only the open one; an answer given while offline survives a reload (stored events are sent first)', async () => {
  test.setTimeout(300_000);
  const steps = [
    task({
      id: 'task_find',
      title: 'Find',
      instruction: 'Find the Aurora desk lamp.',
      postTaskQuestions: [
        { id: 'why', prompt: 'What made that easy or hard?', kind: 'open', required: true },
        { id: 'rate', prompt: 'How confident are you that you found the right lamp?', kind: 'rating', scale: { min: 1, max: 5 }, required: true },
      ],
    }),
    { id: 'wrapup', type: 'interview', title: 'Wrap-up', goal: 'Impression', questions: ['How would you describe the website to a friend?'], maxFollowUps: 0 },
  ];
  const { token, studyId } = await createStudy('Mock offline', protocol(steps));
  const { context, page, openaiHits } = await newPage();
  page.on('dialog', (d) => void d.accept());
  // No network: the voice service cannot be reached either (the mock answers these locally otherwise).
  let offline = false;
  await context.route('**/api/p/sessions/*/realtime-token', (r) => (offline ? r.abort('internetdisconnected') : r.fallback()));
  await context.route('https://api.openai.com/v1/realtime/calls', (r) => (offline ? r.abort('internetdisconnected') : r.fallback()));
  const net = async (on: boolean) => {
    offline = !on;
    await context.setOffline(!on);
  };
  const runner = <T,>(fn: string) => page.evaluate((f) => new Function('r', `return ${f}`)((window as unknown as { __taRunner: unknown }).__taRunner), fn) as Promise<T>;

  await start(page, token);
  const session = page.getByTestId('session');
  await waitIdle(page);
  await says(page, "Yes, I'm ready.");
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);
  await page.waitForTimeout(2500);
  const startedBefore = await runner<number>('r.snapshot.taskStartedAt');

  // ── (a) The network goes away during the task.
  await net(false);
  const notice = page.getByTestId('offline-notice');
  await expect(notice).toBeVisible({ timeout: 8000 });
  await expect(notice).toHaveText('You’re offline. Your session is paused and will continue when the connection is back.');
  await expect(session).toHaveAttribute('data-status', 'paused');
  await expect(page.getByTestId('task-text')).toContainText('Paused');
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(OUT, 'mock-offline-notice.png') });
  await page.evaluate(() => (window as unknown as { __mockRt: { drop(): void } }).__mockRt.drop());
  // The reconnect attempts fail (≈7 s); the session stays a voice session and waits.
  await page.waitForTimeout(11_000);
  await expect(session).toHaveAttribute('data-mode', 'voice');
  await expect(notice).toBeVisible();
  await expect(page.getByTestId('manual-panel')).toHaveCount(0);
  let evs = await log(page);
  expect(evs.some((e) => e.kind === 'observation' && e.data.kind === 'connection_offline')).toBe(true);
  expect(evs.some((e) => e.kind === 'session.error')).toBe(false);
  // Nothing is said, nudged or timed while offline.
  const off = evs.find((e) => e.kind === 'observation' && e.data.kind === 'connection_offline')!;
  expect(evs.filter((e) => e.t > off.t && ['transcript.moderator', 'moderator.nudge', 'task.end'].includes(e.kind))).toEqual([]);

  // Back online: the voice returns by itself, the moderator picks up, the notice goes away.
  await net(true);
  const back = await waitEvent(page, (e) => e.kind === 'observation' && e.data.kind === 'realtime_reconnected', 20_000, 'reconnected');
  await expect(notice).toHaveCount(0, { timeout: 10_000 });
  await expect(session).toHaveAttribute('data-step', 'task_find');
  await expect(session).toHaveAttribute('data-task-phase', 'active');
  await expect(session).toHaveAttribute('data-mode', 'voice');
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > back.t, 15_000, 'moderator picks up');
  evs = await log(page);
  const on = evs.find((e) => e.kind === 'observation' && e.data.kind === 'connection_online')!;
  expect(Number(on.data.pausedMs)).toBeGreaterThan(10_000);
  const briefed = await page.evaluate(() => JSON.stringify((window as unknown as { __mockRt: { sent: unknown[] } }).__mockRt.sent.slice(-12)));
  expect(briefed).toContain('short connection problem');
  // The task clock stood still while offline.
  const startedAfter = await runner<number>('r.snapshot.taskStartedAt');
  expect(startedAfter - startedBefore).toBeGreaterThan(10_000);
  expect(Math.abs(startedAfter - startedBefore - Number(on.data.pausedMs))).toBeLessThan(50);
  // What was queued while offline reaches the server.
  await expect
    .poll(async () => ((await lastSession(studyId)) as unknown as { events: StoredEvent[] }).events.some((e) => e.kind === 'observation' && e.data.kind === 'connection_online'), { timeout: 15_000 })
    .toBe(true);
  await waitIdle(page);

  // ── (b) Finish the task, answer the first post-task question; reload while the second is open.
  await page.getByTestId('im-done').click();
  await waitEvent(page, (e) => e.kind === 'transcript.moderator' && /how do you feel/i.test(String(e.data.text)), 15_000, 'how did it go');
  await waitIdle(page, 300);
  await says(page, 'It went fine, I found the lamp.');
  const end = await waitEvent(page, (e) => e.kind === 'task.end', 20_000, 'task.end');
  // The paused time is not task time.
  expect(Number(end.data.startedAt)).toBe(startedAfter);
  await expect(page.getByTestId('question-prompt')).toHaveText('What made that easy or hard?', { timeout: 10_000 });
  await waitIdle(page);
  await says(page, 'The search box made it easy to find the lamp right away.');
  await waitEvent(page, (e) => e.kind === 'answer' && e.data.questionId === 'why', 10_000, 'why');
  await expect(page.getByTestId('question-prompt')).toHaveText('How confident are you that you found the right lamp?', { timeout: 10_000 });
  await waitIdle(page);
  await reloadAndContinue(page);
  await expect(session).toHaveAttribute('data-step', 'task_find');
  await expect(session).toHaveAttribute('data-task-phase', 'post', { timeout: 10_000 });
  const again = await waitEvent(page, (e) => e.kind === 'transcript.moderator', 20_000, 'welcome back');
  expect(String(again.data.text)).toBe("Welcome back. Let's pick up where we left off. How confident are you that you found the right lamp?");
  await expect(page.getByTestId('question-prompt')).toHaveText('How confident are you that you found the right lamp?', { timeout: 10_000 });
  await waitIdle(page);

  // ── (c) Offline again; the participant answers on screen, then reloads (which fails without a
  // network). Back online the page loads, sends the stored events first and resumes after that answer.
  await net(false);
  await expect(page.getByTestId('offline-notice')).toBeVisible({ timeout: 8000 });
  await page.locator('[data-testid=question-card] [data-value="4"]').click();
  await waitEvent(page, (e) => e.kind === 'answer' && e.data.questionId === 'rate', 5000, 'rate while offline');
  await page.waitForTimeout(3000); // an upload attempt fails; the queue is kept in this browser
  const sid = (await storedSession(page, token))!.sessionId;
  const kept = await page.evaluate((k) => (JSON.parse(localStorage.getItem(k) ?? '{"events":[]}') as { events: { kind: string }[] }).events.map((e) => e.kind), `ta:pending:${sid}`);
  expect(kept).toContain('answer');
  await page.reload().catch(() => {}); // no network: the browser's error page
  await expect(page.getByTestId('session')).toHaveCount(0);
  await net(true);
  await page.goto(`${WEB}/s/${token}`);
  await expect(page.getByTestId('resume')).toBeVisible({ timeout: 20_000 });
  expect(await page.evaluate((k) => localStorage.getItem(k), `ta:pending:${sid}`)).toBeNull();
  await page.getByTestId('resume-continue').click();
  await expect(session).toBeVisible({ timeout: 20_000 });
  await expect(session).toHaveAttribute('data-step', 'wrapup', { timeout: 15_000 });
  const last = await waitEvent(page, (e) => e.kind === 'transcript.moderator', 20_000, 'welcome back 2');
  expect(String(last.data.text)).toBe("Welcome back. Let's pick up where we left off. How would you describe the website to a friend?");
  save('offline', await log(page));
  const d = (await lastSession(studyId)) as unknown as Detail;
  expect((await call<{ sessions: unknown[] }>('GET', `/api/studies/${studyId}/sessions`)).sessions.length).toBe(1);
  expect(d.answers.map((x) => `${x.questionId}:${x.value ?? x.text}`).sort()).toEqual(['rate:4', 'why:The search box made it easy to find the lamp right away.']);
  expect(d.taskResults.map((r) => r.stepId)).toEqual(['task_find']);
  expect(openaiHits.filter((u) => !u.endsWith('/v1/realtime/calls'))).toEqual([]);
  await context.close();
});

test('M16 · layout: instructions with paragraphs and "1." / "-" lists render as real lists (task card, question card) and are read as "First: …"; the bottom bar never clips or wraps at any panel width — "Stop & withdraw" is always whole, eye tracking is an icon with a label', async () => {
  test.setTimeout(180_000);
  const INSTRUCTION = 'Imagine you are furnishing a small home office.\n\n1. Find the Aurora desk lamp.\n2. Check what it costs.\n3. Add it to the cart.\n\nKeep in mind:\n- Stay on this website.\n- Think out loud while you work.';
  const steps = [
    task({
      id: 'task_office',
      title: 'Home office',
      instruction: INSTRUCTION,
      postTaskQuestions: [{ id: 'parts', prompt: 'Please tell me about two things:\n1. What was easy?\n2. What was hard?', kind: 'open', required: true }],
    }),
    task({ id: 'task_b', title: 'Posters', instruction: 'Have a look at the poster section.' }),
  ];
  const { token } = await createStudy('Mock formatting', protocol(steps));
  const { context, page, openaiHits } = await newPage();
  await start(page, token);
  const session = page.getByTestId('session');
  await waitIdle(page);
  await says(page, "Yes, I'm ready.");
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 40_000 });
  await waitIdle(page);

  // Read naturally, and recognised as the reading although the text has markers and line breaks.
  const read = (await log(page)).find((e) => e.kind === 'transcript.moderator' && e.stepId === 'task_office')!;
  expect(String(read.data.text)).toBe(
    "Task one of two. Imagine you are furnishing a small home office. First: Find the Aurora desk lamp. Second: Check what it costs. Third: Add it to the cart. Keep in mind: Stay on this website. Think out loud while you work. When you're finished, just tell me, or press I'm done.",
  );
  expect((await log(page)).find((e) => e.kind === 'task.start')!.data.trigger).toBe('briefed');
  const text = page.getByTestId('task-instruction-text');
  await expect(text.locator('ol > li')).toHaveText(['Find the Aurora desk lamp.', 'Check what it costs.', 'Add it to the cart.']);
  await expect(text.locator('ul > li')).toHaveText(['Stay on this website.', 'Think out loud while you work.']);
  await expect(text.locator('p')).toHaveText(['Imagine you are furnishing a small home office.', 'Keep in mind:']);
  expect(await text.innerText()).not.toMatch(/(^|\n)\s*(\d\.|- )/); // the markers themselves are not shown as text

  // The bottom bar with every indicator on (eye tracking, limited tracking), muted ("Unmute" is the longest label).
  await page.evaluate(() => {
    const r = (window as unknown as { __taRunner: { set(p: unknown): void; toggleMute(): void } }).__taRunner;
    Object.defineProperty(r, 'eyeTracking', { get: () => true, configurable: true });
    r.set({ appStatus: 'limited' });
    r.toggleMute();
  });
  const fits = async (label: string) => {
    const box = await page.evaluate(() => {
      const w = document.querySelector('[data-testid=withdraw]') as HTMLElement;
      const row = w.parentElement as HTMLElement;
      const panel = document.querySelector('[data-testid=panel]') as HTMLElement;
      const p = panel.getBoundingClientRect();
      const kids = [...row.children].map((c) => {
        const r = (c as HTMLElement).getBoundingClientRect();
        return { l: r.left, r: r.right, t: r.top, h: r.height, sw: (c as HTMLElement).scrollWidth, cw: (c as HTMLElement).clientWidth, text: (c as HTMLElement).innerText };
      });
      return { panel: { l: p.left, r: p.right }, kids, rowScroll: row.scrollWidth, rowClient: row.clientWidth };
    });
    expect(box.rowScroll, `${label}: row overflows`).toBeLessThanOrEqual(box.rowClient);
    for (const k of box.kids) {
      expect(k.l, `${label}: "${k.text}" clipped left`).toBeGreaterThanOrEqual(box.panel.l);
      expect(k.r, `${label}: "${k.text}" clipped right`).toBeLessThanOrEqual(box.panel.r + 0.5);
      expect(k.h, `${label}: "${k.text}" wrapped`).toBeLessThanOrEqual(34);
      expect(k.sw, `${label}: "${k.text}" overflows itself`).toBeLessThanOrEqual(k.cw + 1);
    }
    // One line: every item starts at the same height (±4 px).
    expect(Math.max(...box.kids.map((k) => k.t + k.h / 2)) - Math.min(...box.kids.map((k) => k.t + k.h / 2)), `${label}: more than one line`).toBeLessThan(6);
    expect(box.kids.map((k) => k.text)).toEqual(['Finish early', 'Stop & withdraw']);
    // The controls row above it (Mute, Pause, Type and the status icons): one line, nothing clipped.
    const ctl = await page.evaluate(() => {
      const row = document.querySelector('[data-testid=controls-row]') as HTMLElement;
      const p = (document.querySelector('[data-testid=panel]') as HTMLElement).getBoundingClientRect();
      const kids = [...row.children].map((c) => {
        const r = (c as HTMLElement).getBoundingClientRect();
        return { l: r.left, r: r.right, mid: r.top + r.height / 2, h: r.height, id: (c as HTMLElement).dataset.testid ?? '' };
      });
      return { panel: { l: p.left, r: p.right }, kids, rowScroll: row.scrollWidth, rowClient: row.clientWidth };
    });
    expect(ctl.rowScroll, `${label}: controls overflow`).toBeLessThanOrEqual(ctl.rowClient);
    expect(ctl.kids.map((k) => k.id).slice(0, 3)).toEqual(['mute', 'pause', 'open-composer']);
    for (const k of ctl.kids) {
      expect(k.l, `${label}: ${k.id} clipped left`).toBeGreaterThanOrEqual(ctl.panel.l);
      expect(k.r, `${label}: ${k.id} clipped right`).toBeLessThanOrEqual(ctl.panel.r + 0.5);
      expect(k.h, `${label}: ${k.id} wrapped`).toBeLessThanOrEqual(34);
    }
    expect(Math.max(...ctl.kids.map((k) => k.mid)) - Math.min(...ctl.kids.map((k) => k.mid)), `${label}: controls on more than one line`).toBeLessThan(6);
  };
  await expect(page.getByTestId('eye-indicator')).toHaveAttribute('aria-label', 'Eye tracking is on');
  await expect(page.getByTestId('limited-indicator')).toBeVisible();
  await fits('wide 1280');
  await page.getByTestId('panel').screenshot({ path: path.join(OUT, 'bar-wide-panel-all.png') });
  await page.setViewportSize({ width: 900, height: 800 });
  await fits('wide 900');
  // Without the indicators (the usual case) the labels are there.
  await page.evaluate(() => {
    const r = (window as unknown as { __taRunner: { set(p: unknown): void; toggleMute(): void } }).__taRunner;
    Object.defineProperty(r, 'eyeTracking', { get: () => false, configurable: true });
    r.set({ appStatus: 'ready' });
    r.toggleMute();
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByTestId('mute')).toHaveText('Mute');
  await expect(page.getByTestId('open-composer')).toHaveText('Type');
  // In the 360 px panel the three labels are visible (not just icons).
  for (const [id, label] of [['mute', 'Mute'], ['pause', 'Pause'], ['open-composer', 'Type']] as const) await expect(page.getByTestId(id).getByText(label, { exact: true })).toBeVisible();
  await fits('wide, plain');
  await page.getByTestId('panel').screenshot({ path: path.join(OUT, 'bar-wide-panel.png') });
  await page.screenshot({ path: path.join(OUT, 'format-task-wide.png') });
  // Eye tracking only.
  await page.evaluate(() => {
    const r = (window as unknown as { __taRunner: { set(p: unknown): void } }).__taRunner;
    Object.defineProperty(r, 'eyeTracking', { get: () => true, configurable: true });
    r.set({ appStatus: 'limited' });
    r.set({ appStatus: 'ready' });
  });
  await fits('wide, eye tracking');
  await expect(page.getByTestId('mute')).toHaveText('Mute'); // with one indicator the labels still fit the 360 px panel
  await page.getByTestId('panel').screenshot({ path: path.join(OUT, 'bar-wide-panel-eye.png') });
  // Bottom sheet (under 900 px), opened, down to a phone width.
  for (const w of [899, 600, 390, 320]) {
    await page.setViewportSize({ width: w, height: 860 });
    await expect(session).toHaveAttribute('data-layout', 'sheet');
    if ((await page.getByTestId('panel').getAttribute('data-sheet')) !== 'open') await page.getByTestId('sheet-toggle').click();
    await expect(page.getByTestId('withdraw')).toBeVisible();
    await fits(`sheet ${w}`);
    await expect(page.getByTestId('task-instruction-text').locator('ol > li')).toHaveCount(3);
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT, `format-task-sheet-${w}.png`) });
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // The question card renders the same structure, and its reading is recognised.
  await page.getByTestId('skip-task').click();
  const prompt = page.getByTestId('question-prompt');
  await expect(prompt.locator('ol > li')).toHaveText(['What was easy?', 'What was hard?'], { timeout: 10_000 });
  const asked = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && /two things/.test(String(e.data.text)), 15_000, 'question read');
  expect(String(asked.data.text)).toBe("No problem, let's move on. Please tell me about two things: First: What was easy? Second: What was hard?");
  await page.screenshot({ path: path.join(OUT, 'format-question-card.png') });
  await waitIdle(page);
  await says(page, 'Finding the lamp was easy, but the price was hard to see on that page.');
  const ans = await waitEvent(page, (e) => e.kind === 'answer' && e.data.questionId === 'parts', 10_000, 'answer');
  expect(ans.data.text).toBe('Finding the lamp was easy, but the price was hard to see on that page.');
  expect(toolErrors(await log(page))).toEqual([]);
  expect(openaiHits.every((u) => u.endsWith('/v1/realtime/calls'))).toBe(true);
  await context.close();
});

test('M17 · device check: a friendly line about a quiet place; after "We can hear you" the room is sampled for a moment — sound that goes on gets a gentle, non-blocking warning ("Check again" clears it in a quiet room)', async () => {
  const { token } = await createStudy('Mock quiet place', protocol([task({ id: 'task_a', title: 'Lamp', instruction: 'Find the Aurora desk lamp.' })]));
  const { context, page } = await newPage();
  await page.goto(`${WEB}/s/${token}`);
  await page.getByTestId('get-started').click();
  await page.getByTestId('opt-age').click();
  await page.getByTestId('accept-consent').click();
  await expect(page.getByTestId('mic-meter')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('quiet-place-tip')).toContainText('a quiet place without other people talking nearby');
  await expect(page.getByTestId('noise-warning')).toHaveCount(0);
  const b64 = fs.readFileSync(path.join(FIX, 'mic_check.wav')).toString('base64');
  const speak = () => page.evaluate((b) => (window as unknown as { __taSpeak: (b: string) => Promise<number> }).__taSpeak(b), b64);
  // 4 s of speech: we hear them at once, and the "stay quiet" window that follows is full of voice.
  const talking = speak();
  await expect(page.getByText('We can hear you.')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('device-continue')).toBeEnabled(); // never blocks
  await talking;
  await expect(page.getByTestId('noise-warning')).toBeVisible({ timeout: 8000 });
  await expect(page.getByTestId('noise-warning')).toContainText('It sounds noisy where you are');
  await expect(page.getByTestId('noise-warning')).toContainText('You can also type your answers.');
  await page.screenshot({ path: path.join(OUT, 'mock-device-noisy.png') });
  await expect(page.getByTestId('device-continue')).toBeEnabled();
  // The (fake) room is silent now.
  await page.getByTestId('noise-recheck').click();
  await expect(page.getByTestId('noise-warning')).toHaveCount(0, { timeout: 8000 });
  await expect(page.getByText('We can hear you.')).toBeVisible();
  await context.close();
});

// ── a real pilot session: practical help, focus, pause, finish early, pacing ──
const tool = (page: Page, name: string, args: Json = {}) =>
  page.evaluate(
    ([n, a]) => (window as unknown as { __taRunner: { handleToolCall(c: unknown): Promise<{ output: Json; respond: boolean }> } }).__taRunner.handleToolCall({ name: n, args: a, callId: `test_${Date.now()}` }),
    [name, args] as const,
  );
const runnerEval = <T,>(page: Page, fn: string) => page.evaluate((f) => new Function('r', `return ${f}`)((window as unknown as { __taRunner: unknown }).__taRunner), fn) as Promise<T>;
const sentText = (page: Page) => page.evaluate(() => JSON.stringify((window as unknown as { __mockRt: { sent: unknown[] } }).__mockRt.sent));
const focused = (page: Page) => page.evaluate(() => `${document.activeElement?.tagName ?? ''}${(document.activeElement as HTMLElement | null)?.dataset?.testid ? `:${(document.activeElement as HTMLElement).dataset.testid}` : ''}`);

test('M18 · practical questions get a direct reply ("How do I scroll?" is never thinking aloud, never a skip reminder), a direct question is answered within ~6 s even when the model stays silent; the app has keyboard focus (also after our own controls, never while typing); stuck prompts wait for real inactivity', async () => {
  test.setTimeout(300_000);
  const steps = [
    task({
      id: 'task_find',
      title: 'Find',
      instruction: "Find Dana Whitfield's post about the Aurora desk lamp.",
      assistance: { generalPrompts: ['What are you looking for right now?'], firstAfterSec: 3, gapSec: 5 },
    }),
    { id: 'wrapup', type: 'interview', title: 'Wrap-up', goal: 'Impression', questions: ['How would you describe the website to a friend?'], maxFollowUps: 0 },
  ];
  const { token } = await createStudy('Mock practical help', protocol(steps));
  const { context, page, openaiHits } = await newPage();
  await start(page, token);
  const session = page.getByTestId('session');
  await waitIdle(page);
  await says(page, "Yes, I'm ready.");
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  const started = await waitEvent(page, (e) => e.kind === 'task.start', 5000, 'task start');
  expect(started.data.trigger).toBe('briefed');
  // The briefing follows the participant's "ready" without an extra model round-trip.
  const entered = (await log(page)).find((e) => e.kind === 'step.enter' && e.stepId === 'task_find')!;
  const briefing = (await log(page)).find((e) => e.kind === 'speech.start' && e.data.who === 'moderator' && e.t >= entered.t)!;
  console.log(`briefing audible ${((briefing.t - entered.t) / 1000).toFixed(2)}s after step.enter`);
  expect(briefing.t - entered.t).toBeLessThan(1500);

  // ── Keyboard focus: the app has it when the task starts (arrow keys / Page Down work without a click).
  const frame = page.frames().find((f) => f.parentFrame() === page.mainFrame())!;
  const elapsed = async () => (await runnerEval<number>(page, 'r.queue.now()')) - started.t;
  await expect.poll(() => focused(page), { timeout: 5000 }).toBe('IFRAME:app-frame');
  await expect.poll(() => frame.evaluate(() => document.hasFocus()), { timeout: 5000 }).toBe(true);
  // After one of our own controls it goes back to the app …
  await page.getByTestId('mute').click();
  await page.getByTestId('mute').click();
  await expect.poll(() => focused(page), { timeout: 5000 }).toBe('IFRAME:app-frame');
  // … but never while they type: the message box keeps the focus.
  await page.getByTestId('open-composer').click();
  await expect.poll(() => focused(page)).toBe('INPUT:composer-input');
  await page.waitForTimeout(1200);
  expect(await focused(page)).toBe('INPUT:composer-input');
  await page.keyboard.type('just a note');
  await expect(page.getByTestId('composer-input')).toHaveValue('just a note');
  await page.getByTestId('composer-input').fill('');
  await page.getByRole('button', { name: 'Close keyboard' }).click();
  await expect.poll(() => focused(page), { timeout: 5000 }).toBe('IFRAME:app-frame');

  // ── No stuck prompt early in a task, however idle (the ladder says 3 s; the floor is 45 s).
  await expect.poll(elapsed, { timeout: 30_000 }).toBeGreaterThan(20_000);
  expect((await log(page)).some((e) => e.kind === 'task.assist')).toBe(false);

  // ── "How do I scroll?": the classifier takes it for thinking aloud (NO) — it is answered anyway, at
  // once, with the instruction to answer practical questions directly.
  await setRules(page, [['.*', 'NO']]);
  await says(page, 'How do I scroll? Do I need to use the mouse?');
  const asked1 = (await log(page)).filter((e) => e.kind === 'speech.stop' && e.data.who === 'participant').at(-1)!;
  const reply1 = await waitEvent(page, (e) => e.kind === 'speech.start' && e.data.who === 'moderator' && e.t > asked1.t, 8000, 'reply to the scroll question');
  expect(reply1.t - asked1.t).toBeLessThan(6000);
  let checks = await runnerEval<{ text: string; label: string; via: string }[]>(page, 'r.turnChecks');
  expect(checks.at(-1)).toMatchObject({ label: 'ADDRESSED', via: 'model+question' });
  let sent = await sentText(page);
  expect(sent).toContain('OPERATING the session or the browser');
  expect(sent).toContain('How do I scroll? Do I need to use the mouse?');
  expect(sent).toContain('# Practical answers');
  await waitIdle(page);

  // ── A question the model says nothing to (the pilot session: 22 s of silence): the runner asks again after ~6 s.
  await mockConfig(page, { emptyReplies: 1 });
  await says(page, 'Whose post again?');
  const asked2 = (await log(page)).filter((e) => e.kind === 'speech.stop' && e.data.who === 'participant').at(-1)!;
  const dog = await waitEvent(page, (e) => e.kind === 'observation' && e.data.kind === 'question_watchdog', 12_000, 'question watchdog');
  expect(dog.data.text).toBe('Whose post again?');
  const reply2 = await waitEvent(page, (e) => e.kind === 'speech.start' && e.data.who === 'moderator' && e.t > asked2.t, 6000, 'overdue reply');
  expect(reply2.t - asked2.t).toBeGreaterThan(5000);
  expect(reply2.t - asked2.t).toBeLessThan(9000);
  sent = await sentText(page);
  expect(sent).toContain('They are still waiting for your answer.');
  await waitIdle(page);

  // ── Stuck twice 1 min into a 10-minute task: no skip reminder yet (not before a quarter of the limit),
  // and a question is never answered with one.
  await setRules(page, [["can't find|don't see|scroll", 'STUCK']]);
  const fromStuck = (await log(page)).at(-1)!.t;
  await says(page, "Hmm. I don't see the post.");
  await page.waitForTimeout(1200);
  await says(page, "I really can't find that post anywhere.");
  await page.waitForTimeout(1200);
  await says(page, 'Can you tell me how to scroll?'); // (classified STUCK by the mock: still a question → answered)
  await waitEvent(page, (e) => e.kind === 'speech.start' && e.data.who === 'moderator' && e.t > fromStuck, 8000, 'reply, not a reminder');
  await waitIdle(page);
  let evs = await log(page);
  expect(evs.some((e) => e.kind === 'observation' && e.data.kind === 'skip_reminder')).toBe(false);
  expect(modLines(evs, fromStuck).join(' ')).not.toMatch(/skip this one/i);
  checks = await runnerEval(page, 'r.turnChecks');
  expect(checks.at(-1)).toMatchObject({ text: 'Can you tell me how to scroll?', label: 'ADDRESSED' });
  expect(checks.filter((c) => c.label === 'STUCK')).toHaveLength(2);

  // ── Stuck prompts need real inactivity. We are past 45 s now; the pointer keeps moving over the app
  // (reading, hovering) for 20 s after their last words: no prompt, although nobody speaks.
  await setRules(page, [['.*', 'NO']]);
  const spokeLast = evs.filter((e) => e.kind === 'speech.stop' && e.data.who === 'participant').at(-1)!.t - started.t;
  const box = (await page.getByTestId('app-frame').boundingBox())!;
  for (let i = 0; i < 40 && ((await elapsed()) < 50_000 || (await elapsed()) - spokeLast < 20_000); i++) {
    await page.mouse.move(box.x + 80 + (i % 5) * 60, box.y + 120 + (i % 3) * 70, { steps: 4 });
    await page.waitForTimeout(2000);
  }
  const lastMove = await runnerEval<number>(page, 'r.queue.now()');
  evs = await log(page);
  expect(evs.some((e) => e.kind === 'task.assist')).toBe(false);
  // Then nothing at all: the prompt comes after 15 s of silence and no activity.
  const assist = await waitEvent(page, (e) => e.kind === 'task.assist', 30_000, 'stuck prompt');
  expect(assist.data).toMatchObject({ level: 'general', text: 'What are you looking for right now?', via: 'stuck' });
  expect(assist.t - lastMove).toBeGreaterThan(12_000);
  const lastSpeech = (await log(page)).filter((e) => e.kind === 'speech.stop' && e.data.who === 'participant' && e.t < assist.t).at(-1)!;
  expect(assist.t - lastSpeech.t).toBeGreaterThan(15_000);
  save('practical-help', await log(page));
  expect(toolErrors(await log(page))).toEqual([]);
  expect(openaiHits.every((u) => u.endsWith('/v1/realtime/calls'))).toBe(true);
  await context.close();
});

test('M19 · pause: "Paused. Nothing you say is being listened to." — the microphone is off, nothing is transcribed, the moderator is silent, the task clock and its time limit stand still; Resume continues the same step ("Welcome back. We were on …"); the moderator can pause too (pause_session); a muted microphone holds the question instead of skipping it for silence', async () => {
  test.setTimeout(300_000);
  const steps = [
    task({ id: 'task_find', title: 'Find', instruction: 'Find the Aurora desk lamp.', timeLimitSec: 30, postTaskQuestions: [{ id: 'why', prompt: 'What made that easy or hard?', kind: 'open', required: true }] }),
    task({ id: 'task_decor', title: 'Decor', instruction: 'Have a look at the decor section.' }),
  ];
  const { token, studyId } = await createStudy('Mock pause', protocol(steps));
  const { context, page, openaiHits } = await newPage();
  await start(page, token);
  const session = page.getByTestId('session');
  await waitIdle(page);
  await says(page, "Yes, I'm ready.");
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);
  await page.waitForTimeout(3000);
  const startedBefore = await runnerEval<number>(page, 'r.snapshot.taskStartedAt');
  const deadlineBefore = await runnerEval<number>(page, 'r.snapshot.taskDeadline');
  const micOn = () => runnerEval<boolean>(page, 'r.opts.mic.getAudioTracks().every((t) => t.enabled)');
  expect(await micOn()).toBe(true);

  // ── (a) Pause with the button, ~5 s into a task with a 30 s limit; stay paused past the limit.
  await page.getByTestId('pause').click();
  const paused = page.getByTestId('paused');
  await expect(paused).toBeVisible();
  await expect(paused.getByRole('heading')).toHaveText('Paused.');
  await expect(paused).toContainText('Nothing you say is being listened to.');
  await expect(session).toHaveAttribute('data-status', 'on_hold');
  expect(await micOn()).toBe(false);
  const p1 = await waitEvent(page, (e) => e.kind === 'session.paused', 3000, 'session.paused');
  expect(p1.data).toMatchObject({ source: 'button', stepIndex: 0 });
  expect(p1.stepId).toBe('task_find');
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(OUT, 'mock-paused.png') });
  // The overlay covers the app and the panel: the controls underneath cannot be used.
  const cover = await page.evaluate(() => {
    const o = document.querySelector('[data-testid=paused]')!.getBoundingClientRect();
    const d = document.querySelector('[data-testid=im-done]')!.getBoundingClientRect();
    return { full: o.width >= window.innerWidth - 1, top: document.elementFromPoint(d.left + d.width / 2, d.top + d.height / 2)?.closest('[data-testid=paused]') != null };
  });
  expect(cover).toEqual({ full: true, top: true });
  // Whatever is said now is not listened to: no transcript, no reply, no "I'm done".
  await setRules(page, [['.*', 'DONE']]);
  await says(page, "I'm done. Also, this is a private phone call, please do not listen.");
  await page.waitForTimeout(33_000);
  let evs = await log(page);
  expect(evs.filter((e) => e.t > p1.t && ['transcript.participant', 'transcript.moderator', 'speech.start', 'task.end', 'moderator.nudge', 'task.assist'].includes(e.kind))).toEqual([]);
  expect(evs.filter((e) => e.t > p1.t && e.kind === 'observation' && ['wrap_up', 'answer_silence_reprompt', 'question_skipped'].includes(String(e.data.kind)))).toEqual([]);
  await expect(session).toHaveAttribute('data-task-phase', 'active'); // the 30 s limit did not run out
  await setRules(page, [['.*', 'NO']]);

  // Resume: same step, the moderator says where we were, the clock carries on from where it stood.
  await page.getByTestId('resume-session').click();
  await expect(paused).toHaveCount(0);
  const r1 = await waitEvent(page, (e) => e.kind === 'session.resumed_from_pause', 3000, 'resumed');
  expect(Number(r1.data.pausedMs)).toBeGreaterThan(33_000);
  expect(await micOn()).toBe(true);
  const back = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > r1.t, 15_000, 'welcome back');
  expect(String(back.data.text)).toBe('Welcome back. We were on task one of two: Find the Aurora desk lamp.');
  await expect(session).toHaveAttribute('data-step', 'task_find');
  await expect(session).toHaveAttribute('data-task-phase', 'active');
  const startedAfter = await runnerEval<number>(page, 'r.snapshot.taskStartedAt');
  const deadlineAfter = await runnerEval<number>(page, 'r.snapshot.taskDeadline');
  expect(Math.abs(startedAfter - startedBefore - Number(r1.data.pausedMs))).toBeLessThan(60);
  expect(Math.abs(deadlineAfter - deadlineBefore - Number(r1.data.pausedMs))).toBeLessThan(60);
  await expect.poll(() => focused(page), { timeout: 5000 }).toBe('IFRAME:app-frame'); // and the keyboard is back in the app

  // ── (b) The time limit runs out normally afterwards; paused time is not task time.
  const end = await waitEvent(page, (e) => e.kind === 'task.end', 40_000, 'task.end (time limit)');
  expect(end.data.outcome).toBe('timeout');
  expect(Number(end.data.durationMs)).toBeGreaterThan(29_000);
  expect(Number(end.data.durationMs)).toBeLessThan(40_000);
  expect(end.t - p1.t).toBeGreaterThan(55_000); // ≈ 25 s of task left + 33 s paused, on the session clock
  await expect(page.getByTestId('question-prompt')).toHaveText('What made that easy or hard?', { timeout: 15_000 });
  const asked = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && /easy or hard/.test(String(e.data.text)), 15_000, 'question asked');
  await waitIdle(page);

  // ── (c) Muted microphone: the question is held (hint on screen), never re-read into the muted mic, never skipped.
  await page.getByTestId('mute').click();
  await expect(page.getByTestId('mic-hint')).toBeVisible({ timeout: 3000 });
  await expect(page.getByTestId('mic-hint')).toContainText('Your microphone is muted. Unmute to answer, or type your answer.');
  await page.screenshot({ path: path.join(OUT, 'mock-muted-hold.png') });
  await page.waitForTimeout(36_000); // re-prompt after 12 s + skip after 20 s more, if it were not held
  evs = await log(page);
  expect(evs.filter((e) => e.t > asked.t && e.kind === 'observation' && ['answer_silence_reprompt', 'question_skipped'].includes(String(e.data.kind)))).toEqual([]);
  expect(evs.filter((e) => e.kind === 'observation' && e.data.kind === 'muted_hold')).toHaveLength(1);
  expect(modLines(evs, asked.t)).toEqual([]);
  await expect(page.getByTestId('question-prompt')).toHaveText('What made that easy or hard?');
  // Unmute (from the hint): the hint goes, and the answer is taken as usual.
  await page.getByTestId('mic-hint-unmute').click();
  await expect(page.getByTestId('mic-hint')).toHaveCount(0);
  await says(page, 'The search box made it easy, but the time ran out before I got there.');
  const ans = await waitEvent(page, (e) => e.kind === 'answer' && e.data.questionId === 'why', 15_000, 'answer');
  expect(ans.data.text).toBe('The search box made it easy, but the time ran out before I got there.');

  // ── (d) The moderator pauses when asked (pause_session); tools are refused while paused; Resume re-reads the task.
  await expect(session).toHaveAttribute('data-step', 'task_decor', { timeout: 20_000 });
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);
  const res = await tool(page, 'pause_session', { reason: 'Give me a minute.' });
  expect(res).toMatchObject({ output: { ok: true }, respond: false });
  await expect(paused).toBeVisible();
  const p2 = (await log(page)).filter((e) => e.kind === 'session.paused').at(-1)!;
  expect(p2.data).toMatchObject({ source: 'voice', stepIndex: 1, reason: 'Give me a minute.' });
  expect(await tool(page, 'participant_requests_skip', {})).toMatchObject({ output: { ok: false, error: 'The session is paused by the participant.' }, respond: false });
  await page.waitForTimeout(2500);
  await page.getByTestId('resume-session').click();
  const r2 = await waitEvent(page, (e) => e.kind === 'session.resumed_from_pause' && e.t > p2.t, 3000, 'resumed 2');
  const back2 = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > r2.t, 15_000, 'welcome back 2');
  expect(String(back2.data.text)).toBe('Welcome back. We were on task two of two: Have a look at the decor section.');
  await expect(session).toHaveAttribute('data-task-phase', 'active');
  await waitIdle(page);
  save('pause', await log(page));

  // The server has the pause on record, and the task's duration without the paused time.
  await page.waitForTimeout(3000);
  const d = (await lastSession(studyId)) as unknown as Detail;
  expect(d.events.filter((e) => e.kind === 'session.paused').map((e) => e.data.source)).toEqual(['button', 'voice']);
  expect(d.events.filter((e) => e.kind === 'session.resumed_from_pause')).toHaveLength(2);
  const tr = d.taskResults.find((r) => r.stepId === 'task_find')!;
  expect(tr.outcome).toBe('timeout');
  expect(tr.durationMs).toBeLessThan(40_000);
  expect(openaiHits.every((u) => u.endsWith('/v1/realtime/calls'))).toBe(true);
  await context.close();
});

test('M20 · finish early keeps the data: "Stop & withdraw" / "Finish early" open one choice that contrasts the two; Finish early ends the session as completed (endedEarly), with its answers and the task so far; the moderator can do it too (finish_early) — only after a spoken confirmation — and says the closing', async () => {
  test.setTimeout(240_000);
  const steps = [
    { id: 'warmup', type: 'question', title: 'Warm-up', question: { id: 'often', prompt: 'How often do you shop online?', kind: 'open', required: true } },
    task({ id: 'task_find', title: 'Find', instruction: 'Find the Aurora desk lamp.' }),
    { id: 'wrapup', type: 'interview', title: 'Wrap-up', goal: 'Impression', questions: ['How would you describe the website to a friend?'], maxFollowUps: 0 },
  ];
  const { token, studyId } = await createStudy('Mock finish early', protocol(steps));
  type Row = { id: string; status: string; effectiveStatus: string; endedEarly?: boolean };
  const rows = async () => (await call<{ sessions: Row[] }>('GET', `/api/studies/${studyId}/sessions`)).sessions;

  // ── (a) The button.
  const a = await newPage();
  await start(a.page, token);
  const session = a.page.getByTestId('session');
  await waitIdle(a.page);
  await says(a.page, "Yes, I'm ready.");
  await waitEvent(a.page, (e) => e.kind === 'transcript.moderator' && /shop online/.test(String(e.data.text)), 20_000, 'warm-up asked');
  await waitIdle(a.page);
  await says(a.page, 'About once a week, mostly for books and clothes.');
  await waitEvent(a.page, (e) => e.kind === 'answer' && e.data.questionId === 'often', 15_000, 'warm-up answer');
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 25_000 });
  await waitIdle(a.page);
  await a.page.waitForTimeout(2000);
  // Both ways in open the same choice; it can be left again.
  await a.page.getByTestId('withdraw').click();
  const choices = a.page.getByTestId('end-choices');
  await expect(choices).toBeVisible();
  await expect(a.page.getByTestId('confirm-finish-early')).toContainText('Finish early — keep what I’ve done so far');
  await expect(a.page.getByTestId('confirm-withdraw')).toContainText('Withdraw — delete my recording and answers');
  await a.page.waitForTimeout(600); // the sheet's entrance
  await a.page.screenshot({ path: path.join(OUT, 'mock-end-choices.png') });
  await a.page.getByTestId('end-keep-going').click();
  await expect(choices).toHaveCount(0);
  await expect(session).toHaveAttribute('data-task-phase', 'active');
  await a.page.getByTestId('finish-early').click();
  await expect(choices).toBeVisible();
  const evsBefore = await log(a.page);
  await a.page.getByTestId('confirm-finish-early').click();
  await expect(a.page.getByTestId('done')).toBeVisible({ timeout: 30_000 });
  await expect(a.page.getByTestId('withdrawn')).toHaveCount(0);
  expect(evsBefore.some((e) => e.kind === 'session.end')).toBe(false);
  let list = await rows();
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ status: 'completed', effectiveStatus: 'completed', endedEarly: true });
  let d = (await call<Detail>('GET', `/api/sessions/${list[0].id}`)) as Detail & { session: { endedEarly?: boolean } };
  expect(d.session.endedEarly).toBe(true);
  const kinds = d.events.map((e) => e.kind);
  expect(kinds).toContain('session.finish_early');
  expect(d.events.find((e) => e.kind === 'session.finish_early')!.data).toMatchObject({ source: 'button', stepIndex: 1, stepId: 'task_find', remainingSteps: 2 });
  expect(d.events.find((e) => e.kind === 'session.end')!.data).toMatchObject({ status: 'completed', endedEarly: true });
  // Nothing was deleted: the answer, the transcript and the task so far are there.
  expect(d.answers.map((x) => `${x.questionId}:${x.text}`)).toEqual(['often:About once a week, mostly for books and clothes.']);
  expect(d.taskResults.map((r) => `${r.stepId}:${r.outcome}`)).toEqual(['task_find:abandoned']);
  expect(d.events.filter((e) => e.kind === 'transcript.participant').length).toBeGreaterThanOrEqual(2);
  // A reload does not offer to continue (it is over), and the link starts fresh.
  expect(await storedSession(a.page, token)).toBeNull();
  // The researcher sees "Finished early".
  const researcher = await a.context.newPage();
  const [name, ...rest] = cookie.split('=');
  await a.context.addCookies([{ name, value: rest.join('='), url: WEB }]);
  await researcher.goto(`${WEB}/studies/${studyId}/results/sessions`);
  await expect(researcher.getByText('Finished early').first()).toBeVisible({ timeout: 20_000 });
  await researcher.screenshot({ path: path.join(OUT, 'mock-finished-early-results.png') });
  await a.context.close();

  // ── (b) The moderator: "I have to leave" → one confirmation → finish_early → the closing is said.
  const b = await newPage();
  await start(b.page, token);
  await waitIdle(b.page);
  await says(b.page, "Yes, I'm ready.");
  await waitEvent(b.page, (e) => e.kind === 'transcript.moderator' && /shop online/.test(String(e.data.text)), 20_000, 'warm-up asked');
  await waitIdle(b.page);
  // Without a confirmation it is refused, and the model is told what to ask.
  const first = await tool(b.page, 'finish_early', { confirmed: true });
  expect(first).toMatchObject({ output: { ok: false, error: 'The participant has not confirmed yet.' }, respond: true });
  expect(String(first.output.hint)).toContain("Would you like to finish now? What you've done so far is kept.");
  expect((await log(b.page)).some((e) => e.kind === 'session.finish_early')).toBe(false);
  await says(b.page, 'Yes, I have to leave now, sorry.');
  // (The mock model records that as the answer to the warm-up question; the real one calls finish_early.)
  await b.page.waitForTimeout(500);
  expect(await tool(b.page, 'finish_early', { confirmed: false })).toMatchObject({ output: { ok: false } });
  await says(b.page, 'Yes, please finish.');
  const ok = await tool(b.page, 'finish_early', { confirmed: true, reason: 'has to leave' });
  expect(ok).toMatchObject({ output: { ok: true }, respond: false });
  const fe = await waitEvent(b.page, (e) => e.kind === 'session.finish_early', 5000, 'finish_early event');
  expect(fe.data).toMatchObject({ source: 'voice' });
  const bye = await waitEvent(b.page, (e) => e.kind === 'transcript.moderator' && e.t > fe.t, 15_000, 'closing');
  expect(String(bye.data.text)).toBe("Okay, we'll stop here. That's everything. Thank you so much for your time.");
  await expect(b.page.getByTestId('done')).toBeVisible({ timeout: 30_000 });
  list = await rows();
  expect(list).toHaveLength(2);
  expect(list.every((r) => r.status === 'completed' && r.endedEarly === true)).toBe(true);
  d = await call<Detail>('GET', `/api/sessions/${list.find((r) => r.id !== d.session.id)!.id}`);
  expect(d.events.find((e) => e.kind === 'session.end')!.data).toMatchObject({ status: 'completed', endedEarly: true, source: 'voice' });
  expect([...a.openaiHits, ...b.openaiHits].every((u) => u.endsWith('/v1/realtime/calls'))).toBe(true);
  await b.context.close();
});

test('M21 · moderation.taskWrapUp: false — after "I\'m done" (button or spoken) nobody asks "How do you feel that went?": the outcome is recorded at once and the post-task question follows; "Back to task" still works', async () => {
  test.setTimeout(180_000);
  const steps = [
    task({ id: 'task_find', title: 'Find', instruction: 'Find the Aurora desk lamp.', askSEQ: true }),
    task({ id: 'task_decor', title: 'Decor', instruction: 'Have a look at the decor section.', postTaskQuestions: [{ id: 'liked', prompt: 'What did you like there?', kind: 'open', required: true }] }),
  ];
  const { token, studyId } = await createStudy('Mock no wrap-up', protocol(steps, { taskWrapUp: false }));
  const { context, page, openaiHits } = await newPage();
  await start(page, token);
  const session = page.getByTestId('session');
  await waitIdle(page);
  await says(page, "Yes, I'm ready.");
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);
  expect(await sentText(page)).toContain('nobody asks how the task went');

  // The button: straight to the outcome and the first post-task question.
  await page.getByTestId('im-done').click();
  const pressed = await waitEvent(page, (e) => e.kind === 'observation' && e.data.kind === 'participant_done_button', 5000, 'done');
  const end1 = await waitEvent(page, (e) => e.kind === 'task.end' && e.stepId === 'task_find', 10_000, 'task.end 1');
  expect(end1.t - pressed.t).toBeLessThan(4000);
  expect(end1.data).toMatchObject({ outcome: 'success', source: 'ai' });
  const next1 = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > pressed.t, 15_000, 'post-task question');
  expect(String(next1.data.text)).toMatch(/^Thanks\. Overall, how difficult or easy/);
  await expect(page.getByTestId('question-card')).toBeVisible();
  // "Back to task" is still there until the first post-task answer.
  await expect(page.getByTestId('back-to-task')).toBeVisible();
  await page.locator('[data-testid=question-card] [data-value="6"]').click();

  // Spoken "I'm done": the same.
  await expect(session).toHaveAttribute('data-step', 'task_decor', { timeout: 15_000 });
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await waitIdle(page);
  await setRules(page, [["i'm done|that's it", 'DONE']]);
  await says(page, "Okay, I think that's it. I'm done.");
  const said = (await log(page)).filter((e) => e.kind === 'transcript.participant').at(-1)!;
  const end2 = await waitEvent(page, (e) => e.kind === 'task.end' && e.stepId === 'task_decor', 10_000, 'task.end 2');
  const next2 = await waitEvent(page, (e) => e.kind === 'transcript.moderator' && e.t > said.t, 15_000, 'post-task question 2');
  expect(String(next2.data.text)).toBe('Thanks. What did you like there?');
  expect(end2.t - said.t).toBeLessThan(5000);
  const evs = await log(page);
  expect(evs.filter((e) => e.kind === 'transcript.moderator').map((e) => String(e.data.text)).join(' ')).not.toMatch(/how do you feel|how did (it|that) go/i);
  expect(evs.filter((e) => e.kind === 'observation' && e.data.kind === 'wrap_up').map((e) => e.data.source)).toEqual(['button', 'verbal']);
  expect(evs.some((e) => e.kind === 'observation' && e.data.kind === 'wrap_up_reask')).toBe(false);
  expect(toolErrors(evs)).toEqual([]);
  save('no-wrap-up', evs);
  await page.waitForTimeout(2500);
  const d = await lastSession(studyId);
  expect(d.taskResults.map((r) => `${r.stepId}:${r.outcome}:${r.source}`).sort()).toEqual(['task_decor:success:ai', 'task_find:success:ai']);
  expect(openaiHits.every((u) => u.endsWith('/v1/realtime/calls'))).toBe(true);
  await context.close();
});

test('M22 · eye-tracking calibration that is too inaccurate is not accepted silently: the participant is told, can try again, or continues without eye tracking — then no gaze is captured and the session says so (eyetracking.disabled, consent.eyeTrackingEffective: false)', async () => {
  test.setTimeout(240_000);
  const proto = protocol([task({ id: 'task_a', title: 'Lamp', instruction: 'Find the Aurora desk lamp.' })]);
  (proto.consent as Json).offerEyeTracking = true;
  const { token, studyId } = await createStudy('Mock calibration', proto);
  const { context, page } = await newPage();
  // A stand-in for the webcam tracker: "poor" always looks at the middle of the screen (≈300 px off on
  // average), "good" looks at the dot.
  await context.addInitScript(() => {
    if (window.top !== window) return;
    const w = window as unknown as { __taEyeMode: string; __taEyeTracker: () => unknown; __taEyeStops: number };
    w.__taEyeMode = 'poor';
    w.__taEyeStops = 0;
    w.__taEyeTracker = () => ({
      running: false,
      frameMs: 0,
      async start() {
        this.running = true;
      },
      stop() {
        this.running = false;
        w.__taEyeStops++;
      },
      positionPreview() {},
      record() {},
      stopMoveTraining() {},
      onGaze() {},
      setSuspended() {},
      get latest() {
        const dot = document.querySelector('[aria-label="Calibration point"]')?.getBoundingClientRect();
        const good = w.__taEyeMode === 'good' && dot;
        return { x: good ? dot.left + dot.width / 2 + 20 : window.innerWidth / 2, y: good ? dot.top + dot.height / 2 : window.innerHeight / 2, at: performance.now() };
      },
    });
  });
  await page.goto(`${WEB}/s/${token}`);
  await page.getByTestId('get-started').click();
  await page.getByTestId('opt-age').click();
  await page.getByTestId('opt-eye').click();
  await page.getByTestId('accept-consent').click();
  await expect(page.getByTestId('mic-meter')).toBeVisible({ timeout: 20_000 });
  const b64 = fs.readFileSync(path.join(FIX, 'mic_check.wav')).toString('base64');
  await page.evaluate((b) => (window as unknown as { __taSpeak: (b: string) => Promise<number> }).__taSpeak(b), b64);
  await expect(page.getByText('We can hear you.')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('device-continue').click();
  await expect(page.getByTestId('calibration')).toBeVisible();
  const calibrate = async () => {
    await page.getByRole('button', { name: 'Start calibration' }).click();
    const dot = page.getByRole('button', { name: 'Calibration point' });
    for (let p = 0; p < 9; p++) {
      await expect(page.getByTestId('calibration-stage')).toContainText(`${p + 1} of 9`);
      for (let c = 0; c < 3; c++) await dot.click({ timeout: 10_000 });
    }
    await expect(page.getByTestId('calibration-result')).toBeVisible({ timeout: 30_000 });
  };

  // 1st try: ≈300 px off → said plainly, with "Try again" and "Continue without eye tracking" (no plain "Continue").
  await calibrate();
  const result = page.getByTestId('calibration-result');
  await expect(result).toHaveAttribute('data-quality', 'poor');
  await expect(result).toContainText('That wasn’t accurate enough to use.');
  await expect(result).toContainText(/off by about 30\dpx/);
  await expect(page.getByTestId('calibration-retry')).toBeVisible();
  await expect(page.getByTestId('calibration-without')).toBeVisible();
  await expect(page.getByTestId('calibration-continue')).toHaveCount(0);
  await page.screenshot({ path: path.join(OUT, 'mock-calibration-poor.png') });

  // 2nd try (still poor): one more "Try again" is offered. 3rd try: only "Continue without eye tracking".
  await page.getByTestId('calibration-retry').click();
  await calibrate();
  await expect(result).toHaveAttribute('data-quality', 'poor');
  await expect(page.getByTestId('calibration-retry')).toBeVisible();
  await page.getByTestId('calibration-retry').click();
  await calibrate();
  await expect(result).toHaveAttribute('data-quality', 'poor');
  await expect(page.getByTestId('calibration-retry')).toHaveCount(0);
  await expect(result).toContainText('the session continues without eye tracking');
  await page.getByTestId('calibration-without').click();

  // The session runs without eye tracking: tracker stopped, no indicator, no gaze, and it is on record.
  const session = page.getByTestId('session');
  await expect(session).toBeVisible({ timeout: 20_000 });
  const off = await waitEvent(page, (e) => e.kind === 'eyetracking.disabled', 10_000, 'eyetracking.disabled');
  expect(off.data).toMatchObject({ reason: 'poor_calibration', attempts: 3 });
  expect(Number(off.data.errorPx)).toBeGreaterThan(250);
  expect(await page.evaluate(() => (window as unknown as { __taEyeStops: number }).__taEyeStops)).toBeGreaterThan(0);
  await expect(page.getByTestId('eye-indicator')).toHaveCount(0);
  await waitIdle(page);
  await says(page, "Yes, I'm ready.");
  await expect(session).toHaveAttribute('data-task-phase', 'active', { timeout: 20_000 });
  await page.waitForTimeout(3500);
  const evs = await log(page);
  expect(evs.some((e) => e.kind === 'gaze' || e.kind === 'eyetracking.calibrated')).toBe(false);
  const d = (await lastSession(studyId)) as unknown as { session: { consent: { eyeTracking: boolean; eyeTrackingEffective?: boolean }; gazeErrorPx: number | null } };
  expect(d.session.consent).toMatchObject({ eyeTracking: true, eyeTrackingEffective: false });
  expect(d.session.gazeErrorPx).toBeNull();
  await context.close();

  // A good calibration is accepted as before ("Continue"), and eye tracking is on.
  const g = await newPage();
  await g.context.addInitScript(() => {
    if (window.top !== window) return;
    const w = window as unknown as { __taEyeTracker: () => unknown };
    w.__taEyeTracker = () => ({
      running: false,
      frameMs: 0,
      async start() {
        this.running = true;
      },
      stop() {
        this.running = false;
      },
      positionPreview() {},
      record() {},
      stopMoveTraining() {},
      onGaze() {},
      setSuspended() {},
      get latest() {
        const dot = document.querySelector('[aria-label="Calibration point"]')?.getBoundingClientRect();
        return { x: dot ? dot.left + dot.width / 2 + 20 : 0, y: dot ? dot.top + dot.height / 2 : 0, at: performance.now() };
      },
    });
  });
  const gp = g.page;
  await gp.goto(`${WEB}/s/${token}`);
  await gp.getByTestId('get-started').click();
  await gp.getByTestId('opt-age').click();
  await gp.getByTestId('opt-eye').click();
  await gp.getByTestId('accept-consent').click();
  await expect(gp.getByTestId('mic-meter')).toBeVisible({ timeout: 20_000 });
  await gp.evaluate((b) => (window as unknown as { __taSpeak: (b: string) => Promise<number> }).__taSpeak(b), b64);
  await expect(gp.getByText('We can hear you.')).toBeVisible({ timeout: 20_000 });
  await gp.getByTestId('device-continue').click();
  await gp.getByRole('button', { name: 'Start calibration' }).click();
  const dot = gp.getByRole('button', { name: 'Calibration point' });
  for (let p = 0; p < 9; p++) {
    await expect(gp.getByTestId('calibration-stage')).toContainText(`${p + 1} of 9`);
    for (let c = 0; c < 3; c++) await dot.click({ timeout: 10_000 });
  }
  await expect(gp.getByTestId('calibration-result')).toHaveAttribute('data-quality', 'ok', { timeout: 30_000 });
  await gp.getByTestId('calibration-continue').click();
  await expect(gp.getByTestId('session')).toBeVisible({ timeout: 20_000 });
  const cal = await waitEvent(gp, (e) => e.kind === 'eyetracking.calibrated', 10_000, 'eyetracking.calibrated');
  expect(Number(cal.data.errorPx)).toBeLessThan(151);
  expect((await log(gp)).some((e) => e.kind === 'eyetracking.disabled')).toBe(false);
  await expect(gp.getByTestId('eye-indicator')).toBeVisible();
  await g.context.close();
});
