import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { assertPublicUrl, fetchPublicText, isPrivateAddress, SsrfError } from './ssrf.ts';

test('private, loopback, link-local and special addresses are refused', () => {
  for (const ip of [
    '127.0.0.1', '127.8.9.10', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1',
    '224.0.0.1', '255.255.255.255', '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.1.2.3', '::ffff:7f00:1',
    '64:ff9b::a9fe:a9fe', 'ff02::1', 'not-an-ip',
  ])
    assert.equal(isPrivateAddress(ip), true, ip);
});

test('public addresses are allowed', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '192.169.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8', '2001:4860:4860::8888'])
    assert.equal(isPrivateAddress(ip), false, ip);
});

test('assertPublicUrl rejects internal targets and honours ALLOW_PRIVATE_PROXY', async () => {
  const prev = process.env.ALLOW_PRIVATE_PROXY;
  delete process.env.ALLOW_PRIVATE_PROXY;
  try {
    for (const u of ['http://localhost:3000/', 'http://127.0.0.1/', 'http://[::1]:8080/', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.1/', 'http://app.localhost/', 'ftp://example.com/'])
      await assert.rejects(assertPublicUrl(u), SsrfError, u);
    await assertPublicUrl('http://8.8.8.8/');
    process.env.ALLOW_PRIVATE_PROXY = '1';
    await assertPublicUrl('http://127.0.0.1:3000/');
  } finally {
    if (prev === undefined) delete process.env.ALLOW_PRIVATE_PROXY;
    else process.env.ALLOW_PRIVATE_PROXY = prev;
  }
});

test('fetchPublicText refuses internal targets on every hop, caps the body and follows safe redirects', async () => {
  const prev = process.env.ALLOW_PRIVATE_PROXY;
  delete process.env.ALLOW_PRIVATE_PROXY;
  const hits: string[] = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url ?? '');
    if (req.url === '/redirect-internal') return void res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }).end();
    if (req.url === '/redirect-self') return void res.writeHead(302, { location: '/page' }).end();
    if (req.url === '/loop') return void res.writeHead(302, { location: '/loop' }).end();
    if (req.url === '/slow') return; // never answers
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(req.url === '/big' ? 'x'.repeat(50_000) : '<title>ok</title>');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const selfOnly = (u: URL) => u.origin === base; // what the app crawl does for the server's own app host
  try {
    // Untrusted: loopback, metadata, internal names and non-http schemes never get a request.
    for (const u of [`${base}/page`, 'http://localhost/', 'http://169.254.169.254/', 'http://[::1]/', 'http://10.0.0.1/', 'http://db.internal/', 'file:///etc/passwd', 'not a url'])
      await assert.rejects(fetchPublicText(u), SsrfError, u);
    assert.deepEqual(hits, [], 'no request reached the internal server');

    // A trusted first hop does not make its redirect target trusted.
    await assert.rejects(fetchPublicText(`${base}/redirect-internal`, { trusted: selfOnly }), SsrfError);
    const ok = await fetchPublicText(`${base}/redirect-self`, { trusted: selfOnly });
    assert.equal(ok.status, 200);
    assert.equal(ok.url, `${base}/page`);
    assert.match(ok.contentType, /html/);
    assert.equal(ok.text, '<title>ok</title>');
    await assert.rejects(fetchPublicText(`${base}/loop`, { trusted: selfOnly, maxRedirects: 2 }), /Too many redirects/);

    const big = await fetchPublicText(`${base}/big`, { trusted: selfOnly, maxBytes: 1000 });
    assert.equal(big.text.length, 1000, 'body is cut at maxBytes');
    await assert.rejects(fetchPublicText(`${base}/slow`, { trusted: selfOnly, timeoutMs: 150 }), /timed out/);
  } finally {
    srv.closeAllConnections();
    srv.close();
    if (prev === undefined) delete process.env.ALLOW_PRIVATE_PROXY;
    else process.env.ALLOW_PRIVATE_PROXY = prev;
  }
});
