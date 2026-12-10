// Network isolation of build / server-app containers: the egress gateway's allow/deny policy and
// wire parsing, and the docker arguments that put containers on the isolated network.
// No docker and no real network: the gateway runs on loopback with a fake resolver.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { EgressDenied, dnsAnswer, inCidr, isBlockedAddress, parseHttpHost, parseSni, resolvePublic, splitHostPort, startGateway, INGRESS_PORT, type Lookup } from './egressGateway.mjs';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-network-test-'));
process.env.DATA_DIR = dataDir;
process.env.OPENAI_API_KEY = ''; // never call OpenAI from unit tests
process.env.BUILD_MODE = 'local';

let network: typeof import('./network.ts');
let pipeline: typeof import('./pipeline.ts');
let runtime: typeof import('./runtime.ts');
let plan: typeof import('./plan.ts');

before(async () => {
  const { paths } = await import('../lib/paths.ts');
  assert.equal(paths.root, dataDir, 'tests must never run against the real data directory');
  network = await import('./network.ts');
  pipeline = await import('./pipeline.ts');
  runtime = await import('./runtime.ts');
  plan = await import('./plan.ts');
});
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const names: Record<string, string[]> = {
  'public.test': ['93.184.216.34'],
  'dual.test': ['2606:2800:220:1:248:1893:25c8:1946', '93.184.216.34'],
  'private.test': ['10.1.2.3'],
  'loop.test': ['127.0.0.1'],
  'meta.test': ['169.254.169.254'],
  'v6loop.test': ['::1'],
  'rebind.test': ['93.184.216.34', '192.168.1.10'],
  'mapped.test': ['::ffff:10.0.0.1'],
};
let lookups: string[] = [];
const lookup: Lookup = async (host) => {
  lookups.push(host);
  const a = names[host];
  if (!a) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
  return a.map((address) => ({ address }));
};

test('address policy: loopback, RFC1918, link-local/metadata, CGNAT, reserved and their IPv6 forms are blocked', () => {
  const blocked = [
    '127.0.0.1', '127.255.255.254', '0.0.0.0', '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.17.0.1', '172.31.255.255', '192.168.0.1', '192.168.255.255',
    '169.254.169.254', '169.254.0.1', '100.64.0.1', '100.127.255.255', '192.0.0.1', '198.18.0.1', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', '[::1]', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd12:3456:789a::1', 'fec0::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::ffff:192.168.1.1', '::10.0.0.1', '::ffff:0:0',
    '64:ff9b::7f00:1', '64:ff9b::a00:1', '2002:7f00:1::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:db8::1',
    'not-an-ip', '', '1.2.3', '0x7f.0.0.1',
  ];
  for (const ip of blocked) assert.equal(isBlockedAddress(ip), true, `${ip} must be blocked`);
  const allowed = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '169.253.0.1', '192.167.1.1', '2606:4700:4700::1111', '2a00:1450:4001:81b::200e', '::ffff:8.8.8.8'];
  for (const ip of allowed) assert.equal(isBlockedAddress(ip), false, `${ip} must be allowed`);
});

