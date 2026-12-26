#!/usr/bin/env node
'use strict';

// Sealed-store preparation: verifies (default) or unpacks sealed blobs.
// Host hooks run --if-needed: in-memory verify only, writes nothing.
// --materialize writes plaintext for local editing only.
// Key candidates: secret file > APP_BUILD_KEY env > key-data.cjs shares.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { FILES, decryptBufferWithCandidates, masterKeyCandidates, zeroCandidates, sha256 } = require('./core.cjs');

const ROOT = path.resolve(__dirname, '..');
const BOOTSTRAP_MARKER = 'RT-LOADER';

function isStub(filePath) {
  try {
    const head = fs.readFileSync(filePath, 'utf8').slice(0, 8192);
    return head.includes(BOOTSTRAP_MARKER);
  } catch (_) {
    return false;
  }
}

function decryptAll({ storeDir, secretFile } = {}) {
  const dir = storeDir ? path.resolve(storeDir) : path.join(ROOT, 'store');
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

function verifyAll(options = {}) {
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

function materializeAll({ outDir, storeDir, secretFile } = {}) {
  const target = path.resolve(outDir || ROOT);
  const results = decryptAll({ storeDir, secretFile });
  try {
    fs.mkdirSync(target, { recursive: true });
    const summary = [];
    for (const { def, plaintext, keyName, digest } of results) {
      if (def.name === 'server.js') {
        new vm.Script(plaintext.toString('utf8'), { filename: 'server.js' });
      } else if (def.name === 'package.json') {
        JSON.parse(plaintext.toString('utf8'));
      }
      fs.mkdirSync(path.dirname(path.join(target, def.name)), { recursive: true });
      fs.writeFileSync(path.join(target, def.name), plaintext, { mode: 0o644 });
      summary.push({ name: def.name, bytes: plaintext.length, sha256: digest, keyName });
    }
    return summary;
  } finally {
    for (const r of results) r.plaintext.fill(0);
  }
}

function parseArgs(argv) {
  const args = { mode: 'if-needed', out: null, store: null, secretFile: '/run/secrets/app_build_key', help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--if-needed') args.mode = 'if-needed';
    else if (arg === '--verify') args.mode = 'verify';
    else if (arg === '--materialize') args.mode = 'materialize';
    else if (arg === '--out') args.out = argv[++i];
    else if (arg === '--store') args.store = argv[++i];
    else if (arg === '--secret-file') args.secretFile = argv[++i];
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/prepare.cjs [--if-needed|--verify|--materialize] [--out DIR] [--store DIR] [--secret-file PATH]');
    return;
  }
  const storeDir = args.store ? path.resolve(args.store) : path.join(ROOT, 'store');
  const hasBlobs = FILES.every((def) => fs.existsSync(path.join(storeDir, `${def.name}.enc`)));

  if (args.mode === 'if-needed' && !hasBlobs) {
    console.log('[core] no sealed blobs found - already materialized, skipping');
    return;
  }
  if (!hasBlobs) throw new Error(`missing sealed blobs in ${storeDir}`);

  const summary = args.mode === 'materialize'
    ? materializeAll({ outDir: args.out || ROOT, storeDir, secretFile: args.secretFile })
    : verifyAll({ storeDir, secretFile: args.secretFile });

  for (const item of summary) {
    console.log(`[core] ${args.mode === 'materialize' ? 'unpacked' : 'verified'} ${item.name} (${item.bytes} bytes, sha256:${item.sha256.slice(0, 16)}..., key:${item.keyName})`);
  }
  console.log('[core] prepared OK');
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`::error::[core] ${err && err.message ? err.message : 'prepare failed'}`);
    process.exitCode = 1;
  }
}

module.exports = { ROOT, BOOTSTRAP_MARKER, isStub, verifyAll, materializeAll, decryptAll };
