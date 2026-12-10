#!/usr/bin/env node
// Restarts a Cloudflare quick tunnel that has stopped working.
//
// A quick tunnel does not survive a network drop: once Cloudflare forgets it, cloudflared retries
// forever against a hostname that no longer exists (seen 2026-12-03: 5.5 hours offline after a router
// was unplugged). Restarting the unit gets a new hostname; thinkaloud-sync then republishes it.
//
// Every CHECK_MS, for each tunnel:
//   healthy  = cloudflared reports a registered connection (/ready) AND its public hostname answers.
//   A tunnel that has been unhealthy for FAIL_MS while the internet itself is reachable is restarted.
//   While the internet is down nothing is restarted (it would not help); the clock starts when it is back.
//   After a restart the tunnel gets GRACE_MS before it is judged again.
//
//   node scripts/deploy/tunnel-watchdog.mjs            # daemon (thinkaloud-tunnel-watchdog.service)
//   WATCHDOG_DRY_RUN=1 node scripts/deploy/tunnel-watchdog.mjs   # log what it would do, restart nothing
//
// Settings (env, or data/deploy/deploy.env via the unit): WATCHDOG_TUNNELS ("unit=metricsHost:port,…"),
// WATCHDOG_CHECK_MS, WATCHDOG_FAIL_MS, WATCHDOG_GRACE_MS, WATCHDOG_INTERNET_URLS, WATCHDOG_DRY_RUN.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const env = process.env;
const TUNNELS = (env.WATCHDOG_TUNNELS ||
  `thinkaloud-tunnel-api.service=${env.API_METRICS || '127.0.0.1:20251'},thinkaloud-tunnel-apps.service=${env.APPS_METRICS || '127.0.0.1:20252'}` +
    (env.SYNC_REALTIME === '0' ? '' : `,thinkaloud-tunnel-realtime.service=${env.RT_METRICS || '127.0.0.1:20253'}`))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => ({ unit: s.slice(0, s.indexOf('=')), metrics: s.slice(s.indexOf('=') + 1), badSince: 0, graceUntil: 0, why: '' }));
const CHECK_MS = Number(env.WATCHDOG_CHECK_MS) || 20_000;
const FAIL_MS = Number(env.WATCHDOG_FAIL_MS) || 90_000;
const GRACE_MS = Number(env.WATCHDOG_GRACE_MS) || 120_000;
const INTERNET = (env.WATCHDOG_INTERNET_URLS || 'https://www.cloudflare.com/cdn-cgi/trace,https://www.gstatic.com/generate_204').split(',');
const DRY = env.WATCHDOG_DRY_RUN === '1';
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);

/** Any HTTP answer counts; a DNS failure, refused connection or timeout does not. */
async function answers(url, ms) {
  try {
    const r = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(ms) });
    await r.body?.cancel().catch(() => {});
    return r.status;
  } catch {
    return 0;
  }
}

async function internetUp() {
  return (await Promise.all(INTERNET.map((u) => answers(u, 6000)))).some((s) => s > 0);
}

/** '' when healthy, otherwise the reason. */
async function problem(t) {
  const ready = await answers(`http://${t.metrics}/ready`, 3000);
  if (ready === 0) return 'cloudflared is not answering on its metrics port';
  if (ready !== 200) return 'no connection registered with Cloudflare';
  let hostname = '';
  try {
    hostname = (await (await fetch(`http://${t.metrics}/quicktunnel`, { signal: AbortSignal.timeout(3000) })).json()).hostname || '';
  } catch {
    /* fall through */
  }
  if (!hostname) return 'no public hostname';
  // 530 / 1033 is Cloudflare's "tunnel not found"; anything else, including the origin's own 404, proves the path works.
  const s = await answers(`https://${hostname}/`, 8000);
  if (s === 0) return `${hostname} does not resolve or answer`;
  if (s === 530) return `${hostname} is not connected (Cloudflare 530)`;
  return '';
}

let internetWasDown = false;
async function tick() {
  const now = Date.now();
  const results = await Promise.all(TUNNELS.map(async (t) => (now < t.graceUntil ? '' : await problem(t))));
  if (results.every((r) => !r)) {
    for (const t of TUNNELS) {
      if (t.badSince) log(`${t.unit}: healthy again`);
      t.badSince = 0;
    }
    internetWasDown = false;
    return;
  }
  if (!(await internetUp())) {
    if (!internetWasDown) log('internet unreachable: waiting, nothing restarted');
    internetWasDown = true;
    for (const t of TUNNELS) t.badSince = 0; // judge afresh once the network is back
    return;
  }
  if (internetWasDown) log('internet is back');
  internetWasDown = false;
  for (const [i, t] of TUNNELS.entries()) {
    const why = results[i];
    if (!why) {
      if (t.badSince) log(`${t.unit}: healthy again`);
      t.badSince = 0;
      continue;
    }
    if (!t.badSince) {
      t.badSince = now;
      t.why = why;
      log(`${t.unit}: unhealthy (${why}); restarting in ${Math.round(FAIL_MS / 1000)} s unless it recovers`);
      continue;
    }
    if (now - t.badSince < FAIL_MS) continue;
    log(`${t.unit}: still unhealthy after ${Math.round((now - t.badSince) / 1000)} s (${why}): ${DRY ? 'would restart (dry run)' : 'restarting'}`);
    if (!DRY) {
      try {
        await run('systemctl', ['--user', 'restart', t.unit]);
      } catch (e) {
        log(`${t.unit}: restart failed: ${String(e.stderr || e.message).trim()}`);
      }
    }
    t.badSince = 0;
    t.graceUntil = Date.now() + GRACE_MS;
  }
}

log(`tunnel-watchdog: ${TUNNELS.map((t) => `${t.unit} (${t.metrics})`).join(', ')}; check ${CHECK_MS / 1000} s, restart after ${FAIL_MS / 1000} s${DRY ? ' [dry run]' : ''}`);
for (;;) {
  await tick().catch((e) => log(`check failed: ${e.message}`));
  await new Promise((r) => setTimeout(r, CHECK_MS));
}
