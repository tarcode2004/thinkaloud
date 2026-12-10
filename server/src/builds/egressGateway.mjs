// Egress gateway for the build / server-app sandbox network (see network.ts).
//
// Build and server-app containers run untrusted code on a Docker network with no route out at all
// (`--internal`, and no host address on the bridge). This process is their only way out. It runs in
// its own container, attached to both that network and a normal bridge, and offers:
//
//   - an HTTP proxy (CONNECT + plain http) on :3128, for everything that honours HTTP(S)_PROXY;
//   - a transparent fallback for tools that ignore proxies: a DNS server on :53 that answers every
//     name with this gateway's address, plus listeners on :443 (routed by TLS SNI, not decrypted)
//     and :80 (routed by the Host header);
//   - an ingress tunnel on the outside interface, so the app host can reach a server app's port.
//
// Every outbound name is resolved HERE, once, and the connection is made to the address that was
// checked (no second lookup: DNS rebinding cannot swap in another address). Loopback, private,
// link-local / metadata, CGNAT, multicast, reserved and documentation ranges are refused, for IPv4,
// IPv6 and IPv4 embedded in IPv6.
//
// Plain JavaScript on Node built-ins only: network.ts passes this file's text to `node -e` in a
// stock node image, so it must not import anything else. Tests import the exported functions.
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';

export const PROXY_PORT = 3128;
export const INGRESS_PORT = 3129;
/** Never tunnelled: outbound mail from a sandbox is abuse, not a build step. */
const BLOCKED_PORTS = new Set([25]);
const CONNECT_TIMEOUT_MS = 10_000;
const HEAD_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 15 * 60_000;
const MAX_HEAD = 20 * 1024;

// ── Address policy ──────────────────────────────────────────────────────────
const v4ToInt = (ip) => ip.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
const V4_BLOCKS = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([base, bits]) => [v4ToInt(base), bits]);

const v4InBlock = (n, base, bits) => (bits === 0 ? true : n >>> (32 - bits) === base >>> (32 - bits));

/** `a.b.c.d/n` → { base, bits } (IPv4 only); undefined when malformed. */
export function parseCidr(cidr) {
  const m = /^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/.exec(String(cidr || ''));
  if (!m || net.isIP(m[1]) !== 4 || Number(m[2]) > 32) return undefined;
  return { base: v4ToInt(m[1]), bits: Number(m[2]) };
}

export function inCidr(ip, cidr) {
  const c = typeof cidr === 'string' ? parseCidr(cidr) : cidr;
  return !!c && net.isIP(ip) === 4 && v4InBlock(v4ToInt(ip), c.base, c.bits);
}

function expandV6(ip) {
  let s = ip.toLowerCase().split('%')[0];
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const n = v4ToInt(v4[1]);
    s = s.slice(0, -v4[1].length) + ((n >>> 16) & 0xffff).toString(16) + ':' + (n & 0xffff).toString(16);
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  const fill = tail !== undefined ? 8 - h.length - t.length : 0;
  const parts = [...h, ...Array(Math.max(0, fill)).fill('0'), ...t].map((x) => parseInt(x || '0', 16));
  return parts.length === 8 && parts.every((x) => x >= 0 && x <= 0xffff) ? parts : undefined;
}

