#!/usr/bin/env node
'use strict';

// Build-time decryptor (runs inside the Docker builder stage on GitHub
// Actions / blitz.cloud, or locally by the owner). Decrypts
// vault/server.js.enc + vault/package.json.enc into an output directory,
// then fails closed unless BOTH files validate:
//   - AES-256-GCM tag + SHA-256 integrity (inside vault-crypto)
//   - package.json parses as JSON
//   - server.js passes `node --check`
//
// Key resolution: BuildKit secret file (--secret-file, default
// /run/secrets/app_build_key) > env APP_BUILD_KEY > embedded XOR shares
// (obfuscation only, if enabled). A provided-but-wrong key aborts the
// build - there is no silent fallback. The key and plaintext are never
// printed. See VAULT-README.md.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { FILES, decryptBuffer, resolveMasterKey, sha256 } = require('./vault-crypto.cjs');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = { out: null, vault: null, secretFile: '/run/secrets/app_build_key' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') args.out = argv[++i];
    else if (argv[i] === '--vault') args.vault = argv[++i];
    else if (argv[i] === '--secret-file') args.secretFile = argv[++i];
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/decrypt-for-build.cjs --out <dir> [--vault <dir>] [--secret-file <path>]');
    return;
  }
  const outDir = path.resolve(args.out || path.join(ROOT, '.decrypted'));
  const vaultDir = args.vault ? path.resolve(args.vault) : path.join(ROOT, 'vault');

  const master = resolveMasterKey({ secretFile: args.secretFile });
  try {
    fs.mkdirSync(outDir, { recursive: true });
    for (const def of FILES) {
      const blobPath = path.join(vaultDir, `${def.name}.enc`);
      if (!fs.existsSync(blobPath)) throw new Error(`missing vault blob: ${blobPath}`);
      const { plaintext } = decryptBuffer(master, fs.readFileSync(blobPath));
      try {
        const digest = sha256(plaintext).toString('hex');
        const target = path.join(outDir, def.name);
        fs.writeFileSync(target, plaintext, { mode: 0o644 });
        console.log(`[vault] decrypted ${def.name} (${plaintext.length} bytes, sha256:${digest.slice(0, 16)}...)`);
      } finally {
        plaintext.fill(0);
      }
    }
    JSON.parse(fs.readFileSync(path.join(outDir, 'package.json'), 'utf8'));
    const check = spawnSync(process.execPath, ['--check', path.join(outDir, 'server.js')], { encoding: 'utf8' });
    if (check.status !== 0) {
      throw new Error(`decrypted server.js failed syntax check: ${(check.stderr || '').trim()}`);
    }
    console.log('[vault] build decryption OK (package.json parsed, server.js syntax OK)');
  } finally {
    master.fill(0);
  }
}

try {
  main();
} catch (err) {
  console.error(`::error::[vault] ${err && err.message ? err.message : 'build decryption failed'}`);
  process.exitCode = 1;
}
