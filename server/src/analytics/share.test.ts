// View-only share links: anyone with the token reads one session; nothing else, and nothing writable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-share-test-'));
process.env.DATA_DIR = dataDir;
process.env.OPENAI_API_KEY = '';

let db: typeof import('../db.ts').db;
let server: http.Server;
let base = '';

before(async () => {
  const { createApp } = await import('../app.ts');
  ({ db } = await import('../db.ts'));
  server = http.createServer(createApp());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client() {
  let cookie = '';
  return async (method: string, url: string, body?: unknown) => {
    const res = await fetch(base + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json };
  };
}

test('a share link opens exactly one session, read-only, and can be turned off', async () => {
  const owner = client();
  const anon = client();
  const signup = await owner('POST', '/api/auth/signup', { email: 'share@example.com', password: 'password123', name: 'Sharer' });
  assert.equal(signup.status, 201);
  const userId = signup.json.user.id;
  const now = Date.now();
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare('INSERT INTO studies (id, owner_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('std_share', userId, 'Share study', now, now);
  for (const id of ['ses_a', 'ses_b'])
    db.prepare("INSERT INTO sessions (id, study_id, variant_id, secret, participant_code, status, created_at, participant_info) VALUES (?, 'std_share', 'var_x', 'sec', ?, 'completed', ?, ?)").run(id, `P-${id}`, now, JSON.stringify({ name: 'Private Person' }));

  // No token, not signed in: nothing.
  assert.equal((await anon('GET', '/api/sessions/ses_a')).status, 401);
  assert.equal((await anon('POST', '/api/sessions/ses_a/share', {})).status, 401);

  const made = await owner('POST', '/api/sessions/ses_a/share', {});
  assert.equal(made.status, 200);
  const token = made.json.token as string;
  assert.ok(token.length >= 20);
  assert.equal((await owner('POST', '/api/sessions/ses_a/share', {})).json.token, token, 'the link is stable');
  assert.equal((await owner('GET', '/api/sessions/ses_a')).json.shareToken, token);

  assert.deepEqual((await anon('GET', `/api/share/${token}`)).json, { sessionId: 'ses_a' });
  const seen = await anon('GET', `/api/sessions/ses_a?share=${token}`);
  assert.equal(seen.status, 200);
  assert.equal(seen.json.shared, true);
  assert.equal(seen.json.session.participantCode, 'P-ses_a');
  assert.equal(seen.json.session.participantInfo, null, 'personal details are withheld');
  assert.equal(seen.json.shareToken, null);
  assert.equal(seen.json.prevSessionId, null);
  assert.equal(seen.json.nextSessionId, null);
  assert.ok(!JSON.stringify(seen.json).includes('Private Person'));
  for (const sub of ['replay', 'points?kind=mouse']) assert.equal((await anon('GET', `/api/sessions/ses_a/${sub}${sub.includes('?') ? '&' : '?'}share=${token}`)).status, 200, sub);

  // The token opens nothing else and writes nothing.
  assert.equal((await anon('GET', `/api/sessions/ses_b?share=${token}`)).status, 404);
  assert.equal((await anon('GET', `/api/sessions/ses_a?share=wrong`)).status, 404);
  assert.equal((await anon('GET', `/api/studies/std_share/sessions?share=${token}`)).status, 401);
  assert.equal((await anon('POST', `/api/sessions/ses_a/notes?share=${token}`, { t: 0, text: 'x' })).status, 401);
  assert.equal((await anon('DELETE', `/api/sessions/ses_a?share=${token}`)).status, 401);
  assert.equal((await anon('DELETE', `/api/sessions/ses_a/share?share=${token}`)).status, 401);

  // Another researcher cannot create or revoke it.
  const other = client();
  await other('POST', '/api/auth/signup', { email: 'other-share@example.com', password: 'password123', name: 'Other' });
  assert.equal((await other('POST', '/api/sessions/ses_a/share', {})).status, 404);
  assert.equal((await other('DELETE', '/api/sessions/ses_a/share')).status, 404);

  assert.equal((await owner('DELETE', '/api/sessions/ses_a/share')).status, 200);
  assert.equal((await anon('GET', `/api/share/${token}`)).status, 404);
  assert.equal((await anon('GET', `/api/sessions/ses_a?share=${token}`)).status, 404);
});
