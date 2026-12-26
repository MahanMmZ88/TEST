#!/usr/bin/env node
'use strict';

// Automatic vault decryptor - this is what every host runs with ZERO
// manual steps from the operator:
//
//   npm lifecycle hooks (preinstall/postinstall/prepare/prestart in the
//   stub package.json) -> `node scripts/auto-decrypt.cjs --if-needed`
//   `node server.js`    -> root server.js is a bootstrap that decrypts
//                          vault/server.js.enc in memory (see
//                          scripts/vault-bootstrap-server.js)
//
// Modes:
//   --if-needed     Verify only (decrypt in memory + SHA-256 + compile
//                   check + JSON parse). Writes NOTHING, so it is safe on
//                   read-only filesystems and during `npm ci`. If the
//                   vault blobs are absent (app already materialized),
//                   exits 0 silently. This is the hook default.
//   --verify        Like --if-needed but missing blobs are an error.
//   --materialize   Decrypt and WRITE plaintext server.js/package.json
//                   (--out DIR, default repo root). For local editing /
//                   tests only - never used by host hooks. Plaintext
//                   restored this way must be re-encrypted (which
//                   restores the stubs) before committing.
//
// Key candidates are tried automatically in order: BuildKit secret file
// (/run/secrets/app_build_key) > env APP_BUILD_KEY > embedded XOR shares.
// See vault-crypto.cjs. No key material or plaintext is ever printed.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { FILES, decryptBufferWithCandidates, masterKeyCandidates, zeroCandidates, sha256 } = require('./vault-crypto.cjs');

const ROOT = path.resolve(__dirname, '..');
const BOOTSTRAP_MARKER = 'VAULT-BOOTSTRAP';

function isBootstrapServer(filePath) {
  try {
    const head = fs.readFileSync(filePath, 'utf8').slice(0, 8192);
    return head.includes(BOOTSTRAP_MARKER);
  } catch (_) {
    return false;
  }
}

function decryptAll({ vaultDir, secretFile } = {}) {
  const dir = vaultDir ? path.resolve(vaultDir) : path.join(ROOT, 'vault');
  const candidates = masterKeyCandidates({ secretFile });
  const results = [];
  try {
    for (const def of FILES) {
      const blobPath = path.join(dir, `${def.name}.enc`);
      const blob = fs.readFileSync(blobPath);
      const { plaintext, keyName } = decryptBufferWithCandidates(candidates, blob);
      results.push({ def, plaintext, keyName, digest: sha256(plaintext).toString('hex') });
    }
    return results;
  } catch (err) {
    for (const r of results) r.plaintext.fill(0);
    throw err;
  } finally {
    zeroCandidates(candidates);
  }
}

function verifyVault(options = {}) {
  const results = decryptAll(options);
  try {
    const summary = [];
    for (const { def, plaintext, keyName, digest } of results) {
      if (def.name === 'server.js') {
        // Real syntax check without writing the file to disk.
        new vm.Script(plaintext.toString('utf8'), { filename: 'server.js' });
      } else if (def.name === 'package.json') {
        JSON.parse(plaintext.toString('utf8'));
      }
      summary.push({ name: def.name, bytes: plaintext.length, sha256: digest, keyName });
    }
    return summary;
  } finally {
    for (const r of results) r.plaintext.fill(0);
  }
}

function materializeVault({ outDir, vaultDir, secretFile } = {}) {
  const target = path.resolve(outDir || ROOT);
  const results = decryptAll({ vaultDir, secretFile });
  try {
    fs.mkdirSync(target, { recursive: true });
    const summary = [];
    for (const { def, plaintext, keyName, digest } of results) {
      if (def.name === 'server.js') {
        new vm.Script(plaintext.toString('utf8'), { filename: 'server.js' });
      } else if (def.name === 'package.json') {
        JSON.parse(plaintext.toString('utf8'));
      }
      fs.writeFileSync(path.join(target, def.name), plaintext, { mode: 0o644 });
      summary.push({ name: def.name, bytes: plaintext.length, sha256: digest, keyName });
    }
    return summary;
  } finally {
    for (const r of results) r.plaintext.fill(0);
  }
}

function parseArgs(argv) {
  const args = { mode: 'if-needed', out: null, vault: null, secretFile: '/run/secrets/app_build_key', help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--if-needed') args.mode = 'if-needed';
    else if (arg === '--verify') args.mode = 'verify';
    else if (arg === '--materialize') args.mode = 'materialize';
    else if (arg === '--out') args.out = argv[++i];
    else if (arg === '--vault') args.vault = argv[++i];
    else if (arg === '--secret-file') args.secretFile = argv[++i];
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/auto-decrypt.cjs [--if-needed|--verify|--materialize] [--out DIR] [--vault DIR] [--secret-file PATH]');
    return;
  }
  const vaultDir = args.vault ? path.resolve(args.vault) : path.join(ROOT, 'vault');
  const hasBlobs = FILES.every((def) => fs.existsSync(path.join(vaultDir, `${def.name}.enc`)));

  if (args.mode === 'if-needed' && !hasBlobs) {
    console.log('[vault] no encrypted blobs found - application already materialized, skipping');
    return;
  }
  if (!hasBlobs) throw new Error(`missing vault blobs in ${vaultDir}`);

  const summary = args.mode === 'materialize'
    ? materializeVault({ outDir: args.out || ROOT, vaultDir, secretFile: args.secretFile })
    : verifyVault({ vaultDir, secretFile: args.secretFile });

  for (const item of summary) {
    console.log(`[vault] ${args.mode === 'materialize' ? 'decrypted' : 'verified'} ${item.name} (${item.bytes} bytes, sha256:${item.sha256.slice(0, 16)}..., key:${item.keyName})`);
  }
  console.log('[vault] auto-decrypt OK');
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`::error::[vault] ${err && err.message ? err.message : 'auto-decrypt failed'}`);
    process.exitCode = 1;
  }
}

module.exports = { ROOT, BOOTSTRAP_MARKER, isBootstrapServer, verifyVault, materializeVault, decryptAll };
