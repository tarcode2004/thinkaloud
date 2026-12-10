// Network isolation for build and server-app containers (BUILD_MODE=docker).
//
// Those containers run untrusted code. On Docker's default bridge they could reach every service
// on the host (the platform API, databases, model servers), the LAN and cloud metadata. Instead
// they are attached to one dedicated network:
//
//   docker network create --internal -o com.docker.network.bridge.gateway_mode_ipv4=isolated …
//
// `--internal` removes the route out (no NAT, no default gateway) and the `isolated` gateway mode
// leaves the host without an address on that bridge, so a container cannot open a connection to
// the host either (verified on Docker 29: with plain `--internal`, host services listening on
// 0.0.0.0 are still reachable through the bridge address). No root / firewall changes are needed.
//
// The only way out is the egress gateway (egressGateway.mjs), one small container attached to both
// this network and a normal bridge: an HTTP(S) proxy, a transparent DNS + SNI/Host fallback for
// tools that ignore proxies, and an ingress tunnel through which the app host reaches server apps
// (the host has no route into the network, and Docker does not publish ports of internal networks).
//
// BUILD_NETWORK_ISOLATION=off is the escape hatch. Otherwise setup failures are fatal for the
// build / app start: nothing silently falls back to the unrestricted bridge.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { INGRESS_PORT, PROXY_PORT, parseCidr } from './egressGateway.mjs';

export class SandboxError extends Error {}

export interface Sandbox {
  network: string;
  /** The gateway's fixed address on the sandbox network: proxy, DNS and transparent :80/:443. */
  gatewayIp: string;
  subnet: string;
  /** Host port (127.0.0.1) of the gateway's ingress tunnel. */
  ingressPort: number;
  token: string;
}

/** On unless explicitly switched off. Only applies to BUILD_MODE=docker. */
export const networkIsolation = (env: NodeJS.ProcessEnv = process.env) => !/^(off|0|false|no)$/i.test((env.BUILD_NETWORK_ISOLATION || '').trim());

export function sandboxNames(env: NodeJS.ProcessEnv = process.env) {
  const network = (env.BUILD_NETWORK_NAME || 'ta-sandbox').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,60}$/.test(network)) throw new SandboxError(`Invalid BUILD_NETWORK_NAME "${network}"`);
  return { network, gateway: `${network}-egress` };
}

const GATEWAY_MODE = 'com.docker.network.bridge.gateway_mode_ipv4';
const NET_LABEL = 'thinkaloud.sandbox';
const GW_LABEL = 'thinkaloud.egress';
const intToV4 = (n: number) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');

/**
 * Address plan inside the sandbox subnet: Docker hands out container addresses from the upper half
 * only (`--ip-range`), so the gateway's fixed address in the lower half can never be taken by a
 * container while the gateway is being replaced.
 */
export function planSubnet(subnet: string): { subnet: string; ipRange: string; gatewayIp: string } {
  const c = parseCidr(subnet);
  if (!c || c.bits < 8 || c.bits > 28) throw new SandboxError(`Invalid sandbox subnet "${subnet}" (expected IPv4 CIDR between /8 and /28)`);
  const mask = (0xffffffff << (32 - c.bits)) >>> 0;
  const base = (c.base & mask) >>> 0;
  const half = 2 ** (32 - c.bits - 1);
  return { subnet: `${intToV4(base)}/${c.bits}`, ipRange: `${intToV4(base + half)}/${c.bits + 1}`, gatewayIp: intToV4(base + 2) };
}

export function networkCreateArgs(name: string, plan: { subnet: string; ipRange: string }): string[] {
  return ['network', 'create', '--driver', 'bridge', '--internal', '-o', `${GATEWAY_MODE}=isolated`, '--subnet', plan.subnet, '--ip-range', plan.ipRange, '--label', `${NET_LABEL}=1`, name];
}

/** `docker create` for the gateway. It starts on the outside network; the sandbox network is connected before it is started. */
export function gatewayCreateArgs(o: { name: string; image: string; outNetwork: string; token: string; subnet: string; rev: string; script: string }): string[] {
  return [
    'create', '--name', o.name, '--label', `${GW_LABEL}=${o.rev}`,
    '--restart', 'unless-stopped',
    '--network', o.outNetwork,
    // The ingress tunnel, for this host only. Nothing else is published.
    '-p', `127.0.0.1::${INGRESS_PORT}`,
    '--user', '65534:65534', '--read-only',
    '--memory', '256m', '--memory-swap', '256m', '--cpus', '1', '--pids-limit', '128',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '-e', 'TA_EGRESS_RUN=1', '-e', `TA_EGRESS_TOKEN=${o.token}`, '-e', `TA_EGRESS_SUBNET=${o.subnet}`, '-e', 'NODE_ENV=production',
    o.image, 'node', '--input-type=module', '-e', o.script,
  ];
}

