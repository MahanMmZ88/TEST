'use strict';

// Deep vault tests: blob structure, tamper matrix, AAD file binding,
// stub<->lockfile agreement, auto-decrypt hook semantics (verify writes
// nothing, missing blobs skip, materialize restores real files),
// secret-only staging (correct/wrong/no key, secret-file precedence),
// re-encryption freshness, and a real end-to-end boot of the bootstrap
// stub (`node server.js` on the committed stub runs the real app).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const vaultCrypto = require(path.join(ROOT, 'scripts/vault-crypto.cjs'));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let temp, plainDir;

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  if (!('APP_BUILD_KEY' in extra)) delete env.APP_BUILD_KEY;
  return env;
}

function runNode(script, args, { cwd = ROOT, env = {} } = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd, encoding: 'utf8', timeout: 30000, env: cleanEnv(env)
  });
}

function copyRuntimeStaging(name) {
  const dir = path.join(temp, name);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'vault'), path.join(dir, 'vault'), { recursive: true });
  for (const f of ['vault-crypto.cjs', 'auto-decrypt.cjs', 'decrypt-for-build.cjs',
    'vault-embedded-key.cjs', 'vault-bootstrap-server.js', 'encrypt-sources.js',
    'memory-guard.js', 'reality-bridge.js', 'ensure-deps.js']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(dir, 'scripts', f));
  }
  fs.cpSync(path.join(ROOT, 'public'), path.join(dir, 'public'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(dir, 'server.js'));
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  fs.copyFileSync(path.join(ROOT, 'package-lock.json'), path.join(dir, 'package-lock.json'));
  return dir;
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function request(port, method, urlPath, json, headers = {}) {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  if (body) headers = { ...headers, 'content-type': 'application/json', 'content-length': body.length };
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(4000, () => req.destroy(new Error(`timeout ${urlPath}`)));
    req.on('error', reject);
    req.end(body);
  });
}

async function boot(cwd, envExtra) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(cwd, 'server.js')], {
    cwd,
    env: cleanEnv({
      PORT: String(port), DB_PATH: path.join(temp, `db-${port}.json`),
      NODE_ENV: 'production', REALITY_ENABLED: '0', MEMORY_GUARD: '0',
      KEEPALIVE_ENABLED: '0', PUBLIC_HEALTH_MINIMAL: '0', ...envExtra
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  child.stdout.on('data', (c) => { logs = (logs + c).slice(-20000); });
  child.stderr.on('data', (c) => { logs = (logs + c).slice(-20000); });
  try {
    for (let i = 0; i < 150; i++) {
      if (child.exitCode !== null) throw new Error(`server exited: ${logs}`);
      try {
        const health = await request(port, 'GET', '/api/health');
        if (health.status === 200) return { child, port, logs: () => logs };
      } catch (_) {}
      await wait(40);
    }
    throw new Error(`server did not start: ${logs}`);
  } catch (err) {
    child.kill('SIGKILL');
    throw err;
  }
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit').catch(() => {});
  child.kill('SIGTERM');
  await Promise.race([exited, wait(4500)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await exited;
  }
}

before(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-deep-'));
  plainDir = path.join(temp, 'plain');
  const decrypted = runNode(path.join(ROOT, 'scripts/decrypt-for-build.cjs'), ['--out', plainDir]);
  assert.equal(decrypted.status, 0, decrypted.stderr);
});

after(() => {
  if (temp) fs.rmSync(temp, { recursive: true, force: true });
});

test('blob structure: header binding, sizes, no readable markers', () => {
  const markers = ['Mahan Panel', 'VLESS', 'REALITY', 'XHTTP', 'service-runtime',
    'cookie-parser', 'WebSocketServer', 'Subscription', 'express'];
  for (const def of vaultCrypto.FILES) {
    const blob = fs.readFileSync(path.join(ROOT, 'vault', `${def.name}.enc`));
    assert.equal(blob.subarray(0, 8).toString('ascii'), 'PMVAULT1');
    assert.equal(blob.readUInt8(8), 1, 'version');
    assert.equal(blob.readUInt8(9), def.id, 'file id');
    const plaintext = fs.readFileSync(path.join(plainDir, def.name));
    assert.equal(Number(blob.readBigUInt64BE(54)), plaintext.length, 'plain length header');
    assert.deepEqual(blob.subarray(62, 94), crypto.createHash('sha256').update(plaintext).digest(), 'sha header');
    for (const marker of markers) {
      assert.equal(blob.includes(Buffer.from(marker)), false, `${def.name}.enc leaks "${marker}"`);
    }
  }
});

test('tamper matrix: flipping any header/ciphertext region fails', () => {
  const original = fs.readFileSync(path.join(ROOT, 'vault', 'server.js.enc'));
  const offsets = [0, 12, 30, 45, 60, 80, original.length - 1];
  offsets.forEach((offset, i) => {
    const vaultDir = path.join(temp, `tamper-${i}`);
    fs.mkdirSync(vaultDir, { recursive: true });
    const blob = Buffer.from(original);
    blob[offset] ^= 1;
    fs.writeFileSync(path.join(vaultDir, 'server.js.enc'), blob);
    fs.copyFileSync(path.join(ROOT, 'vault', 'package.json.enc'), path.join(vaultDir, 'package.json.enc'));
    const result = runNode(path.join(ROOT, 'scripts/decrypt-for-build.cjs'),
      ['--out', path.join(temp, `tamper-out-${i}`), '--vault', vaultDir, '--secret-file', path.join(temp, 'absent')]);
    assert.notEqual(result.status, 0, `offset ${offset} unexpectedly decrypted`);
    assert.equal(fs.existsSync(path.join(temp, `tamper-out-${i}`, 'server.js')), false);
  });
  // Truncated blob.
  const vaultDir = path.join(temp, 'tamper-trunc');
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.writeFileSync(path.join(vaultDir, 'server.js.enc'), original.subarray(0, 200));
  fs.copyFileSync(path.join(ROOT, 'vault', 'package.json.enc'), path.join(vaultDir, 'package.json.enc'));
  const truncated = runNode(path.join(ROOT, 'scripts/decrypt-for-build.cjs'),
    ['--out', path.join(temp, 'tamper-out-trunc'), '--vault', vaultDir, '--secret-file', path.join(temp, 'absent')]);
  assert.notEqual(truncated.status, 0);
});

test('swapping blob filenames fails (AAD file binding)', () => {
  const vaultDir = path.join(temp, 'vault-swapped');
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'vault', 'server.js.enc'), path.join(vaultDir, 'package.json.enc'));
  fs.copyFileSync(path.join(ROOT, 'vault', 'package.json.enc'), path.join(vaultDir, 'server.js.enc'));
  const result = runNode(path.join(ROOT, 'scripts/decrypt-for-build.cjs'),
    ['--out', path.join(temp, 'out-swapped'), '--vault', vaultDir, '--secret-file', path.join(temp, 'absent')]);
  assert.notEqual(result.status, 0, result.stdout);
});

