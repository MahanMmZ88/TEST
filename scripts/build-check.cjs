#!/usr/bin/env node
'use strict';

// Build-time store check (Docker builder stage, tests, owner tooling).

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { verifyAll, materializeAll } = require('./prepare.cjs');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = { out: null, vault: null, secretFile: '/run/secrets/app_build_key', verify: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') args.out = argv[++i];
    else if (argv[i] === '--store') args.store = argv[++i];
    else if (argv[i] === '--secret-file') args.secretFile = argv[++i];
    else if (argv[i] === '--verify') args.verify = true;
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/build-check.cjs [--out DIR|--verify] [--vault DIR] [--secret-file PATH]');
    return;
  }
  const storeDir = args.store ? path.resolve(args.store) : path.join(ROOT, 'store');

  if (args.verify) {
    const summary = verifyAll({ storeDir, secretFile: args.secretFile });
    for (const item of summary) {
      console.log(`[core] verified ${item.name} (${item.bytes} bytes, sha256:${item.sha256.slice(0, 16)}..., key:${item.keyName})`);
    }
    console.log('[core] build check OK (in-memory verification)');
    return;
  }

  const outDir = path.resolve(args.out || path.join(ROOT, '.decrypted'));
  const summary = materializeAll({ outDir, storeDir, secretFile: args.secretFile });
  for (const item of summary) {
    console.log(`[core] unpacked ${item.name} (${item.bytes} bytes, sha256:${item.sha256.slice(0, 16)}..., key:${item.keyName})`);
  }
  const check = spawnSync(process.execPath, ['--check', path.join(outDir, 'server.js')], { encoding: 'utf8' });
  if (check.status !== 0) {
    throw new Error(`server.js failed syntax check: ${(check.stderr || '').trim()}`);
  }
  console.log('[core] build check OK (package.json parsed, server.js syntax OK)');
}

try {
  main();
} catch (err) {
  console.error(`::error::[core] ${err && err.message ? err.message : 'build check failed'}`);
  process.exitCode = 1;
}
