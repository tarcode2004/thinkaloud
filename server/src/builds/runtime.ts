// Server-app runtime: apps that need a running server (Next.js SSR / route handlers, Remix, Nuxt,
// any `npm start` app) run in a long-lived container (BUILD_MODE=docker) or a child process
// (BUILD_MODE=local) on an internal port; the app host reverse-proxies app-<id>.<host> to it.
// Containers are started lazily (on API boot and on the first request), restarted by Docker
// (`--restart unless-stopped`), and removed when the app is rebuilt or deleted.
// With network isolation (the default, see network.ts) the container sits on the isolated network:
// no port is published, and the app host reaches it through the egress gateway's ingress tunnel.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { config } from '../lib/config.ts';
import { paths } from '../lib/paths.ts';
import { readMeta } from './meta.ts';
import { connectIngress, ensureSandbox, networkIsolation, sandboxEnv, sandboxNames, sandboxRunArgs, type Ingress, type Sandbox } from './network.ts';
import { splitDockerEnv } from './plan.ts';

export const INTERNAL_PORT = 3000;
const RUN_MEMORY = process.env.RUN_MEMORY || '1g';
const RUN_CPUS = process.env.RUN_CPUS || '1';
const START_TIMEOUT_MS = Number(process.env.RUN_START_TIMEOUT_MS || 180_000);

export type RuntimeState = 'stopped' | 'starting' | 'running' | 'failed';
interface Runtime {
  state: RuntimeState;
  port?: number;
  /** Isolated network: connections go through the gateway's ingress tunnel instead of 127.0.0.1:<port>. */
  via?: Ingress;
  error?: string;
  since: number;
  starting?: Promise<void>;
  child?: ChildProcess;
}
const runtimes = new Map<string, Runtime>();