test('stub package.json agrees with lockfile and real package; auto hooks present', () => {
  const stub = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  const real = JSON.parse(fs.readFileSync(path.join(plainDir, 'package.json'), 'utf8'));
  assert.equal(stub.name, lock.name);
  assert.equal(stub.version, lock.packages[''].version);
  assert.deepEqual(stub.dependencies, lock.packages[''].dependencies);
  assert.deepEqual(real.dependencies, stub.dependencies);
  for (const hook of ['preinstall', 'postinstall', 'prepare', 'prestart']) {
    assert.match(stub.scripts[hook], /auto-decrypt\.cjs --if-needed/, hook);
  }
  assert.equal(stub.scripts.start, 'node server.js');
  assert.equal(real.scripts.start, 'node server.js');
  assert.equal(real.scripts['package:protected'], 'node scripts/build-protected-release.js');
});

test('root server.js is a minimal bootstrap stub with no app markers', () => {
  const stub = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.ok(stub.length < 4096, `stub too large: ${stub.length}`);
  assert.match(stub, /VAULT-BOOTSTRAP/);
  assert.match(stub, /vault.*server\.js\.enc/);
  for (const marker of ['VLESS', 'Mahan', 'XHTTP', 'REALITY', 'Subscription']) {
    assert.equal(stub.includes(marker), false, `stub leaks "${marker}"`);
  }
});

test('auto-decrypt --if-needed verifies without writing; skips when blobs absent', () => {
  const staging = copyRuntimeStaging('staging-if-needed');
  const result = runNode(path.join(staging, 'scripts/auto-decrypt.cjs'), ['--if-needed'], { cwd: staging });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /auto-decrypt OK/);
  const serverAfter = fs.readFileSync(path.join(staging, 'server.js'), 'utf8');
  assert.match(serverAfter, /VAULT-BOOTSTRAP/, 'verify must not materialize plaintext');
  assert.ok(serverAfter.length < 4096);
  const stubPkg = JSON.parse(fs.readFileSync(path.join(staging, 'package.json'), 'utf8'));
  assert.ok(stubPkg.scripts.preinstall, 'stub package.json untouched by verify');

  fs.rmSync(path.join(staging, 'vault'), { recursive: true, force: true });
  const skipped = runNode(path.join(staging, 'scripts/auto-decrypt.cjs'), ['--if-needed'], { cwd: staging });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stdout, /skipping/);
  const strict = runNode(path.join(staging, 'scripts/auto-decrypt.cjs'), ['--verify'], { cwd: staging });
  assert.notEqual(strict.status, 0, '--verify must fail without blobs');
});

