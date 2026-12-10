import { defineConfig } from '@playwright/test';

// Shared Playwright config. Each spec starts (or reuses) the servers it needs on its own ports;
// see the header of each spec. Ports in use: 4400/4500/4700/4800/4810/4830/4840/4850/4860/4880 (+1, +2),
// 5400–5860 (Vite), 8790 (OpenRealtime); the harness (tests/harness) owns 4820/4821/5820.
// Real OpenAI usage (realtime voice, TTS, text) is reserved for real participants.
// Tests run with the key blanked — servers they spawn inherit the empty value, which
// takes precedence over .env (both for `--env-file` and for the specs' own .env loaders,
// which only fill in names that are absent). Opt in explicitly with ALLOW_OPENAI_IN_TESTS=1.
if (process.env.ALLOW_OPENAI_IN_TESTS !== '1') process.env.OPENAI_API_KEY = '';
// The production .env also wires the server to the live voice server (REALTIME_BASE_URL →
// OpenRealtime, which spends OpenRouter tokens) and, in SaaS mode, to Stripe. A test server must
// never pick those up from .env: pin them to empty unless the shell set them on purpose. Specs that
// need a realtime or Stripe endpoint pass their own local stub in the spawn env.
for (const k of ['REALTIME_BASE_URL', 'REALTIME_PUBLIC_URL', 'REALTIME_API_KEY', 'REALTIME_ICE_SERVERS', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']) process.env[k] ??= '';

export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: /.*\.spec\.ts$/,
  timeout: 6 * 60_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: 'test-results',
  use: {
    headless: true,
    viewport: { width: 1280, height: 800 },
    trace: 'off',
    screenshot: 'only-on-failure',
  },
});