/** True for every address a sandboxed container must not reach: anything that is not public unicast. */
export function isBlockedAddress(raw) {
  const ip = String(raw || '').replace(/^\[|\]$/g, '').split('%')[0];
  const fam = net.isIP(ip);
  if (fam === 4) {
    const n = v4ToInt(ip);
    return V4_BLOCKS.some(([base, bits]) => v4InBlock(n, base, bits));
  }
  if (fam !== 6) return true; // not an address at all
  const p = expandV6(ip);
  if (!p) return true;
  const embedded = `${p[6] >> 8}.${p[6] & 255}.${p[7] >> 8}.${p[7] & 255}`;
  if (p.slice(0, 5).every((x) => x === 0) && (p[5] === 0xffff || p[5] === 0)) return isBlockedAddress(embedded); // ::, ::1, ::ffff:a.b.c.d, ::a.b.c.d
  if (p[0] === 0x64 && p[1] === 0xff9b) return true; // 64:ff9b::/96 NAT64 and 64:ff9b:1::/48: reach IPv4 through a translator
  if (p[0] === 0x2002) return true; // 6to4: embeds an IPv4 address
  if (p[0] === 0x2001 && p[1] === 0) return true; // Teredo: embeds IPv4 addresses
  if ((p[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((p[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((p[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((p[0] & 0xff00) === 0xff00) return true; // multicast
  if (p[0] === 0x2001 && p[1] === 0xdb8) return true; // documentation
  if ((p[0] & 0xe000) !== 0x2000) return true; // everything outside 2000::/3 global unicast
  return false;
}

export class EgressDenied extends Error {
  constructor(message, status = 403) {
    super(message);
    this.status = status;
  }
}

const defaultLookup = (host) => dns.promises.lookup(host, { all: true, verbatim: true });
const HOST_RE = /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*\.?$/i;

/**
 * Resolve an outbound target once and return the public addresses to connect to (IPv4 first).
 * Throws EgressDenied when the name is malformed, does not resolve, or ANY of its addresses is
 * non-public (a name that mixes public and private records is a rebinding attempt, not a typo).
 */
export async function resolvePublic(rawHost, rawPort, lookup = defaultLookup) {
  const host = String(rawHost || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new EgressDenied(`invalid port "${rawPort}"`, 400);
  if (BLOCKED_PORTS.has(port)) throw new EgressDenied(`port ${port} is not allowed from the sandbox`);
  if (!host || host.length > 253) throw new EgressDenied('invalid host', 400);
  let addrs;
  if (net.isIP(host)) addrs = [host];
  else {
    if (!HOST_RE.test(host)) throw new EgressDenied(`invalid host "${host.slice(0, 80)}"`, 400);
    if (host === 'localhost' || host.endsWith('.localhost') || host === 'localhost.') throw new EgressDenied(`${host} is not a public address`);
    try {
      addrs = (await lookup(host)).map((a) => (typeof a === 'string' ? a : a.address));
    } catch (e) {
      throw new EgressDenied(`could not resolve ${host} (${(e && e.code) || 'DNS error'})`, 502);
    }
  }
  if (!addrs.length) throw new EgressDenied(`could not resolve ${host}`, 502);
  const bad = addrs.find(isBlockedAddress);
  if (bad) throw new EgressDenied(`${host === bad ? host + ' is' : `${host} resolves to ${bad},`} a private, loopback, link-local or otherwise non-public address; the sandbox can only reach the public internet`);
  return { host, port, addresses: [...addrs.filter((a) => net.isIP(a) === 4), ...addrs.filter((a) => net.isIP(a) === 6)] };
}

/** "host:port" / "[v6]:port" → [host, port]; undefined when malformed. */
export function splitHostPort(s, defaultPort) {
  const m = /^\[([0-9a-f:.]+)\](?::(\d+))?$/i.exec(s) || /^([^:\s/]+)(?::(\d+))?$/.exec(s);
  if (!m) return undefined;
  const port = m[2] ? Number(m[2]) : defaultPort;
  return port ? [m[1], port] : undefined;
}

// ── Wire parsing ────────────────────────────────────────────────────────────
/**
 * Server name from a TLS ClientHello. Returns the name, `undefined` when more bytes are needed,
 * or `null` when this is not a ClientHello with an SNI extension.
 */
export function parseSni(buf) {
  if (buf.length < 5) return undefined;
  if (buf[0] !== 0x16 || buf[1] !== 0x03) return null;
  const recLen = buf.readUInt16BE(3);
  if (recLen > 16384 + 256) return null;
  if (buf.length < 5 + recLen) return undefined;
  const end = 5 + recLen;
  let p = 5;
  if (buf[p] !== 0x01) return null; // not a ClientHello
  p += 4 + 2 + 32; // handshake header, client version, random
  if (p + 1 > end) return null;
  p += 1 + buf[p]; // session id
  if (p + 2 > end) return null;
  p += 2 + buf.readUInt16BE(p); // cipher suites
  if (p + 1 > end) return null;
  p += 1 + buf[p]; // compression methods
  if (p + 2 > end) return null;
  const extEnd = Math.min(end, p + 2 + buf.readUInt16BE(p));
  p += 2;
  while (p + 4 <= extEnd) {
    const type = buf.readUInt16BE(p);
    const len = buf.readUInt16BE(p + 2);
    p += 4;
    if (p + len > extEnd) return null;
    if (type === 0) {
      // server_name list: u16 list length, then entries of (u8 type, u16 length, name)
      if (len < 5 || buf[p + 2] !== 0) return null;
      const nameLen = buf.readUInt16BE(p + 3);
      if (p + 5 + nameLen > p + len) return null;
      return buf.toString('latin1', p + 5, p + 5 + nameLen);
    }
    p += len;
  }
  return null;
}

/** Host header of a buffered HTTP/1.x request head: the value, `undefined` (need more) or `null` (none). */
export function parseHttpHost(buf) {
  const s = buf.toString('latin1');
  const end = s.indexOf('\r\n\r\n');
  if (end < 0) return undefined;
  const lines = s.slice(0, end).split('\r\n');
  if (!/^[A-Z]+ \S+ HTTP\/1\.[01]$/.test(lines[0])) return null;
  for (const l of lines.slice(1)) {
    const m = /^host:\s*(\S+)\s*$/i.exec(l);
    if (m) return m[1];
  }
  return null;
}

/**
 * Answer a DNS query. `ip` (dotted IPv4) is returned for A questions; other types get an empty
 * NOERROR answer; `ip === null` answers NXDOMAIN. Returns undefined for packets that are not a
 * single-question standard query.
 */
export function dnsAnswer(query, ip) {
  if (query.length < 17 || query[2] & 0x80 || query.readUInt16BE(4) !== 1) return undefined;
  let p = 12;
  const labels = [];
  for (;;) {
    if (p >= query.length) return undefined;
    const len = query[p];
    if (len === 0) {
      p += 1;
      break;
    }
    if (len > 63 || p + 1 + len > query.length) return undefined; // compression pointers are not valid in a question
    labels.push(query.toString('latin1', p + 1, p + 1 + len));
    p += 1 + len;
  }
  if (p + 4 > query.length) return undefined;
  const qtype = query.readUInt16BE(p);
  const qclass = query.readUInt16BE(p + 2);
  const question = query.subarray(12, p + 4);
  const answer = ip && qtype === 1 && qclass === 1;
  const header = Buffer.alloc(12);
  query.copy(header, 0, 0, 2);
  // QR, opcode + RD copied from the query, RA; rcode 3 = NXDOMAIN
  header.writeUInt16BE(0x8080 | (query.readUInt16BE(2) & 0x7900) | (ip === null ? 3 : 0), 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answer ? 1 : 0, 6);
  const parts = [header, question];
  if (answer) {
    const rr = Buffer.alloc(16);
    rr.writeUInt16BE(0xc00c, 0); // pointer to the question name
    rr.writeUInt16BE(1, 2);
    rr.writeUInt16BE(1, 4);
    rr.writeUInt32BE(30, 6);
    rr.writeUInt16BE(4, 10);
    ip.split('.').forEach((o, i) => (rr[12 + i] = Number(o)));
    parts.push(rr);
  }
  return { name: labels.join('.'), qtype, response: Buffer.concat(parts) };
}

// ── Plumbing ────────────────────────────────────────────────────────────────
/** Connect to the first address that answers. The addresses were already checked; nothing is resolved here. */
export function connectAny(addresses, port, timeoutMs = CONNECT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const list = addresses.slice(0, 4);
    let i = 0;
    let lastErr = new Error('no address');
    const next = () => {
      if (i >= list.length) return reject(lastErr);
      const address = list[i++];
      const s = net.connect({ host: address, port, family: net.isIP(address) });
      const fail = (e) => {
        s.destroy();
        lastErr = e;
        next();
      };
      s.setTimeout(timeoutMs, () => fail(Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' })));
      s.once('error', fail);
      s.once('connect', () => {
        s.removeListener('error', fail);
        s.setTimeout(0);
        resolve(s);
      });
    };
    next();
  });
}

function pipeBoth(a, b) {
  for (const s of [a, b]) s.setTimeout(IDLE_TIMEOUT_MS, () => s.destroy());
  a.on('error', () => b.destroy());
  b.on('error', () => a.destroy());
  a.on('close', () => b.destroy());
  b.on('close', () => a.destroy());
  a.pipe(b).pipe(a);
}

/** Buffer a new connection until `parse` returns a value (or null / too much / too slow → give up). */
function readHead(socket, parse, done) {
  let buf = Buffer.alloc(0);
  let finished = false;
  const finish = (value) => {
    if (finished) return;
    finished = true;
    socket.removeListener('data', onData);
    socket.setTimeout(0);
    socket.pause();
    done(value, buf);
  };
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const v = parse(buf);
    if (v !== undefined) finish(v);
    else if (buf.length > MAX_HEAD) finish(null);
  };
  socket.setTimeout(HEAD_TIMEOUT_MS, () => finish(null));
  socket.on('error', () => finish(null));
  socket.on('close', () => finish(null));
  socket.on('data', onData);
}

function rateLimitedLog() {
  let windowStart = 0;
  let count = 0;
  let dropped = 0;
  return (line) => {
    const now = Date.now();
    if (now - windowStart > 10_000) {
      if (dropped) console.log(`[egress] … ${dropped} more line(s) not logged`);
      windowStart = now;
      count = 0;
      dropped = 0;
    }
    if (++count > 30) return void dropped++;
    console.log(`[egress] ${new Date().toISOString()} ${line}`);
  };
}

const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer']);

/**
 * Start every listener.
 *  - `internalIp`: this gateway's address on the sandbox network (proxy, DNS, :80, :443 bind here only);
 *  - `outsideIp` + `token` + `subnet`: the ingress tunnel binds to the outside interface, accepts
 *    `TA1 <token> <host> <port>\n` and only connects to other addresses inside `subnet`.
 * Ports can be overridden (tests use ephemeral ones); `lookup` replaces DNS in tests.
 */
export async function startGateway(opts) {
  const { internalIp, outsideIp, token, subnet } = opts;
  const lookup = opts.lookup || defaultLookup;
  const ports = { proxy: PROXY_PORT, ingress: INGRESS_PORT, http: 80, tls: 443, dns: 53, ...(opts.ports || {}) };
  const log = opts.log || rateLimitedLog();
  const servers = [];
  const listen = (server, port, host) =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        server.on('error', (e) => log(`listener error: ${e.message}`));
        resolve(server.address().port);
      });
    });
  const from = (socket) => socket.remoteAddress || '?';

  /** Resolve + connect for one outbound request; logs and rethrows refusals. */
  const open = async (who, host, port) => {
    let target;
    try {
      target = await resolvePublic(host, port, lookup);
    } catch (e) {
      log(`DENY ${who} -> ${String(host).slice(0, 100)}:${port}: ${e.message}`);
      throw e;
    }
    try {
      return await connectAny(target.addresses, target.port);
    } catch (e) {
      throw new EgressDenied(`could not connect to ${target.host}:${target.port} (${e.code || e.message})`, 502);
    }
  };

  // 1. HTTP proxy: CONNECT tunnels and absolute-form plain-http requests.
  const proxy = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url);
    } catch {
      url = undefined;
    }
    if (!url || url.protocol !== 'http:') {
      res.writeHead(400, { 'content-type': 'text/plain', connection: 'close' });
      return void res.end('ThinkAloud egress proxy: send proxy requests (CONNECT host:port, or GET http://host/path).\n');
    }
    resolvePublic(url.hostname, url.port || 80, lookup).then(
      (target) => {
        const headers = {};
        for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
        headers.host = url.host;
        // Connect to the address that was checked; `lookup` here only hands that address back.
        const address = target.addresses[0];
        const up = http.request({ host: address, family: net.isIP(address), port: target.port, method: req.method, path: url.pathname + url.search, headers, setHost: false, agent: false, timeout: IDLE_TIMEOUT_MS }, (r) => {
          const out = {};
          for (const [k, v] of Object.entries(r.headers)) if (!HOP.has(k) && v !== undefined) out[k] = v;
          res.writeHead(r.statusCode || 502, out);
          r.pipe(res);
        });
        up.on('timeout', () => up.destroy());
        up.on('error', (e) => {
          if (res.headersSent) return void res.destroy();
          res.writeHead(502, { 'content-type': 'text/plain' });
          res.end(`ThinkAloud egress proxy: could not reach ${url.host} (${e.code || e.message})\n`);
        });
        res.on('close', () => up.destroy());
        req.pipe(up);
      },
      (e) => {
        log(`DENY ${from(req.socket)} -> http://${url.host}: ${e.message}`);
        res.writeHead(e.status || 403, { 'content-type': 'text/plain', connection: 'close' });
        res.end(`ThinkAloud egress proxy: ${e.message}\n`);
      },
    );
  });
  proxy.on('connect', (req, socket, head) => {
    socket.on('error', () => {});
    const hp = splitHostPort(req.url || '', 443);
    const refuse = (status, msg) => socket.end(`HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : status === 400 ? 'Bad Request' : 'Bad Gateway'}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nThinkAloud egress proxy: ${msg}\n`);
    if (!hp) return void refuse(400, 'malformed CONNECT target');
    open(from(socket), hp[0], hp[1]).then(
      (up) => {
        if (socket.destroyed) return void up.destroy();
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) up.write(head);
        pipeBoth(socket, up);
      },
      (e) => refuse(e.status || 502, e.message),
    );
  });
  proxy.on('clientError', (_e, socket) => socket.destroy());
  proxy.headersTimeout = HEAD_TIMEOUT_MS;
  servers.push(proxy);
  const proxyPort = await listen(proxy, ports.proxy, internalIp);

  // 2. Transparent fallback: route by SNI (:443) or Host header (:80) to the same port on the real host.
  const transparent = (parse, kind) =>
    net.createServer((socket) => {
      const destPort = kind === 'tls' ? 443 : 80;
      readHead(socket, parse, (name, buf) => {
        if (!name) {
          if (!socket.destroyed) log(`DENY ${from(socket)} -> :${destPort}: no ${kind === 'tls' ? 'TLS server name (SNI)' : 'Host header'}; use the proxy for this connection`);
          return void socket.destroy();
        }
        const hp = kind === 'tls' ? [name, destPort] : splitHostPort(name, destPort);
        // Only the standard port: a Host header naming another port must not turn :80 into a port scanner.
        if (!hp || hp[1] !== destPort) return void socket.destroy();
        open(from(socket), hp[0], destPort).then(
          (up) => {
            if (socket.destroyed) return void up.destroy();
            up.write(buf);
            pipeBoth(socket, up);
            socket.resume();
          },
          (e) => {
            if (kind === 'http') socket.end(`HTTP/1.1 ${e.status || 502} Egress Refused\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nThinkAloud egress gateway: ${e.message}\n`);
            else socket.destroy();
          },
        );
      });
    });
  let tlsPort;
  let httpPort;
  if (ports.tls !== null) {
    const s = transparent(parseSni, 'tls');
    servers.push(s);
    tlsPort = await listen(s, ports.tls, internalIp);
  }
  if (ports.http !== null) {
    const s = transparent(parseHttpHost, 'http');
    servers.push(s);
    httpPort = await listen(s, ports.http, internalIp);
  }

  // 3. DNS: every name that exists resolves to this gateway (which then routes by SNI / Host).
  let dnsPort;
  if (ports.dns !== null) {
    const udp = dgram.createSocket('udp4');
    udp.on('error', (e) => log(`dns error: ${e.message}`));
    udp.on('message', (msg, rinfo) => {
      const q = dnsAnswer(msg, internalIp);
      if (!q) return;
      const send = (buf) => udp.send(buf, rinfo.port, rinfo.address, () => {});
      // Only A questions need the real lookup (to say NXDOMAIN for names that do not exist).
      if (q.qtype !== 1 || net.isIP(q.name)) return void send(q.response);
      Promise.resolve()
        .then(() => lookup(q.name))
        .then(
          () => send(q.response),
          () => send(dnsAnswer(msg, null).response),
        );
    });
    await new Promise((resolve, reject) => {
      udp.once('error', reject);
      udp.bind(ports.dns, internalIp, resolve);
    });
    dnsPort = udp.address().port;
    servers.push(udp);
  }

  // 4. Ingress: the app host reaches a server app's port through here (the sandbox network has no host route).
  let ingressPort;
  if (outsideIp && token) {
    const want = Buffer.from(String(token));
    const ingress = net.createServer((socket) => {
      const parse = (buf) => {
        const nl = buf.indexOf(0x0a);
        return nl < 0 ? (buf.length > 512 ? null : undefined) : buf.toString('latin1', 0, nl);
      };
      readHead(socket, parse, (line, buf) => {
        const m = line && /^TA1 (\S+) (\S+) (\d+)$/.exec(line.trim());
        const got = Buffer.from(m ? m[1] : '');
        if (!m || got.length !== want.length || !crypto.timingSafeEqual(got, want)) return void socket.destroy();
        if (m[2] === '@health') return void socket.end('ok\n');
        const rest = buf.subarray(buf.indexOf(0x0a) + 1);
        const port = Number(m[3]);
        Promise.resolve()
          .then(() => (net.isIP(m[2]) ? [m[2]] : lookup(m[2]).then((l) => l.map((a) => (typeof a === 'string' ? a : a.address)))))
          .then((addrs) => {
            // Only other containers on the sandbox network: never this gateway, never anything outside.
            const ok = addrs.filter((a) => inCidr(a, subnet) && a !== internalIp);
            if (!ok.length || port < 1 || port > 65535) throw new Error('target is not on the sandbox network');
            return connectAny(ok, port, 5000);
          })
          .then(
            (up) => {
              if (socket.destroyed) return void up.destroy();
              if (rest.length) up.write(rest);
              pipeBoth(socket, up);
              socket.resume();
            },
            () => socket.destroy(),
          );
      });
    });
    servers.push(ingress);
    ingressPort = await listen(ingress, ports.ingress, outsideIp);
  }

  return {
    ports: { proxy: proxyPort, tls: tlsPort, http: httpPort, dns: dnsPort, ingress: ingressPort },
    close: () => {
      for (const s of servers) {
        try {
          if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
          s.close();
        } catch {
          /* already closed */
        }
      }
    },
  };
}