test('materialize restores real files; decrypt-for-build --verify writes nothing', () => {
  const staging = copyRuntimeStaging('staging-materialize');
  const result = runNode(path.join(staging, 'scripts/auto-decrypt.cjs'),
    ['--materialize', '--out', staging], { cwd: staging });
  assert.equal(result.status, 0, result.stderr);
  const realServer = fs.readFileSync(path.join(staging, 'server.js'), 'utf8');
  assert.equal(realServer.includes('VAULT-BOOTSTRAP'), false);
  assert.ok(realServer.length > 100000);
  assert.deepEqual(
    crypto.createHash('sha256').update(realServer).digest(),
    fs.readFileSync(path.join(ROOT, 'vault', 'server.js.enc')).subarray(62, 94));

  const staging2 = copyRuntimeStaging('staging-verify-only');
  const verified = runNode(path.join(staging2, 'scripts/decrypt-for-build.cjs'),
    ['--verify', '--secret-file', path.join(temp, 'absent')], { cwd: staging2 });
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(fs.readFileSync(path.join(staging2, 'server.js'), 'utf8'), /VAULT-BOOTSTRAP/);
  assert.equal(fs.existsSync(path.join(staging2, '.decrypted')), false);
});

test('secret-only staging: correct key passes; wrong/no key fail; secret file wins', () => {
  const testKey = crypto.randomBytes(32).toString('hex');
  const wrongKey = testKey === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
  const stagingScripts = path.join(temp, 'secret-scripts');
  fs.mkdirSync(stagingScripts, { recursive: true });
  for (const f of ['vault-crypto.cjs', 'auto-decrypt.cjs']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(stagingScripts, f));
  }
  const embeddedOut = path.join(stagingScripts, 'vault-embedded-key.cjs');
  const secretVault = path.join(temp, 'secret-vault');
  const encrypted = runNode(path.join(ROOT, 'scripts/encrypt-sources.js'), [
    '--from', plainDir, '--vault-out', secretVault, '--embedded-out', embeddedOut,
    '--keep-plain', '--force', '--no-stubs'
  ], { env: { APP_BUILD_KEY: testKey } });
  assert.equal(encrypted.status, 0, encrypted.stderr);
  assert.match(fs.readFileSync(embeddedOut, 'utf8'), /enabled: false/);

  const auto = path.join(stagingScripts, 'auto-decrypt.cjs');
  const baseArgs = ['--verify', '--vault', secretVault, '--secret-file', path.join(temp, 'absent-secret')];
  const ok = runNode(auto, baseArgs, { cwd: temp, env: { APP_BUILD_KEY: testKey } });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /key:env:APP_BUILD_KEY/);

  const wrong = runNode(auto, baseArgs, { cwd: temp, env: { APP_BUILD_KEY: wrongKey } });
  assert.notEqual(wrong.status, 0, 'wrong key must fail in secret-only mode');

  const none = runNode(auto, baseArgs, { cwd: temp });
  assert.notEqual(none.status, 0, 'no key must fail in secret-only mode');
  assert.match(none.stderr, /no vault key available/);

  const secretFile = path.join(temp, 'secret.key');
  fs.writeFileSync(secretFile, `${testKey}\n`, { mode: 0o600 });
  const viaFile = runNode(auto,
    ['--verify', '--vault', secretVault, '--secret-file', secretFile],
    { cwd: temp, env: { APP_BUILD_KEY: wrongKey } });
  assert.equal(viaFile.status, 0, viaFile.stderr);
  assert.match(viaFile.stdout, /key:secret-file/);
});

test('re-encryption with same key: fresh salt/IV, identical plaintext', () => {
  const master = crypto.randomBytes(32);
  const plaintext = fs.readFileSync(path.join(plainDir, 'server.js'));
  const a = vaultCrypto.encryptBuffer(master, 1, plaintext);
  const b = vaultCrypto.encryptBuffer(master, 1, plaintext);
  assert.notDeepEqual(a, b, 'blobs must differ (random salt/IV)');
  assert.notDeepEqual(a.subarray(10, 26), b.subarray(10, 26), 'salt must differ');
  assert.notDeepEqual(a.subarray(26, 38), b.subarray(26, 38), 'IV must differ');
  const da = vaultCrypto.decryptBuffer(master, a).plaintext;
  const db = vaultCrypto.decryptBuffer(master, b).plaintext;
  assert.deepEqual(da, db);
  assert.deepEqual(da, plaintext);
  da.fill(0); db.fill(0); master.fill(0);
});

test('bootstrap stub boots the real app end-to-end with zero config', { timeout: 30000 }, async (t) => {
  const children = [];
  t.after(async () => { for (const c of children) await stop(c); });

  const app = await boot(ROOT, {});
  children.push(app.child);
  const home = await request(app.port, 'GET', '/');
  assert.equal(home.status, 200);
  assert.deepEqual(home.body, fs.readFileSync(path.join(ROOT, 'public/login.html')));
  const login = await request(app.port, 'POST', '/api/login', { username: 'admin', password: 'admin' });
  assert.equal(login.status, 200);
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const panel = await request(app.port, 'GET', '/panel', undefined, { cookie });
  assert.equal(panel.status, 200);
  assert.deepEqual(panel.body, fs.readFileSync(path.join(ROOT, 'public/dashboard.html')));
  await stop(app.child);

  // A junk APP_BUILD_KEY in the host env must not break boot (auto-skip).
  const junk = await boot(ROOT, { APP_BUILD_KEY: 'junk-not-hex' });
  children.push(junk.child);
  const health = await request(junk.port, 'GET', '/api/health');
  assert.equal(health.status, 200);
  await stop(junk.child);
});
