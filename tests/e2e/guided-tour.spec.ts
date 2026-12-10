// Instruction steps that run the app's own guided tour (`endWhenClosed`), against the local realtime mock
// only (see participant-mock.spec.ts): nothing reaches OpenAI.
//
//   npx playwright test tests/e2e/guided-tour.spec.ts
import { test, expect, chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { MOCK_REALTIME } from './mockRealtime.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const API_PORT = process.env.MOCK_API_PORT || '4870';
const APP_PORT = process.env.MOCK_APP_PORT || '4871';
const WEB_PORT = process.env.MOCK_WEB_PORT || '5870';
const DATA_DIR = process.env.MOCK_DATA_DIR || './data-tour';
const API = `http://localhost:${API_PORT}`;
const WEB = `http://localhost:${WEB_PORT}`;
const OUT = path.join(ROOT, 'tests/e2e/participant-screens');
const CHROME = path.join(os.homedir(), '.cache/ms-playwright/chromium-1234/chrome-linux/chrome');
/** A running CrossWeave build (its own server), to check the real tour and the real study script. */
const CROSSWEAVE = process.env.TOUR_APP_URL || '';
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
  zip.addLocalFile(path.join(ROOT, 'tests/mocks/tour-app/index.html'));
  const fd = new FormData();
  fd.append('name', 'Tour app');
  fd.append('file', new Blob([new Uint8Array(zip.toBuffer())], { type: 'application/zip' }), 'tour.zip');
  let { app } = CROSSWEAVE
    ? await call<{ app: { id: string; status: string } }>('POST', `/api/studies/${study.id}/apps`, { name: 'CrossWeave', url: CROSSWEAVE, proxy: true })
    : await call<{ app: { id: string; status: string } }>('POST', `/api/studies/${study.id}/apps`, undefined, fd);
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
  const context = await browser.newContext({ viewport: { width: 1512, height: 827 }, permissions: ['microphone', 'camera'] });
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


const CARD = '[data-testid="post-tour-card"]';
const tourStep = (over: Json = {}) => ({
  id: 'tour', type: 'instruction', title: 'A short guided tour', script: "Next, the page will show you a short guided tour. I'll stay quiet until it's finished.",
  showApp: true, exploreSeconds: 300, endWhenClosed: CARD, startPath: '/?tour=1', ...over,
});
const after = { id: 'tour_new', type: 'question', title: 'After the tour', question: { id: 'tour_new', prompt: 'What in that tour was new to you?', kind: 'open', required: true } };

for (const how of ['Done', 'Skip tour', 'Escape'] as const) {
  test(`the AI stays quiet during the tour and goes on when it closes (${how})`, async () => {
    test.skip(Boolean(CROSSWEAVE), 'mini app only');
    const { token } = await createStudy(`Tour ${how}`, protocol([tourStep(), after]));
    const { context, page } = await newPage();
    await start(page, token);
    await waitIdle(page);
    await says(page, "Yes, I'm ready. Let's start.");
    const session = page.getByTestId('session');
    await expect(session).toHaveAttribute('data-step', 'tour', { timeout: 15_000 });
    const app = page.frameLocator('[data-testid=app-frame]');
    await expect(app.locator(CARD)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('task-text')).toContainText('Guided tour');
    await waitIdle(page);
    const quietFrom = (await log(page)).at(-1)!.t;
    await says(page, 'Oh, so these are the replies.');
    await page.waitForTimeout(6000);
    await expect(session).toHaveAttribute('data-step', 'tour');
    expect(modLines(await log(page), quietFrom)).toEqual([]);
    if (how === 'Escape') {
      await app.locator('h2').click();
      await page.keyboard.press('Escape');
    } else if (how === 'Done') {
      await app.getByRole('button', { name: 'Next' }).click();
      await page.waitForTimeout(2500); // between its steps the tour is still open
      await expect(session).toHaveAttribute('data-step', 'tour');
      await app.getByRole('button', { name: 'Done' }).click();
    } else await app.getByRole('button', { name: how }).click();
    await expect(session).toHaveAttribute('data-step', 'tour_new', { timeout: 8000 });
    const evs = await log(page);
    expect(evs.find((e) => e.data.kind === 'overlay_closed')?.data.openMs).toBeGreaterThan(5000);
    await waitEvent(page, (e) => e.kind === 'transcript.moderator' && /new to you/.test(String(e.data.text)), 15_000, 'next question');
    save(`tour-${how.replace(/\W/g, '').toLowerCase()}`, evs);
    await context.close();
  });
}

test('a tour that never opens does not hold the session up', async () => {
  test.skip(Boolean(CROSSWEAVE), 'mini app only');
  test.setTimeout(150_000);
  const { token } = await createStudy('Tour missing', protocol([tourStep({ startPath: '/' }), after]));
  const { context, page } = await newPage();
  await start(page, token);
  await waitIdle(page);
  await says(page, "Yes, I'm ready. Let's start.");
  const session = page.getByTestId('session');
  await expect(session).toHaveAttribute('data-step', 'tour', { timeout: 15_000 });
  await page.waitForTimeout(20_000);
  await expect(session).toHaveAttribute('data-step', 'tour');
  await expect(session).toHaveAttribute('data-step', 'tour_new', { timeout: 45_000 });
  expect((await log(page)).some((e) => e.data.kind === 'overlay_missing')).toBe(true);
  await context.close();
});
