#!/usr/bin/env node
'use strict';

// Build-time decryptor (Docker builder stage, tests, owner tooling).
// Thin wrapper over scripts/auto-decrypt.cjs:
//   default: decrypt vault/*.enc into --out DIR and node --check the result
//   --verify: verify in memory only, write nothing
// Key candidates are resolved automatically (secret file > env > embedded).
// A blob that no candidate can authenticate fails the build closed.
// Plaintext is never printed. See VAULT-README.md.

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { verifyVault, materializeVault } = require('./auto-decrypt.cjs');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = { out: null, vault: null, secretFile: '/run/secrets/app_build_key', verify: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') args.out = argv[++i];
    else if (argv[i] === '--vault') args.vault = argv[++i];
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
    console.log('Usage: node scripts/decrypt-for-build.cjs [--out DIR|--verify] [--vault DIR] [--secret-file PATH]');
    return;
  }
  const vaultDir = args.vault ? path.resolve(args.vault) : path.join(ROOT, 'vault');

  if (args.verify) {
    const summary = verifyVault({ vaultDir, secretFile: args.secretFile });
    for (const item of summary) {
      console.log(`[vault] verified ${item.name} (${item.bytes} bytes, sha256:${item.sha256.slice(0, 16)}..., key:${item.keyName})`);
    }
    console.log('[vault] build decryption OK (in-memory verification)');
    return;
  }

  const outDir = path.resolve(args.out || path.join(ROOT, '.decrypted'));
  const summary = materializeVault({ outDir, vaultDir, secretFile: args.secretFile });
  for (const item of summary) {
    console.log(`[vault] decrypted ${item.name} (${item.bytes} bytes, sha256:${item.sha256.slice(0, 16)}..., key:${item.keyName})`);
  }
  const check = spawnSync(process.execPath, ['--check', path.join(outDir, 'server.js')], { encoding: 'utf8' });
  if (check.status !== 0) {
    throw new Error(`decrypted server.js failed syntax check: ${(check.stderr || '').trim()}`);
  }
  console.log('[vault] build decryption OK (package.json parsed, server.js syntax OK)');
}

try {
  main();
} catch (err) {
  console.error(`::error::[vault] ${err && err.message ? err.message : 'build decryption failed'}`);
  process.exitCode = 1;
}
