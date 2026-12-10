// App host: the external-URL proxy stays on the app's own origin, never forwards the platform
// session, and copes with oversized / compressed HTML. Everything runs on loopback (ephemeral ports).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';

// No static imports of app modules here: lib/paths.ts reads DATA_DIR when it is first loaded, and a
// static import is evaluated before the lines below, which would point the DB at the real ./data.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-apphost-test-'));
process.env.DATA_DIR = dataDir;
process.env.OPENAI_API_KEY = ''; // never call OpenAI from unit tests
process.env.BUILD_MODE = 'local';
process.env.ALLOW_PRIVATE_PROXY = '1'; // the stand-in "external site" is on 127.0.0.1
delete process.env.APP_HOST_URL;
delete process.env.APP_HOST_ROUTING;

const APP_ID = 'app_proxytest1';
const seen: { url: string; headers: http.IncomingHttpHeaders }[] = [];
const upstream = http.createServer((req, res) => {
  seen.push({ url: req.url || '', headers: req.headers });
  if (req.url === '/gz') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip', 'Set-Cookie': 'sid=1; Path=/; Domain=example.com' });
    res.end(zlib.gzipSync('<!doctype html><html><head><title>t</title></head><body>hello</body></html>'));
  } else if (req.url === '/big') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'big=1' });
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    let n = 0;
    const more = () => {
      if (n++ >= 18 || res.destroyed) return void res.end();
      res.write(chunk, more);
    };
    more();
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ url: req.url, host: req.headers.host, cookie: req.headers.cookie ?? null }));
  }
});

let host: http.Server;
let port = 0;
let server: typeof import('./server.ts');
let stripCookies: typeof import('./serverProxy.ts').stripCookies;

before(async () => {
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const { paths } = await import('../lib/paths.ts');
  assert.equal(paths.root, dataDir, 'tests must never run against the real data directory');
  ({ stripCookies } = await import('./serverProxy.ts'));
  const { db } = await import('../db.ts');
  const { writeMeta } = await import('../builds/meta.ts');
  server = await import('./server.ts');
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare("INSERT INTO apps (id, study_id, name, source_kind, source_url, status, created_at, updated_at) VALUES (?, 'study_x', 'Proxied', 'url', ?, 'ready', 1, 1)").run(
    APP_ID,
    `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/start`,
  );
  writeMeta(APP_ID, { proxy: true });
  host = http.createServer(server.createAppHost());
  await new Promise<void>((r) => host.listen(0, '127.0.0.1', () => r()));
  port = (host.address() as AddressInfo).port;
});
after(() => {
  host?.close();
  upstream.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** Raw request (fetch would normalise the path and refuse a Host override). */
function get(rawPath: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: rawPath, headers: { Host: `app-proxytest1.localhost:${port}`, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('upstream URL is always on the app origin', () => {
  const target = new URL('https://shop.example.com/start');
  assert.equal(server.externalUpstream(target, '/a/b', '?q=1')!.href, 'https://shop.example.com/a/b?q=1');
  for (const p of ['//evil.example/x', '/\\evil.example/x', '\\\\evil.example/x', 'http://evil.example/x', '//169.254.169.254/latest/meta-data']) {
    const u = server.externalUpstream(target, p, '');
    assert.equal(u?.origin, 'https://shop.example.com', p);
  }
});

test('a //host path is proxied to the app origin, not to that host', async () => {
  seen.length = 0;
  const r = await get('//evil.example/x?y=1');
  assert.equal(r.status, 200, r.body);
  assert.equal(seen.length, 1, 'the request went to the configured upstream');
  assert.equal(seen[0].url, '//evil.example/x?y=1');
  assert.match(String(JSON.parse(r.body).host), /^127\.0\.0\.1:/);
});

test('the platform session and the routing cookie are never forwarded upstream', async () => {
  seen.length = 0;
  const r = await get('/api/me', { Cookie: 'ta_auth=RESEARCHER_SESSION; sid=abc; ta_app=app_proxytest1; theme=dark' });
  assert.equal(JSON.parse(r.body).cookie, 'sid=abc; theme=dark');
  const only = await get('/api/me', { Cookie: 'ta_auth=RESEARCHER_SESSION' });
  assert.equal(JSON.parse(only.body).cookie, null);
  assert.equal(stripCookies('a=1; ta_auth=x;b=2', ['ta_auth']), 'a=1; b=2');
  assert.equal(stripCookies('ta_auth=x', ['ta_auth']), undefined);
  assert.equal(stripCookies(undefined, ['ta_auth']), undefined);
  assert.equal(stripCookies('ta_authx=1; xta_auth=2', ['ta_auth']), 'ta_authx=1; xta_auth=2', 'exact names only');
});

test('HTML the upstream compressed anyway is decoded before the probe is injected', async () => {
  const r = await get('/gz');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-encoding'], undefined);
  assert.match(r.body, /<head><script src="\/__thinkaloud\/probe\.js" data-ta-hosted data-ta-origin="[^"]*"><\/script><title>t<\/title>/);
  assert.match(r.body, /hello/);
  assert.doesNotMatch(String(r.headers['set-cookie']), /domain=/i);
});

test('an oversized HTML document is refused instead of buffered', async () => {
  const r = await get('/big');
  assert.equal(r.status, 502);
  assert.match(r.body, /too large/);
  assert.equal(r.headers['set-cookie'], undefined, 'upstream headers are not kept on the error');
  assert.ok(r.body.length < 1000);
});

test('a malformed routing cookie is ignored, not a 500', async () => {
  const r = await new Promise<number>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/x', headers: { Host: `localhost:${port}`, Cookie: 'ta_app=%E0%A4%A' } }, (res) => (res.resume(), resolve(res.statusCode || 0)));
    req.on('error', reject);
    req.end();
  });
  assert.equal(r, 404);
});