export const containerName = (appId: string) => `ta-app-${appId.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
const logFile = (appId: string) => paths.appLog(appId);
const runtimeLog = (appId: string) => path.join(paths.app(appId), 'runtime.log');

function rlog(appId: string, msg: string) {
  try {
    fs.appendFileSync(logFile(appId), `\n▶ [${new Date().toISOString()}] Runtime: ${msg}\n`);
  } catch {
    /* app deleted */
  }
}

const docker = (args: string[], timeout = 30_000) => spawnSync('docker', args, { encoding: 'utf8', timeout });

/**
 * `docker run` arguments that give a container its env vars without exposing the docker CLI to
 * them (see splitDockerEnv). `logArgs` is the same with values left out, for the build log.
 * Call cleanup() once the docker client has exited (it reads the file at startup).
 */
export function dockerEnvArgs(env: Record<string, string>): { args: string[]; logArgs: string[]; cleanup: () => void } {
  const { file, inline } = splitDockerEnv(env);
  const args: string[] = [];
  const logArgs: string[] = [];
  let dir: string | undefined;
  if (file) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-env-')); // 0700
    const f = path.join(dir, 'env');
    fs.writeFileSync(f, file, { mode: 0o600 });
    args.push('--env-file', f);
    logArgs.push('--env-file', '<env>');
  }
  for (const kv of inline) {
    args.push('-e', kv);
    logArgs.push('-e', `${kv.split('=')[0]}=<multi-line value>`);
  }
  return {
    args,
    logArgs,
    cleanup: () => {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The runtime env for a server app: researcher env + PORT/HOSTNAME. Values never reach the docker CLI's own env. */
function runtimeEnv(appId: string, port: number, sandbox?: Sandbox): Record<string, string> {
  const meta = readMeta(appId);
  return {
    ...(sandbox ? sandboxEnv(sandbox) : {}),
    ...(meta.env || {}),
    PORT: String(port),
    HOSTNAME: '0.0.0.0',
    HOST: '0.0.0.0',
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    NO_COLOR: '1',
  };
}

/** A TCP connection to the app's server: straight to its local port, or through the ingress tunnel. */
export function connectRuntime(rt: { port?: number; via?: Ingress }): net.Socket {
  return rt.via ? connectIngress(rt.via) : net.connect(rt.port!, '127.0.0.1');
}

/**
 * `http.request` options that reach the app's server. With `createConnection` and no `agent`, Node
 * uses no agent at all, so a tunnelled connection (bound to one app) is never pooled or reused.
 */
export function runtimeRequestOptions(rt: { port?: number; via?: Ingress }): http.RequestOptions {
  return rt.via ? { host: '127.0.0.1', port: rt.port, createConnection: () => connectRuntime(rt) } : { host: '127.0.0.1', port: rt.port };
}

function probeHttp(rt: { port?: number; via?: Ingress }, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request({ ...runtimeRequestOptions(rt), path: '/', method: 'HEAD', timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

function containerStatus(appId: string): string | undefined {
  const r = docker(['inspect', '-f', '{{.State.Status}}', containerName(appId)]);
  return r.status === 0 ? r.stdout.trim() : undefined;
}

function containerPort(appId: string): number | undefined {
  const r = docker(['port', containerName(appId), `${INTERNAL_PORT}/tcp`]);
  const m = r.stdout?.match(/:(\d+)\s*$/m);
  return m ? Number(m[1]) : undefined;
}

export function containerLogs(appId: string, tail = 200): string {
  if (config.buildMode !== 'docker') {
    try {
      const all = fs.readFileSync(runtimeLog(appId), 'utf8').split('\n');
      return all.slice(-tail).join('\n');
    } catch {
      return '';
    }
  }
  const r = docker(['logs', '--tail', String(tail), containerName(appId)]);
  return ((r.stdout || '') + (r.stderr || '')).trim();
}

/** `docker run` arguments for a server app's container (everything before the env arguments and the image). */
export function serverRunArgs(o: { name: string; appId: string; uid: string; source: string; rel?: string; sandbox?: Pick<Sandbox, 'network' | 'gatewayIp'> }): string[] {
  return [
    'run', '-d', '--name', o.name, '--label', `thinkaloud.app=${o.appId}`,
    '--restart', 'unless-stopped',
    '--user', o.uid,
    '--memory', RUN_MEMORY, '--memory-swap', RUN_MEMORY, '--cpus', RUN_CPUS, '--pids-limit', '1024',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    // Isolated: no published port (Docker does not publish on internal networks; the app host uses the ingress tunnel).
    ...(o.sandbox ? sandboxRunArgs(o.sandbox) : ['-p', `127.0.0.1::${INTERNAL_PORT}`]),
    '-v', `${o.source}:/workspace`,
    '-w', o.rel ? `/workspace/${o.rel}` : '/workspace',
    '-e', 'HOME=/tmp',
  ];
}

/** True when an existing container is attached the way the current isolation setting wants (else it is recreated). */
export function onExpectedNetwork(host: { NetworkMode?: string; Dns?: string[] | null }, sandbox: Pick<Sandbox, 'network' | 'gatewayIp'> | undefined, sandboxNetwork: string): boolean {
  if (sandbox) return host.NetworkMode === sandbox.network && !!host.Dns?.includes(sandbox.gatewayIp);
  return host.NetworkMode !== sandboxNetwork;
}

async function startDocker(appId: string, rt: Runtime) {
  const meta = readMeta(appId);
  if (!meta.server) throw new Error('This app has no server build. Rebuild it.');
  const name = containerName(appId);
  // Fail closed: when the isolated network cannot be set up, the app does not start on another one.
  const sandbox = networkIsolation() ? await ensureSandbox() : undefined;
  let status = containerStatus(appId);
  if (status) {
    // Created under another isolation setting (or before isolation existed): move it by recreating it.
    const r = docker(['inspect', '-f', '{{json .HostConfig}}', name]);
    let hostConfig: { NetworkMode?: string; Dns?: string[] | null } = {};
    try {
      hostConfig = JSON.parse(r.stdout);
    } catch {
      /* treated as a mismatch below */
    }
    if (!onExpectedNetwork(hostConfig, sandbox, sandboxNames().network)) {
      rlog(appId, `container ${name} is on network "${hostConfig.NetworkMode || '?'}" but network isolation is ${sandbox ? 'on' : 'off'}; recreating it`);
      docker(['rm', '-f', name]);
      status = undefined;
    }
  }
  if (status && status !== 'running') {
    rlog(appId, `container ${name} is ${status}, starting it`);
    const r = docker(['start', name]);
    if (r.status !== 0) {
      rlog(appId, `docker start failed (${r.stderr.trim()}), recreating`);
      docker(['rm', '-f', name]);
      status = undefined;
    }
  }
  if (!status) {
    const uid = typeof process.getuid === 'function' ? `${process.getuid()}:${process.getgid!()}` : '1000:1000';
    const env = dockerEnvArgs(runtimeEnv(appId, INTERNAL_PORT, sandbox));
    const args = [
      ...serverRunArgs({ name, appId, uid, source: paths.appSource(appId), rel: meta.server.rel, sandbox }),
      ...env.args,
      meta.server.image, 'bash', '-c', meta.server.start,
    ];
    rlog(appId, `docker run ${meta.server.image} (${RUN_MEMORY} RAM, ${RUN_CPUS} CPU, restart unless-stopped, network: ${sandbox ? `isolated "${sandbox.network}", public internet only` : 'unrestricted, BUILD_NETWORK_ISOLATION=off'}): ${meta.server.start}`);
    let r;
    try {
      r = spawnSync('docker', args, { encoding: 'utf8', timeout: 120_000 });
    } finally {
      env.cleanup();
    }
    if (r.status !== 0) throw new Error(`docker run failed: ${(r.stderr || r.stdout || '').trim().slice(0, 500)}`);
  }
  if (sandbox) {
    rt.port = INTERNAL_PORT;
    rt.via = { port: sandbox.ingressPort, token: sandbox.token, host: name, targetPort: INTERNAL_PORT };
  } else {
    const port = containerPort(appId);
    if (!port) throw new Error('Could not read the container port');
    rt.port = port;
  }
  await waitHealthy(appId, rt, () => {
    const s = containerStatus(appId);
    return s === 'running' || s === 'restarting' ? undefined : `container ${s || 'is gone'}`;
  });
}

async function startLocal(appId: string, rt: Runtime) {
  const meta = readMeta(appId);
  if (!meta.server) throw new Error('This app has no server build. Rebuild it.');
  const port = await freePort();
  const cwd = path.join(paths.appSource(appId), meta.server.rel || '');
  const out = fs.openSync(runtimeLog(appId), 'a');
  rlog(appId, `starting local process on port ${port}: ${meta.server.start}`);
  const child = spawn('bash', ['-c', meta.server.start], { cwd, env: { ...process.env, ...runtimeEnv(appId, port) }, stdio: ['ignore', out, out], detached: true });
  fs.closeSync(out);
  rt.child = child;
  rt.port = port;
  let exited: string | undefined;
  child.on('exit', (code, sig) => {
    exited = `process exited (${sig || code})`;
    if (runtimes.get(appId) === rt && rt.state === 'running') {
      rt.state = 'stopped';
      rlog(appId, exited);
    }
  });
  await waitHealthy(appId, rt, () => exited);
}

async function waitHealthy(appId: string, rt: Runtime, dead: () => string | undefined) {
  const t0 = Date.now();
  while (Date.now() - t0 < START_TIMEOUT_MS) {
    if (await probeHttp(rt)) {
      rlog(appId, `listening (${rt.via ? `port ${rt.port} on the isolated network` : `internal port ${rt.port}`}) after ${Math.round((Date.now() - t0) / 1000)}s`);
      return;
    }
    const d = dead();
    if (d) throw new Error(`The server stopped: ${d}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`The server did not answer on port ${INTERNAL_PORT} within ${Math.round(START_TIMEOUT_MS / 1000)}s. Make sure the start command listens on $PORT and 0.0.0.0.`);
}