/** `docker run` flags that put a container on the sandbox network. `--dns` makes every name resolve to the gateway (transparent fallback). */
export function sandboxRunArgs(sb: Pick<Sandbox, 'network' | 'gatewayIp'>): string[] {
  return ['--network', sb.network, '--dns', sb.gatewayIp];
}

/** Proxy settings for everything that honours them (npm, pnpm, yarn, bun, git, curl, corepack, most CLIs). */
export function sandboxEnv(sb: Pick<Sandbox, 'gatewayIp'>): Record<string, string> {
  const proxy = `http://${sb.gatewayIp}:${PROXY_PORT}`;
  const none = 'localhost,127.0.0.1,::1';
  return {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    NO_PROXY: none,
    no_proxy: none,
    npm_config_proxy: proxy,
    npm_config_https_proxy: proxy,
    npm_config_noproxy: none,
    YARN_HTTP_PROXY: proxy,
    YARN_HTTPS_PROXY: proxy,
  };
}

// ── Docker plumbing ─────────────────────────────────────────────────────────
interface Out {
  code: number;
  stdout: string;
  stderr: string;
}
export type DockerExec = (args: string[], timeoutMs?: number) => Promise<Out>;

const dockerCli: DockerExec = (args, timeoutMs = 30_000) =>
  new Promise((resolve) => {
    execFile('docker', args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as (Error & { code?: number | string }) | null;
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, stdout: stdout || '', stderr: stderr || (e && typeof e.code !== 'number' ? e.message : '') });
    });
  });

const errText = (r: Out) => (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ').slice(0, 400);
const notFound = (r: Out) => r.code !== 0 && /no such (network|container|object)|not found/i.test(r.stderr);

let gatewaySource: string | undefined;
export function gatewayScript(): string {
  gatewaySource ??= fs.readFileSync(new URL('./egressGateway.mjs', import.meta.url), 'utf8');
  return gatewaySource;
}

interface NetInfo {
  Internal?: boolean;
  EnableIPv6?: boolean;
  Options?: Record<string, string>;
  Labels?: Record<string, string>;
  IPAM?: { Config?: { Subnet?: string; Gateway?: string; IPRange?: string }[] };
  Containers?: Record<string, { Name?: string }>;
}

/** Why an existing network must not be used as the sandbox (undefined: it is fine). */
export function networkProblem(info: NetInfo): string | undefined {
  if (!info.Internal) return 'it is not an --internal network';
  if (info.Options?.[GATEWAY_MODE] !== 'isolated') return 'the host has an address on its bridge (gateway mode is not "isolated")';
  if (info.EnableIPv6) return 'IPv6 is enabled on it';
  const cfg = info.IPAM?.Config || [];
  if (cfg.length !== 1 || !cfg[0].Subnet || !parseCidr(cfg[0].Subnet)) return 'it has no single IPv4 subnet';
  if (cfg[0].Gateway) return 'it has a gateway address';
  if (cfg[0].IPRange !== planSubnet(cfg[0].Subnet).ipRange) return 'its address range is not the one ThinkAloud sets';
  return undefined;
}

async function ensureNetwork(docker: DockerExec, name: string, env: NodeJS.ProcessEnv): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await docker(['network', 'inspect', name]);
    if (r.code === 0) {
      const info = (JSON.parse(r.stdout) as NetInfo[])[0] || {};
      const problem = networkProblem(info);
      if (!problem) return info.IPAM!.Config![0].Subnet!;
      const ours = info.Labels?.[NET_LABEL];
      // Left over from an interrupted setup (or an older layout) and unused: replace it. Anything else is not ours to remove.
      if (ours && !Object.keys(info.Containers || {}).length) {
        await docker(['network', 'rm', name]);
        continue;
      }
      throw new SandboxError(`Docker network "${name}" exists but cannot be used as the isolated network: ${problem}. Remove it (docker network rm ${name}) or set BUILD_NETWORK_NAME.`);
    }
    if (!notFound(r)) throw new SandboxError(`Could not inspect Docker network "${name}": ${errText(r)}`);
    let subnet = (env.BUILD_NETWORK_SUBNET || '').trim();
    if (!subnet) {
      // Let Docker pick a free subnet, then recreate the network with that subnet spelled out
      // (a fixed gateway address needs a user-configured subnet).
      const probe = await docker(['network', 'create', '--driver', 'bridge', '--internal', '-o', `${GATEWAY_MODE}=isolated`, '--label', `${NET_LABEL}=probe`, name]);
      if (probe.code !== 0) {
        if (/already exists/i.test(probe.stderr)) continue; // another instance is setting it up
        throw new SandboxError(`Could not create the isolated Docker network: ${errText(probe)}${/gateway_mode|invalid option|unknown option/i.test(probe.stderr) ? ' (this needs a Docker Engine that supports the "isolated" bridge gateway mode; tested on 29.2)' : ''}`);
      }
      const got = await docker(['network', 'inspect', '-f', '{{(index .IPAM.Config 0).Subnet}}', name]);
      await docker(['network', 'rm', name]);
      subnet = got.stdout.trim();
      if (got.code !== 0 || !parseCidr(subnet)) throw new SandboxError(`Could not read the subnet Docker assigned to "${name}": ${errText(got) || subnet}`);
    }
    const created = await docker(networkCreateArgs(name, planSubnet(subnet)));
    if (created.code !== 0 && !/already exists/i.test(created.stderr)) throw new SandboxError(`Could not create the isolated Docker network (${subnet}): ${errText(created)}`);
  }
  throw new SandboxError(`Could not set up Docker network "${name}"`);
}

