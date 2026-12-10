// Continue links: a participant picks an unfinished session up in a browser that never held it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-resumelink-test-'));
process.env.DATA_DIR = dataDir;
process.env.OPENAI_API_KEY = '';
process.env.SESSION_RESUME_WINDOW_MINUTES = '1';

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

test('continue link: exchange, expiry override, turn off, ended session', async () => {
  const owner = client();
  const anon = client();
  const signup = await owner('POST', '/api/auth/signup', { email: 'resume@example.com', password: 'password123', name: 'Owner' });
  assert.equal(signup.status, 201);
  const now = Date.now();
  const old = now - 3 * 3_600_000; // idle for three hours: past the normal resume window
  const protocol = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../../../examples/stacky/protocol.json'), 'utf8'));
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare('INSERT INTO studies (id, owner_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('std_r', signup.json.user.id, 'Resume study', now, now);
  db.prepare("INSERT INTO links (id, study_id, token, name, created_at) VALUES ('lnk_r', 'std_r', 'linktok', 'L', ?)").run(now);
  db.prepare(
    "INSERT INTO sessions (id, study_id, variant_id, link_id, secret, participant_code, status, consent, steps, protocol_snapshot, started_at, created_at) VALUES ('ses_r', 'std_r', 'var_x', 'lnk_r', 'sek', 'P-R', 'in_progress', ?, ?, ?, ?, ?)",
  ).run(JSON.stringify({ agreedAt: old }), JSON.stringify(protocol.steps), JSON.stringify(protocol), old, old);
  const resume = () => fetch(`${base}/api/p/sessions/ses_r/resume`, { headers: { 'X-Session-Secret': 'sek' } }).then((r) => r.status);

  // Idle too long and no link: the normal resume is refused.
  assert.equal(await resume(), 409);

  // Only the owner can create the link.
  assert.equal((await anon('POST', '/api/sessions/ses_r/resume-link', {})).status, 401);
  const made = await owner('POST', '/api/sessions/ses_r/resume-link', {});
  assert.equal(made.status, 200);
  assert.equal(made.json.linkToken, 'linktok');
  assert.ok(made.json.expiresAt > now);
  assert.equal((await owner('POST', '/api/sessions/ses_r/resume-link', {})).json.token, made.json.token); // same link while it lives
  const detail = await owner('GET', '/api/sessions/ses_r');
  assert.equal(detail.json.resumeLink.token, made.json.token);
  assert.equal(detail.json.canResume, true);

  // The participant exchanges it for the session, and the resume is now accepted.
  assert.deepEqual((await anon('GET', `/api/p/resume-links/${made.json.token}`)).json, { sessionId: 'ses_r', secret: 'sek', linkToken: 'linktok' });
  assert.equal(await resume(), 200);
  assert.equal((await anon('GET', '/api/p/resume-links/nope')).status, 404);

  // An expired link is refused, and so is the resume it allowed; asking again makes a new one.
  db.prepare("UPDATE session_resume_links SET expires_at = ? WHERE session_id = 'ses_r'").run(now - 1);
  assert.equal((await anon('GET', `/api/p/resume-links/${made.json.token}`)).status, 404);
  assert.equal(await resume(), 409);
  const again = await owner('POST', '/api/sessions/ses_r/resume-link', {});
  assert.notEqual(again.json.token, made.json.token);

  // Turned off: dead at once.
  assert.equal((await owner('DELETE', '/api/sessions/ses_r/resume-link')).status, 200);
  assert.equal((await anon('GET', `/api/p/resume-links/${again.json.token}`)).status, 404);

  // A finished session gets no link, and a live link stops working once the session ends.
  const live = await owner('POST', '/api/sessions/ses_r/resume-link', {});
  db.prepare("UPDATE sessions SET status = 'completed', ended_at = ? WHERE id = 'ses_r'").run(now);
  assert.equal((await anon('GET', `/api/p/resume-links/${live.json.token}`)).status, 404);
  assert.equal((await owner('POST', '/api/sessions/ses_r/resume-link', {})).status, 409);
  assert.equal((await owner('GET', '/api/sessions/ses_r')).json.canResume, false);
});