test('resolvePublic: literal and resolved private targets are refused; public ones resolve once, IPv4 first', async () => {
  const denied = async (host: string, port: number | string, re: RegExp, status = 403) => {
    await assert.rejects(resolvePublic(host, port, lookup), (e: unknown) => {
      assert.ok(e instanceof EgressDenied, `${host}: expected EgressDenied`);
      assert.match(e.message, re);
      assert.equal(e.status, status);
      return true;
    });
  };
  for (const host of ['127.0.0.1', '10.0.0.5', '172.17.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '[::1]', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '[::ffff:a00:1]', '0.0.0.0']) await denied(host, 443, /non-public address/);
  // Hostnames that resolve to private addresses (the host's own services behind a public-looking name).
  for (const host of ['private.test', 'loop.test', 'meta.test', 'v6loop.test', 'mapped.test']) await denied(host, 443, /resolves to .* non-public address/);
  // One private record among public ones is a rebinding attempt: refused as a whole.
  await denied('rebind.test', 443, /resolves to 192\.168\.1\.10/);
  await denied('localhost', 80, /not a public address/);
  await denied('app.localhost', 80, /not a public address/);
  await denied('nowhere.test', 443, /could not resolve nowhere\.test \(ENOTFOUND\)/, 502);
  await denied('public.test', 25, /port 25 is not allowed/);
  await denied('public.test', 0, /invalid port/, 400);
  await denied('public.test', 'abc', /invalid port/, 400);
  await denied('bad host/../x', 80, /invalid host/, 400);
  await denied('', 80, /invalid host/, 400);

  lookups = [];
  assert.deepEqual(await resolvePublic('Public.Test', 443, lookup), { host: 'public.test', port: 443, addresses: ['93.184.216.34'] });
  assert.deepEqual(lookups, ['public.test'], 'the name is resolved exactly once');
  assert.deepEqual((await resolvePublic('dual.test', '8443', lookup)).addresses, ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']);
  lookups = [];
  assert.deepEqual((await resolvePublic('1.1.1.1', 80, lookup)).addresses, ['1.1.1.1']);
  assert.deepEqual(lookups, [], 'IP literals are not looked up');
});

test('wire parsing: CONNECT targets, Host headers, TLS SNI, DNS questions', async () => {
  assert.deepEqual(splitHostPort('registry.npmjs.org:443'), ['registry.npmjs.org', 443]);
  assert.deepEqual(splitHostPort('[::1]:8443'), ['::1', 8443]);
  assert.deepEqual(splitHostPort('example.com', 80), ['example.com', 80]);
  assert.equal(splitHostPort('example.com'), undefined);
  assert.equal(splitHostPort('a b:80'), undefined);
  assert.equal(splitHostPort('http://x/:80'), undefined);

  assert.equal(parseHttpHost(Buffer.from('GET / HTTP/1.1\r\nUser-Agent: x\r\nHoSt: example.com:80\r\n\r\n')), 'example.com:80');
  assert.equal(parseHttpHost(Buffer.from('GET / HTTP/1.1\r\nHost: exam')), undefined, 'incomplete head: need more');
  assert.equal(parseHttpHost(Buffer.from('GET / HTTP/1.1\r\nAccept: */*\r\n\r\n')), null);
  assert.equal(parseHttpHost(Buffer.from('\x16\x03\x01 nonsense\r\n\r\n')), null);

  // A real ClientHello, captured from Node's TLS client.
  const hello = await new Promise<Buffer>((resolve, reject) => {
    const srv = net.createServer((s) => {
      s.once('data', (d) => {
        resolve(d);
        s.destroy();
        srv.close();
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      const c = tls.connect({ host: '127.0.0.1', port: (srv.address() as net.AddressInfo).port, servername: 'registry.npmjs.org' });
      c.on('error', () => {});
    });
    srv.on('error', reject);
  });
  assert.equal(parseSni(hello), 'registry.npmjs.org');
  assert.equal(parseSni(hello.subarray(0, 40)), undefined, 'partial record: need more');
  assert.equal(parseSni(Buffer.from('GET / HTTP/1.1\r\n\r\n')), null);
  assert.equal(parseSni(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 0x02, 0, 0, 0, 0])), null, 'not a ClientHello');
  // Records cut short or filled with garbage never throw (no out-of-bounds read) and never invent a name.
  for (let n = 5; n < hello.length; n += 3) {
    const cut = Buffer.from(hello.subarray(0, n));
    cut.writeUInt16BE(n - 5, 3);
    assert.ok([null, 'registry.npmjs.org'].includes(parseSni(cut) as string | null), `cut at ${n}`);
    const noise = Buffer.from(hello);
    noise.fill(0xff, n);
    assert.doesNotThrow(() => parseSni(noise));
  }

  const question = (name: string, type: number) => {
    const labels = name.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)]));
    return Buffer.concat([Buffer.from([0xab, 0xcd, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0]), ...labels, Buffer.from([0, 0, type, 0, 1])]);
  };
  const a = dnsAnswer(question('registry.npmjs.org', 1), '172.30.0.2')!;
  assert.equal(a.name, 'registry.npmjs.org');
  assert.equal(a.response.readUInt16BE(0), 0xabcd);
  assert.equal(a.response.readUInt16BE(2) & 0x800f, 0x8000, 'a response without an error code');
  assert.equal(a.response.readUInt16BE(6), 1);
  assert.deepEqual([...a.response.subarray(-4)], [172, 30, 0, 2]);
  const aaaa = dnsAnswer(question('registry.npmjs.org', 28), '172.30.0.2')!;
  assert.equal(aaaa.response.readUInt16BE(6), 0, 'no AAAA records: the sandbox network is IPv4 only');
  const nx = dnsAnswer(question('nope.invalid', 1), null)!;
  assert.equal(nx.response.readUInt16BE(2) & 0x000f, 3);
  assert.equal(dnsAnswer(Buffer.from([1, 2, 3]), '172.30.0.2'), undefined);
  assert.equal(dnsAnswer(a.response, '172.30.0.2'), undefined, 'responses are not answered');
});