/** One round-trip through the ingress tunnel: proves the gateway runs this token and every listener is up. */
function gatewayHealthy(port: number, token: string, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    let got = '';
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.on('connect', () => s.write(`TA1 ${token} @health 0\n`));
    s.on('data', (d) => {
      got += d;
      if (got.includes('ok')) done(true);
    });
    s.on('error', () => done(false));
    s.on('close', () => done(false));
  });
}

interface ContainerInfo {
  State?: { Running?: boolean };
  Config?: { Labels?: Record<string, string>; Env?: string[] };
  NetworkSettings?: { Ports?: Record<string, { HostPort?: string }[] | null>; Networks?: Record<string, { IPAddress?: string }> };
}

/** The running gateway's ingress port and token, when the container is exactly the one this code would create. */
export function gatewayState(info: ContainerInfo, want: { rev: string; network: string; gatewayIp: string }): { ingressPort: number; token: string } | undefined {
  if (!info.State?.Running || info.Config?.Labels?.[GW_LABEL] !== want.rev) return undefined;
  if (info.NetworkSettings?.Networks?.[want.network]?.IPAddress !== want.gatewayIp) return undefined;
  const token = info.Config?.Env?.find((e) => e.startsWith('TA_EGRESS_TOKEN='))?.slice('TA_EGRESS_TOKEN='.length);
  const ingressPort = Number(info.NetworkSettings?.Ports?.[`${INGRESS_PORT}/tcp`]?.[0]?.HostPort);
  return token && ingressPort ? { ingressPort, token } : undefined;
}

