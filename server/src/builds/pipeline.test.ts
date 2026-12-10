// Build pipeline hardening: env vars never reach the docker client, git clones do not use the
// server's identity, build output cannot escape the source tree. No docker / network involved.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { splitDockerEnv } from './plan.ts';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-pipeline-test-'));
process.env.DATA_DIR = dataDir;
process.env.OPENAI_API_KEY = ''; // never call OpenAI from unit tests
process.env.BUILD_MODE = 'local';

let pipeline: typeof import('./pipeline.ts');
let runtime: typeof import('./runtime.ts');

before(async () => {
  const { paths } = await import('../lib/paths.ts');
  assert.equal(paths.root, dataDir, 'tests must never run against the real data directory');
  pipeline = await import('./pipeline.ts');
  runtime = await import('./runtime.ts');
});
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

test('researcher env vars go to an env file (or argv), never into the docker CLI environment', () => {
  const env = { LD_PRELOAD: '/workspace/evil.so', DOCKER_HOST: 'tcp://attacker:2375', API_URL: 'https://api.example.com?a=1&b=2', EMPTY: '', PEM: '-----BEGIN-----\nabc\n-----END-----' };
  const split = splitDockerEnv(env);
  assert.equal(split.file, 'LD_PRELOAD=/workspace/evil.so\nDOCKER_HOST=tcp://attacker:2375\nAPI_URL=https://api.example.com?a=1&b=2\nEMPTY=\n');
  assert.deepEqual(split.inline, ['PEM=-----BEGIN-----\nabc\n-----END-----']);
  // A value can never start a second line (and so a second variable) in the file.
  assert.equal(splitDockerEnv({ A: 'x\rLD_PRELOAD=/y' }).file, '');
  // Names that could not have passed validation are dropped rather than written.
  assert.deepEqual(splitDockerEnv({ 'BAD NAME': '1', 'X=Y': '2' }), { file: '', inline: [] });

  const d = runtime.dockerEnvArgs(env);
  try {
    assert.equal(d.args[0], '--env-file');
    const file = d.args[1];
    assert.equal(fs.readFileSync(file, 'utf8'), split.file);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(d.args.slice(2), ['-e', split.inline[0]]);
    // No `-e NAME` form: that one makes docker read the value from its own environment.
    assert.ok(!d.args.some((a, i) => d.args[i - 1] === '-e' && !a.includes('=')));
    assert.doesNotMatch(d.logArgs.join(' '), /evil|attacker|BEGIN|api\.example/);
    d.cleanup();
    assert.equal(fs.existsSync(file), false);
  } finally {
    d.cleanup();
  }
  assert.deepEqual(runtime.dockerEnvArgs({}).args, []);
});

test('git clone ignores the server user’s credentials and config, and does not follow redirects', () => {
  const { args, env } = pipeline.gitCloneCommand('https://github.com/o/r.git', '/tmp/dest', 'main');
  const cfg = args.filter((_, i) => args[i - 1] === '-c');
  assert.ok(cfg.includes('credential.helper='));
  assert.ok(cfg.includes('http.followRedirects=false'));
  assert.ok(cfg.includes('protocol.file.allow=never'));
  assert.ok(cfg.includes('core.symlinks=false'));
  assert.deepEqual(args.slice(args.indexOf('clone')), ['clone', '--depth', '1', '--single-branch', '--branch', 'main', '--', 'https://github.com/o/r.git', '/tmp/dest']);
  assert.equal(env.GIT_CONFIG_GLOBAL, '/dev/null');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_ASKPASS, '');
  assert.ok(!pipeline.gitCloneCommand('git@github.com:o/r.git', '/tmp/dest').args.includes('http.followRedirects=false'));
  assert.equal(pipeline.redactUrlCredentials('https://user:ghp_secret@github.com/o/r.git'), 'https://***@github.com/o/r.git');
  assert.equal(pipeline.redactUrlCredentials('https://github.com/o/r.git'), 'https://github.com/o/r.git');
});

test('build output reached through a symlink to outside the source tree is refused', () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-out-'));
  const source = path.join(top, 'source');
  const secret = path.join(top, 'host-secrets');
  fs.mkdirSync(path.join(source, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(source, 'dist', 'index.html'), '<html></html>');
  fs.mkdirSync(path.join(secret, 'client'), { recursive: true });
  fs.writeFileSync(path.join(secret, 'client', 'index.html'), 'x');
  fs.writeFileSync(path.join(secret, 'client', '.env'), 'SECRET=1');
  fs.symlinkSync(secret, path.join(source, 'build')); // what a build script can leave behind
  fs.symlinkSync(path.join(source, 'dist'), path.join(source, 'alias'));
  try {
    assert.equal(pipeline.containedOutput(path.join(source, 'dist'), source), fs.realpathSync(path.join(source, 'dist')));
    assert.equal(pipeline.containedOutput(path.join(source, 'alias'), source), fs.realpathSync(path.join(source, 'dist')), 'a link that stays inside is fine');
    assert.throws(() => pipeline.containedOutput(path.join(source, 'build', 'client'), source), /inside the project/);
    assert.throws(() => pipeline.containedOutput(path.join(source, 'build'), source), /inside the project/);
    assert.throws(() => pipeline.containedOutput(path.join(source, 'missing'), source), /not found/);
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test('package caches are per study', () => {
  const a = pipeline.buildCacheDir('study_aaa');
  const b = pipeline.buildCacheDir('study_bbb');
  assert.notEqual(a, b);
  assert.ok(a.startsWith(path.join(dataDir, 'build-cache') + path.sep));
  assert.equal(path.dirname(pipeline.buildCacheDir('../../etc')), path.join(dataDir, 'build-cache'));
});

test('zip extraction refuses path traversal and symlinks', async () => {
  const { default: AdmZip } = await import('adm-zip');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-zip-'));
  try {
    const ok = new AdmZip();
    ok.addFile('app/index.html', Buffer.from('<html></html>'));
    ok.addFile('app/node_modules/x/index.js', Buffer.from('1'));
    ok.writeZip(path.join(dir, 'ok.zip'));
    pipeline.safeExtractZip(path.join(dir, 'ok.zip'), path.join(dir, 'out'));
    assert.ok(fs.existsSync(path.join(dir, 'out', 'app', 'index.html')));
    assert.ok(!fs.existsSync(path.join(dir, 'out', 'app', 'node_modules')));

    const slip = new AdmZip();
    slip.addFile('placeholder.txt', Buffer.from('x'));
    slip.getEntries()[0].entryName = '../../escaped.txt';
    slip.writeZip(path.join(dir, 'slip.zip'));
    assert.throws(() => pipeline.safeExtractZip(path.join(dir, 'slip.zip'), path.join(dir, 'out2')), /Unsafe|zip-slip/);
    assert.ok(!fs.existsSync(path.join(dir, 'escaped.txt')));

    const link = new AdmZip();
    link.addFile('link', Buffer.from('/etc/passwd'));
    link.getEntries()[0].attr = (0o120777 << 16) >>> 0; // S_IFLNK, as `zip --symlinks` stores it
    link.writeZip(path.join(dir, 'link.zip'));
    assert.throws(() => pipeline.safeExtractZip(path.join(dir, 'link.zip'), path.join(dir, 'out3')), /Symlinks/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
