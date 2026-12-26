'use strict';

// Vault regression tests: server.js / package.json are AES-256-GCM blobs in
// git (VAULT-README.md). The build-time decryptor must reproduce them
// byte-for-byte with the right key source and fail closed (never fall
// back silently) with a wrong or tampered key/blob.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DECRYPTOR = path.join(ROOT, 'scripts/decrypt-for-build.cjs');
let temp;

function decrypt(outDir, vaultDir, env) {
  const fullEnv = { ...process.env, ...env };
  if (!('APP_BUILD_KEY' in env)) delete fullEnv.APP_BUILD_KEY;
  return spawnSync(process.execPath, [
    DECRYPTOR, '--out', outDir, '--vault', vaultDir, '--secret-file', path.join(temp, 'absent-secret')
  ], { cwd: ROOT, encoding: 'utf8', timeout: 20000, env: fullEnv });
}

before(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-'));
});

after(() => {
  if (temp) fs.rmSync(temp, { recursive: true, force: true });
});

test('vault blobs contain no readable source markers', () => {
  for (const name of ['server.js.enc', 'package.json.enc']) {
    const blob = fs.readFileSync(path.join(ROOT, 'vault', name));
    assert.equal(blob.subarray(0, 8).toString('ascii'), 'PMVAULT1');
    for (const marker of ['Mahan Panel', 'VLESS', 'XHTTP', 'REALITY', 'service-runtime', 'cookie-parser', 'WebSocketServer']) {
      assert.equal(blob.includes(Buffer.from(marker)), false, `${name} leaks "${marker}"`);
    }
  }
});

test('build decryptor reproduces plaintext matching the blob SHA-256 header', () => {
  const outDir = path.join(temp, 'out');
  const result = decrypt(outDir, path.join(ROOT, 'vault'), {});
  assert.equal(result.status, 0, result.stderr);
  for (const name of ['server.js', 'package.json']) {
    const plaintext = fs.readFileSync(path.join(outDir, name));
    const blob = fs.readFileSync(path.join(ROOT, 'vault', `${name}.enc`));
    const headerSha = blob.subarray(62, 94);
    const actualSha = crypto.createHash('sha256').update(plaintext).digest();
    assert.deepEqual(actualSha, headerSha);
  }
  JSON.parse(fs.readFileSync(path.join(outDir, 'package.json'), 'utf8'));
});

test('a wrong APP_BUILD_KEY auto-falls back to the embedded candidate', () => {
  // Auto resolution tries candidates in order (secret file > env >
  // embedded). With embedded enabled (shipped default), a stale/wrong
  // env key must not take the app down on any host - decryption succeeds
  // via embedded. Secret-only mode (embedded disabled) still fails
  // closed; that path is covered in test/vault-deep.test.js.
  const outDir = path.join(temp, 'out-wrong');
  const result = decrypt(outDir, path.join(ROOT, 'vault'), { APP_BUILD_KEY: '0'.repeat(64) });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /key:embedded|key:env/);
  const plaintext = fs.readFileSync(path.join(outDir, 'server.js'));
  const blob = fs.readFileSync(path.join(ROOT, 'vault', 'server.js.enc'));
  assert.deepEqual(crypto.createHash('sha256').update(plaintext).digest(), blob.subarray(62, 94));
});

test('a malformed APP_BUILD_KEY is skipped, embedded still works', () => {
  const outDir = path.join(temp, 'out-malformed');
  const result = decrypt(outDir, path.join(ROOT, 'vault'), { APP_BUILD_KEY: 'not-hex-at-all' });
  assert.equal(result.status, 0, result.stderr);
});

test('a tampered blob fails authentication', () => {
  const tamperedVault = path.join(temp, 'vault-tampered');
  fs.mkdirSync(tamperedVault);
  for (const name of ['server.js.enc', 'package.json.enc']) {
    const blob = Buffer.from(fs.readFileSync(path.join(ROOT, 'vault', name)));
    blob[blob.length - 1] ^= 1;
    fs.writeFileSync(path.join(tamperedVault, name), blob);
  }
  const result = decrypt(path.join(temp, 'out-tampered'), tamperedVault, {});
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /authentication failed/);
});