// ── Container entry point ───────────────────────────────────────────────────
if (process.env.TA_EGRESS_RUN === '1') {
  const subnet = process.env.TA_EGRESS_SUBNET || '';
  const token = process.env.TA_EGRESS_TOKEN || '';
  const v4 = () => Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  const main = async () => {
    if (!parseCidr(subnet) || token.length < 16) throw new Error('TA_EGRESS_SUBNET / TA_EGRESS_TOKEN missing');
    let internalIp;
    let outsideIp;
    // Both interfaces are attached before the container starts; allow a moment anyway.
    for (let i = 0; i < 40 && !(internalIp && outsideIp); i++) {
      const addrs = v4();
      internalIp = addrs.find((a) => inCidr(a, subnet));
      outsideIp = addrs.find((a) => !inCidr(a, subnet));
      if (!(internalIp && outsideIp)) await new Promise((r) => setTimeout(r, 250));
    }
    if (!internalIp || !outsideIp) throw new Error(`expected one interface inside ${subnet} and one outside it, found: ${v4().join(', ') || 'none'}`);
    const gw = await startGateway({ internalIp, outsideIp, token, subnet });
    console.log(`[egress] ready: sandbox side ${internalIp} (proxy :${gw.ports.proxy}, dns :${gw.ports.dns}, http :${gw.ports.http}, tls :${gw.ports.tls}), ingress ${outsideIp}:${gw.ports.ingress}`);
  };
  process.on('SIGTERM', () => process.exit(0));
  process.on('uncaughtException', (e) => console.log(`[egress] uncaught: ${e && e.stack}`));
  process.on('unhandledRejection', (e) => console.log(`[egress] unhandled: ${e}`));
  main().catch((e) => {
    console.log(`[egress] failed to start: ${e.message}`);
    process.exit(1);
  });
}