async function setup(docker: DockerExec, env: NodeJS.ProcessEnv): Promise<Sandbox> {
  const { network, gateway } = sandboxNames(env);
  const subnet = await ensureNetwork(docker, network, env);
  const { gatewayIp } = planSubnet(subnet);
  const image = env.BUILD_EGRESS_IMAGE || 'node:22';
  const outNetwork = env.BUILD_EGRESS_NETWORK || 'bridge';
  const script = gatewayScript();
  const rev = crypto.createHash('sha256').update([script, image, outNetwork, subnet].join('\0')).digest('hex').slice(0, 16);

  const existing = await docker(['inspect', '--type', 'container', gateway]);
  if (existing.code === 0) {
    const info = (JSON.parse(existing.stdout) as ContainerInfo[])[0] || {};
    const state = gatewayState(info, { rev, network, gatewayIp });
    if (state && (await gatewayHealthy(state.ingressPort, state.token))) return { network, gatewayIp, subnet, ...state };
    if (info.Config?.Labels?.[GW_LABEL] === undefined) throw new SandboxError(`A container named "${gateway}" exists that ThinkAloud did not create. Remove it or set BUILD_NETWORK_NAME.`);
    // Stopped, unhealthy, or built from an older gateway script / configuration: replace it.
    await docker(['rm', '-f', gateway]);
  } else if (!notFound(existing)) throw new SandboxError(`Could not inspect the egress gateway container: ${errText(existing)}`);

  const token = crypto.randomBytes(24).toString('hex');
  const created = await docker(gatewayCreateArgs({ name: gateway, image, outNetwork, token, subnet, rev, script }), 5 * 60_000); // may pull the image
  if (created.code !== 0) {
    if (/already in use|Conflict/i.test(created.stderr)) return setup(docker, env); // another instance created it meanwhile
    throw new SandboxError(`Could not create the egress gateway container (${image}): ${errText(created)}`);
  }
  const fail = async (what: string, r?: Out) => {
    const logs = await docker(['logs', '--tail', '15', gateway]);
    await docker(['rm', '-f', gateway]);
    return new SandboxError(`${what}${r ? `: ${errText(r)}` : ''}${(logs.stdout + logs.stderr).trim() ? ` — ${(logs.stdout + logs.stderr).trim().slice(-400)}` : ''}`);
  };
  const connected = await docker(['network', 'connect', '--ip', gatewayIp, network, gateway]);
  if (connected.code !== 0) throw await fail('Could not attach the egress gateway to the isolated network', connected);
  const started = await docker(['start', gateway]);
  if (started.code !== 0) throw await fail('Could not start the egress gateway', started);
  for (let i = 0; i < 60; i++) {
    const r = await docker(['inspect', '--type', 'container', gateway]);
    const state = r.code === 0 ? gatewayState((JSON.parse(r.stdout) as ContainerInfo[])[0] || {}, { rev, network, gatewayIp }) : undefined;
    if (state && (await gatewayHealthy(state.ingressPort, state.token))) return { network, gatewayIp, subnet, ...state };
    await new Promise((res) => setTimeout(res, 500));
  }
  throw await fail('The egress gateway did not become ready within 30s');
}

let inflight: Promise<Sandbox> | undefined;

/**
 * Make sure the isolated network and its gateway exist and work (idempotent; also after a server
 * or Docker restart, or when the gateway was removed). Rejects with SandboxError when they cannot
 * be set up: callers must then fail, not run the container on another network.
 */
export function ensureSandbox(docker: DockerExec = dockerCli, env: NodeJS.ProcessEnv = process.env): Promise<Sandbox> {
  if (docker !== dockerCli) return setup(docker, env);
  inflight ??= setup(docker, env)
    .catch((e) => {
      throw e instanceof SandboxError ? e : new SandboxError(`Network isolation setup failed: ${(e as Error).message}`);
    })
    .finally(() => {
      inflight = undefined;
    });
  return inflight;
}

/** Remove the gateway and the network (manual teardown). Refuses, and removes nothing, while other containers are still attached. */
export async function removeSandbox(docker: DockerExec = dockerCli, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { network, gateway } = sandboxNames(env);
  const n = await docker(['network', 'inspect', network]);
  const info = n.code === 0 ? ((JSON.parse(n.stdout) as NetInfo[])[0] ?? {}) : undefined;
  const others = Object.values(info?.Containers || {}).map((c) => c.Name).filter((name) => name !== gateway);
  if (others.length) throw new SandboxError(`Network ${network} is still used by: ${others.join(', ')}`);
  const c = await docker(['inspect', '--type', 'container', '-f', `{{index .Config.Labels "${GW_LABEL}"}}`, gateway]);
  if (c.code === 0 && c.stdout.trim()) await docker(['rm', '-f', gateway]);
  if (info?.Labels?.[NET_LABEL]) {
    const r = await docker(['network', 'rm', network]);
    if (r.code !== 0) throw new SandboxError(`Could not remove network ${network}: ${errText(r)}`);
  }
}

export interface Ingress {
  port: number;
  token: string;
  /** Container name (resolved by the gateway on the sandbox network) and port. */
  host: string;
  targetPort: number;
}

/** A TCP connection to a container on the sandbox network, through the gateway's ingress tunnel. Usable at once (writes are queued). */
export function connectIngress(via: Ingress): net.Socket {
  const s = net.connect(via.port, '127.0.0.1');
  s.write(`TA1 ${via.token} ${via.host} ${via.targetPort}\n`);
  return s;
}