/** Make sure the app's server is running. Returns immediately with the current state (starts in the background). */
export function ensureRuntime(appId: string): Runtime {
  let rt = runtimes.get(appId);
  if (rt && (rt.state === 'running' || rt.state === 'starting')) return rt;
  if (rt && rt.state === 'failed' && Date.now() - rt.since < 15_000) return rt; // don't hammer a crashing app
  rt = { state: 'starting', since: Date.now() };
  runtimes.set(appId, rt);
  const cur = rt;
  cur.starting = (async () => {
    try {
      if (config.buildMode === 'docker') await startDocker(appId, cur);
      else await startLocal(appId, cur);
      if (runtimes.get(appId) === cur) Object.assign(cur, { state: 'running', since: Date.now(), error: undefined });
    } catch (e) {
      const msg = (e as Error).message;
      const tail = containerLogs(appId, 40);
      rlog(appId, `failed: ${msg}${tail ? `\n--- server output ---\n${tail}` : ''}`);
      if (runtimes.get(appId) === cur) Object.assign(cur, { state: 'failed', since: Date.now(), error: msg });
    }
  })();
  return rt;
}

/** Start and wait (used right after a build, so the build only turns ready once the server answers). */
export async function startRuntimeAndWait(appId: string): Promise<Runtime> {
  await stopRuntime(appId);
  const rt = ensureRuntime(appId);
  await rt.starting;
  return rt;
}

/** The proxy could not connect: forget the port so the next request re-checks the container. */
export function markUnreachable(appId: string) {
  const rt = runtimes.get(appId);
  if (rt?.state === 'running') {
    rt.state = 'stopped';
    rt.since = Date.now();
  }
}

export async function stopRuntime(appId: string) {
  const rt = runtimes.get(appId);
  runtimes.delete(appId);
  if (rt?.child?.pid) {
    try {
      process.kill(-rt.child.pid, 'SIGTERM');
    } catch {
      /* gone */
    }
  }
  if (config.buildMode === 'docker' && containerStatus(appId)) {
    docker(['rm', '-f', containerName(appId)]);
    rlog(appId, `container ${containerName(appId)} removed`);
  }
}

export function runtimeInfo(appId: string): { state: RuntimeState; error?: string; container?: string } {
  const rt = runtimes.get(appId);
  const container = config.buildMode === 'docker' ? containerStatus(appId) : undefined;
  return { state: rt?.state ?? 'stopped', error: rt?.error, ...(container ? { container } : {}) };
}