/** One raw exchange: send `data`, collect everything until the peer closes. */
const exchange = (port: number, data: string | Buffer, host = '127.0.0.1') =>
  new Promise<string>((resolve) => {
    const s = net.connect(port, host);
    let got = '';
    s.on('connect', () => s.write(data));
    s.on('data', (d) => (got += d));
    s.on('close', () => resolve(got));
    s.on('error', () => resolve(got || 'ERROR'));
    s.setTimeout(4000, () => s.destroy());
  });

test('gateway end to end (loopback): proxy and transparent listeners refuse non-public targets; ingress only reaches the sandbox subnet', async () => {
  // A "host service" the sandbox must not reach, and an "app container" the ingress must reach.
  let hostServiceHits = 0;
  const hostService = http.createServer((_q, s) => {
    hostServiceHits++;
    s.end('secret');
  });
  await new Promise<void>((r) => hostService.listen(0, '127.0.0.1', r));
  const hostPort = (hostService.address() as net.AddressInfo).port;
  const app = http.createServer((_q, s) => s.end('app-ok'));
  await new Promise<void>((r) => app.listen(0, '127.0.0.2', r));
  const appPort = (app.address() as net.AddressInfo).port;

  const denials: string[] = [];
  const token = 'unit-test-token-0123456789';
  const gw = await startGateway({
    internalIp: '127.0.0.1', outsideIp: '127.0.0.1', token, subnet: '127.0.0.0/30',
    ports: { proxy: 0, ingress: 0, http: 0, tls: 0, dns: 0 },
    lookup: async (h) => (h === 'app.sandbox' ? [{ address: '127.0.0.2' }] : h === 'outside.sandbox' ? [{ address: '127.0.0.9' }] : lookup(h)),
    log: (l) => denials.push(l),
  });
  try {
    // CONNECT: literal loopback, private name, metadata, IPv6 loopback, mapped IPv4, decimal host.
    for (const target of [`127.0.0.1:${hostPort}`, `loop.test:${hostPort}`, 'private.test:443', '169.254.169.254:80', `[::1]:${hostPort}`, `[::ffff:127.0.0.1]:${hostPort}`, 'rebind.test:443']) {
      const r = await exchange(gw.ports.proxy, `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
      assert.match(r, /^HTTP\/1\.1 403 Forbidden/, `CONNECT ${target} must be refused`);
      assert.match(r, /ThinkAloud egress proxy: .*non-public address/);
    }
    assert.match(await exchange(gw.ports.proxy, 'CONNECT nowhere.test:443 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 502 /);
    assert.match(await exchange(gw.ports.proxy, 'CONNECT public.test:25 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 403 [^]*port 25/);
    assert.match(await exchange(gw.ports.proxy, 'CONNECT /etc/passwd HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 400 /);
    // Plain-http proxy requests.
    for (const url of [`http://127.0.0.1:${hostPort}/`, `http://loop.test:${hostPort}/`, 'http://169.254.169.254/latest/meta-data/', `http://[::1]:${hostPort}/`]) {
      const r = await exchange(gw.ports.proxy, `GET ${url} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      assert.match(r, /^HTTP\/1\.1 403 /, `GET ${url} must be refused`);
    }
    // Not a proxy request: the proxy does not serve as a web server either.
    assert.match(await exchange(gw.ports.proxy, 'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 400 /);
    // Transparent :80 — the Host header decides, and is checked the same way.
    assert.match(await exchange(gw.ports.http!, `GET / HTTP/1.1\r\nHost: loop.test\r\n\r\n`), /^HTTP\/1\.1 403 [^]*non-public address/);
    assert.match(await exchange(gw.ports.http!, `GET / HTTP/1.1\r\nHost: 172.17.0.1\r\n\r\n`), /^HTTP\/1\.1 403 /);
    assert.equal(await exchange(gw.ports.http!, `GET / HTTP/1.1\r\nHost: 127.0.0.1:${hostPort}\r\n\r\n`), '', 'a Host header cannot pick another port');
    // Transparent :443 — SNI naming a private host, and no SNI at all.
    const tlsTry = (servername: string | undefined) =>
      new Promise<string>((resolve) => {
        const c = tls.connect({ host: '127.0.0.1', port: gw.ports.tls!, servername, rejectUnauthorized: false });
        c.on('secureConnect', () => resolve('connected'));
        c.on('error', (e: NodeJS.ErrnoException) => resolve(e.code || 'error'));
        c.on('close', () => resolve('closed'));
      });
    assert.notEqual(await tlsTry('private.test'), 'connected');
    assert.notEqual(await tlsTry(undefined), 'connected');
    assert.equal(hostServiceHits, 0, 'nothing reached the host service');
    assert.ok(denials.some((d) => /DENY .* -> loop\.test/.test(d)), 'refusals are logged');

    // DNS: existing names resolve to the gateway itself, unknown names are NXDOMAIN.
    const ask = (name: string) =>
      new Promise<Buffer>((resolve, reject) => {
        const u = dgram.createSocket('udp4');
        const labels = name.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)]));
        u.send(Buffer.concat([Buffer.from([0, 7, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]), ...labels, Buffer.from([0, 0, 1, 0, 1])]), gw.ports.dns!, '127.0.0.1');
        u.on('message', (m) => {
          u.close();
          resolve(m);
        });
        setTimeout(() => reject(new Error('dns timeout')), 3000).unref();
      });
    const ans = await ask('public.test');
    assert.deepEqual([...ans.subarray(-4)], [127, 0, 0, 1]);
    assert.equal((await ask('nowhere.test')).readUInt16BE(2) & 0xf, 3);

    // Ingress: right token + a target inside the subnet → tunnelled; everything else → closed, no data.
    const req = 'GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n';
    assert.match(await exchange(gw.ports.ingress!, `TA1 ${token} app.sandbox ${appPort}\n${req}`), /app-ok$/);
    assert.match(await exchange(gw.ports.ingress!, `TA1 ${token} 127.0.0.2 ${appPort}\n${req}`), /app-ok$/);
    assert.equal(await exchange(gw.ports.ingress!, `TA1 ${token} @health 0\n`), 'ok\n');
    assert.equal(await exchange(gw.ports.ingress!, `TA1 wrong-token-0123456789abcd app.sandbox ${appPort}\n${req}`), '', 'wrong token');
    assert.equal(await exchange(gw.ports.ingress!, `TA1 ${token} 127.0.0.1 ${hostPort}\n${req}`), '', 'the gateway itself is not a target');
    assert.equal(await exchange(gw.ports.ingress!, `TA1 ${token} outside.sandbox ${hostPort}\n${req}`), '', 'outside the sandbox subnet');
    assert.equal(await exchange(gw.ports.ingress!, `TA1 ${token} public.test 80\n${req}`), '', 'public addresses are not ingress targets');
    assert.equal(await exchange(gw.ports.ingress!, req), '', 'no preamble');
    assert.equal(hostServiceHits, 0);

    // The app host's side of the tunnel (what serverProxy uses).
    const body = await new Promise<string>((resolve, reject) => {
      const rt = { port: appPort, via: { port: gw.ports.ingress!, token, host: 'app.sandbox', targetPort: appPort } };
      const r = http.request({ ...runtime.runtimeRequestOptions(rt), path: '/', method: 'GET' }, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => resolve(d));
      });
      r.on('error', reject);
      r.end();
    });
    assert.equal(body, 'app-ok');
    assert.deepEqual(runtime.runtimeRequestOptions({ port: 1234 }), { host: '127.0.0.1', port: 1234 }, 'without isolation: the published local port, as before');
  } finally {
    gw.close();
    hostService.close();
    app.close();
  }
});

test('docker arguments: the sandbox network is internal + host-isolated, containers join it with the gateway as DNS', () => {
  assert.deepEqual(network.planSubnet('172.19.0.0/16'), { subnet: '172.19.0.0/16', ipRange: '172.19.128.0/17', gatewayIp: '172.19.0.2' });
  assert.deepEqual(network.planSubnet('192.168.96.7/20'), { subnet: '192.168.96.0/20', ipRange: '192.168.104.0/21', gatewayIp: '192.168.96.2' });
  assert.deepEqual(network.planSubnet('10.9.8.0/24'), { subnet: '10.9.8.0/24', ipRange: '10.9.8.128/25', gatewayIp: '10.9.8.2' });
  for (const bad of ['', 'x', '10.0.0.0/30', '10.0.0.0', 'fd00::/64']) assert.throws(() => network.planSubnet(bad), network.SandboxError);
  // The gateway's fixed address is outside the range Docker allocates from.
  const p = network.planSubnet('172.19.0.0/16');
  assert.equal(inCidr(p.gatewayIp, p.ipRange), false);
  assert.equal(inCidr(p.gatewayIp, p.subnet), true);

  const create = network.networkCreateArgs('ta-sandbox', p);
  assert.deepEqual(create, ['network', 'create', '--driver', 'bridge', '--internal', '-o', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', '--subnet', '172.19.0.0/16', '--ip-range', '172.19.128.0/17', '--label', 'thinkaloud.sandbox=1', 'ta-sandbox']);

  const sb = { network: 'ta-sandbox', gatewayIp: '172.19.0.2' };
  assert.deepEqual(network.sandboxRunArgs(sb), ['--network', 'ta-sandbox', '--dns', '172.19.0.2']);
  const env = network.sandboxEnv(sb);
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'npm_config_proxy', 'npm_config_https_proxy', 'YARN_HTTP_PROXY', 'YARN_HTTPS_PROXY']) assert.equal(env[k], 'http://172.19.0.2:3128', k);
  assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,::1');
  assert.equal(env.no_proxy, env.NO_PROXY);

  const gw = network.gatewayCreateArgs({ name: 'ta-sandbox-egress', image: 'node:22', outNetwork: 'bridge', token: 'tok', subnet: '172.19.0.0/16', rev: 'abc', script: 'SCRIPT' });
  const flag = (args: string[], f: string) => args.flatMap((a, i) => (a === f ? [args[i + 1]] : []));
  assert.deepEqual(flag(gw, '--network'), ['bridge']);
  assert.deepEqual(flag(gw, '-p'), [`127.0.0.1::${INGRESS_PORT}`], 'only the ingress tunnel is published, on loopback');
  assert.deepEqual(flag(gw, '--cap-drop'), ['ALL']);
  assert.deepEqual(flag(gw, '--label'), ['thinkaloud.egress=abc']);
  assert.ok(gw.includes('--read-only') && flag(gw, '--user')[0] === '65534:65534');
  assert.deepEqual(gw.slice(-5), ['node:22', 'node', '--input-type=module', '-e', 'SCRIPT']);
  assert.match(network.gatewayScript(), /TA_EGRESS_RUN/);
  assert.doesNotMatch(network.gatewayScript(), /from '(?!node:)/, 'the gateway script only imports Node built-ins');

  // Build containers.
  const base = { name: 'ta-build-x-1', uid: '1000:1000', top: '/data/apps/x/source', cacheDir: '/data/build-cache/s', rel: 'apps/web' };
  const isolated = pipeline.buildRunArgs({ ...base, sandbox: sb });
  assert.deepEqual(flag(isolated, '--network'), ['ta-sandbox']);
  assert.deepEqual(flag(isolated, '--dns'), ['172.19.0.2']);
  assert.deepEqual(flag(isolated, '--cap-drop'), ['ALL']);
  assert.deepEqual(flag(isolated, '-w'), ['/workspace/apps/web']);
  assert.ok(!isolated.includes('--privileged') && !isolated.includes('--add-host') && !isolated.includes('-p'));
  const open = pipeline.buildRunArgs(base);
  assert.ok(!open.includes('--network') && !open.includes('--dns'), 'isolation off: Docker default network, as before');
  assert.deepEqual(isolated.filter((a) => !['--network', 'ta-sandbox', '--dns', '172.19.0.2'].includes(a)), open);

  // Server-app containers: isolated ones publish nothing (the app host uses the ingress tunnel).
  const srvBase = { name: 'ta-app-x', appId: 'x', uid: '1000:1000', source: '/data/apps/x/source', rel: '' };
  const srv = runtime.serverRunArgs({ ...srvBase, sandbox: sb });
  assert.deepEqual(flag(srv, '--network'), ['ta-sandbox']);
  assert.deepEqual(flag(srv, '--dns'), ['172.19.0.2']);
  assert.ok(!srv.includes('-p'));
  const srvOpen = runtime.serverRunArgs(srvBase);
  assert.deepEqual(flag(srvOpen, '-p'), [`127.0.0.1::${runtime.INTERNAL_PORT}`]);
  assert.ok(!srvOpen.includes('--network'));

  // A container created under the other setting is recreated.
  assert.equal(runtime.onExpectedNetwork({ NetworkMode: 'ta-sandbox', Dns: ['172.19.0.2'] }, sb, 'ta-sandbox'), true);
  assert.equal(runtime.onExpectedNetwork({ NetworkMode: 'bridge', Dns: null }, sb, 'ta-sandbox'), false, 'legacy container on the default bridge');
  assert.equal(runtime.onExpectedNetwork({ NetworkMode: 'ta-sandbox', Dns: ['172.19.0.9'] }, sb, 'ta-sandbox'), false, 'points at an old gateway address');
  assert.equal(runtime.onExpectedNetwork({ NetworkMode: 'bridge' }, undefined, 'ta-sandbox'), true);
  assert.equal(runtime.onExpectedNetwork({ NetworkMode: 'ta-sandbox', Dns: ['172.19.0.2'] }, undefined, 'ta-sandbox'), false);
});

test('isolation setting: on by default, off only when asked; names are validated', () => {
  assert.equal(network.networkIsolation({}), true);
  for (const v of ['on', '1', 'true', '', 'yes', 'garbage']) assert.equal(network.networkIsolation({ BUILD_NETWORK_ISOLATION: v }), true, v);
  for (const v of ['off', 'OFF', '0', 'false', ' off ']) assert.equal(network.networkIsolation({ BUILD_NETWORK_ISOLATION: v }), false, v);
  assert.deepEqual(network.sandboxNames({}), { network: 'ta-sandbox', gateway: 'ta-sandbox-egress' });
  assert.deepEqual(network.sandboxNames({ BUILD_NETWORK_NAME: 'dev-net' }), { network: 'dev-net', gateway: 'dev-net-egress' });
  assert.throws(() => network.sandboxNames({ BUILD_NETWORK_NAME: '--privileged' }), network.SandboxError);
});

test('an existing network is only used when it really is isolated', () => {
  const good = { Internal: true, EnableIPv6: false, Options: { 'com.docker.network.bridge.gateway_mode_ipv4': 'isolated' }, Labels: { 'thinkaloud.sandbox': '1' }, IPAM: { Config: [{ Subnet: '172.19.0.0/16', IPRange: '172.19.128.0/17' }] } };
  assert.equal(network.networkProblem(good), undefined);
  assert.match(network.networkProblem({ ...good, Internal: false })!, /not an --internal network/);
  assert.match(network.networkProblem({ ...good, Options: {} })!, /host has an address/);
  assert.match(network.networkProblem({ ...good, EnableIPv6: true })!, /IPv6/);
  assert.match(network.networkProblem({ ...good, IPAM: { Config: [{ Subnet: '172.19.0.0/16', IPRange: '172.19.128.0/17', Gateway: '172.19.0.1' }] } })!, /gateway address/);
  assert.match(network.networkProblem({ ...good, IPAM: { Config: [{ Subnet: '172.19.0.0/16' }] } })!, /address range/);
  assert.match(network.networkProblem({ ...good, IPAM: { Config: [] } })!, /subnet/);
});

test('ensureSandbox fails closed and never removes what it does not own; a healthy gateway is reused', async () => {
  type Out = { code: number; stdout: string; stderr: string };
  const ok = (stdout = ''): Out => ({ code: 0, stdout, stderr: '' });
  const err = (stderr: string): Out => ({ code: 1, stdout: '', stderr });
  const fake = (handler: (args: string[]) => Out | undefined) => {
    const calls: string[][] = [];
    const docker = async (args: string[]) => {
      calls.push(args);
      return handler(args) ?? err(`unexpected docker ${args.join(' ')}`);
    };
    return { docker, calls };
  };
  const env = { BUILD_NETWORK_NAME: 'ta-unit' };

  // 1. Docker cannot create the network (old engine): a clear error, nothing else attempted.
  const a = fake((args) => (args[0] === 'network' && args[1] === 'inspect' ? err('Error response from daemon: network ta-unit not found') : args[1] === 'create' ? err('Error response from daemon: invalid option: com.docker.network.bridge.gateway_mode_ipv4') : undefined));
  await assert.rejects(network.ensureSandbox(a.docker, env), (e: unknown) => e instanceof network.SandboxError && /Could not create the isolated Docker network/.test(e.message) && /supports the "isolated" bridge gateway mode/.test(e.message));
  assert.ok(!a.calls.some((c) => c[0] === 'create' || c[0] === 'run'), 'no container is created without the network');

  // 2. The docker daemon is unreachable.
  const b = fake(() => err('Cannot connect to the Docker daemon at unix:///var/run/docker.sock'));
  await assert.rejects(network.ensureSandbox(b.docker, env), /Could not inspect Docker network/);

  // 3. A foreign network with that name (not internal, no label): refused, and not removed.
  const foreign = JSON.stringify([{ Internal: false, Options: {}, Labels: {}, IPAM: { Config: [{ Subnet: '172.30.0.0/16', Gateway: '172.30.0.1' }] }, Containers: {} }]);
  const c = fake((args) => (args[1] === 'inspect' ? ok(foreign) : undefined));
  await assert.rejects(network.ensureSandbox(c.docker, env), /exists but cannot be used as the isolated network: it is not an --internal network/);
  assert.ok(!c.calls.some((x) => x.includes('rm')), 'a network ThinkAloud did not create is never removed');

  // 4. Our network, but a foreign container has the gateway's name: refused, not removed.
  const net1 = JSON.stringify([{ Internal: true, EnableIPv6: false, Options: { 'com.docker.network.bridge.gateway_mode_ipv4': 'isolated' }, Labels: { 'thinkaloud.sandbox': '1' }, IPAM: { Config: [{ Subnet: '127.0.0.0/24', IPRange: '127.0.0.128/25' }] } }]);
  const d = fake((args) => (args[0] === 'network' ? ok(net1) : args[0] === 'inspect' ? ok(JSON.stringify([{ State: { Running: true }, Config: { Labels: {}, Env: [] } }])) : undefined));
  await assert.rejects(network.ensureSandbox(d.docker, env), /exists that ThinkAloud did not create/);
  assert.ok(!d.calls.some((x) => x[0] === 'rm'));

  // 5. Network and a healthy, current gateway exist (server restart): reused, nothing created or removed.
  const token = 'restart-token-0123456789abcdef';
  const gw = await startGateway({ internalIp: '127.0.0.1', outsideIp: '127.0.0.1', token, subnet: '127.0.0.0/24', ports: { proxy: 0, ingress: 0, http: null, tls: null, dns: null }, log: () => {} });
  try {
    let rev = '';
    const container = () => JSON.stringify([{ State: { Running: true }, Config: { Labels: { 'thinkaloud.egress': rev }, Env: ['A=1', `TA_EGRESS_TOKEN=${token}`] }, NetworkSettings: { Networks: { 'ta-unit': { IPAddress: '127.0.0.2' } }, Ports: { [`${INGRESS_PORT}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: String(gw.ports.ingress) }] } } }]);
    // Learn the revision this code would stamp on the gateway from the create call of a first run that has no gateway yet.
    const first = fake((args) => (args[0] === 'network' && args[1] === 'inspect' ? ok(net1) : args[0] === 'inspect' ? err('Error: No such container: ta-unit-egress') : args[0] === 'create' ? err('pull access denied') : undefined));
    await assert.rejects(network.ensureSandbox(first.docker, env), /Could not create the egress gateway container \(node:22\): pull access denied/);
    const createCall = first.calls.find((x) => x[0] === 'create')!;
    rev = createCall[createCall.indexOf('--label') + 1].split('=')[1];
    assert.match(rev, /^[0-9a-f]{16}$/);
    assert.ok(createCall.includes('TA_EGRESS_SUBNET=127.0.0.0/24'));

    const e = fake((args) => (args[0] === 'network' ? ok(net1) : args[0] === 'inspect' ? ok(container()) : undefined));
    assert.deepEqual(await network.ensureSandbox(e.docker, env), { network: 'ta-unit', gatewayIp: '127.0.0.2', subnet: '127.0.0.0/24', ingressPort: gw.ports.ingress, token });
    assert.deepEqual(e.calls.map((x) => x[0]), ['network', 'inspect'], 'idempotent: two inspects, nothing else');

    // 6. A gateway from an older script revision is replaced (and when that fails, the error surfaces).
    rev = 'stale';
    const f = fake((args) => (args[0] === 'network' ? ok(net1) : args[0] === 'inspect' ? ok(container()) : args[0] === 'rm' ? ok() : args[0] === 'create' ? err('no space left on device') : undefined));
    await assert.rejects(network.ensureSandbox(f.docker, env), /no space left on device/);
    assert.deepEqual(f.calls.map((x) => x[0]), ['network', 'inspect', 'rm', 'create']);
  } finally {
    gw.close();
  }
});

test('diagnose explains sandbox refusals', () => {
  const log = 'Network: isolated ("ta-sandbox") — public internet only\nnpm error 403 ThinkAloud egress proxy: 10.0.0.5 is a private, loopback, link-local or otherwise non-public address';
  assert.ok(plan.diagnose(log).some((h) => /build sandbox does not allow/.test(h)));
  assert.ok(!plan.diagnose('npm error ENETUNREACH').some((h) => /build sandbox/.test(h)), 'not blamed on the sandbox when isolation was off');
});
