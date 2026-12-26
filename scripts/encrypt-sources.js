#!/usr/bin/env node
'use strict';

// Owner tool: encrypt real server.js + package.json into vault/<name>.enc,
// then (re)write the auto-bootstrapping stubs at the repo root:
//
//   server.js    <- scripts/vault-bootstrap-server.js (decrypts in memory)
//   package.json <- minimal stub generated below (deps identical to the
//                   real package.json + lockfile; npm lifecycle hooks run
//                   scripts/auto-decrypt.cjs automatically on every host)
//
// After this tool runs, ANY host works with zero operator action:
// `npm ci`, `npm run build`, `npm start`, Docker, Nixpacks, or a bare
// `node server.js` all verify/decrypt the vault automatically.
//
// Key modes (pick exactly one):
//   --generate-embedded   Fresh random master key split into XOR shares
//                         (scripts/vault-embedded-key.cjs). Zero-setup
//                         everywhere. OBFUSCATION ONLY - anyone who can
//                         run the app/builder recovers the plaintext.
//   APP_BUILD_KEY=<64hex> Encrypt with env key. Embedded DISABLED
//                         (secret-only) unless --embedded also passed.
//                         Hosts then need APP_BUILD_KEY in their env /
//                         GitHub secret; the bootstrap still tries it
//                         automatically, no script invocation needed.
//
// Usage:
//   node scripts/encrypt-sources.js --generate-embedded [--force] [--from DIR]
//   APP_BUILD_KEY=... node scripts/encrypt-sources.js [--keep-plain] [--from DIR]
//   node scripts/auto-decrypt.cjs --materialize --out .vault-plain   # edit source
//
// Safety: refuses plaintext tracked by git without --force, self-verifies
// every blob, writes stubs last, deletes plaintext inputs by default.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { FILES, encryptBuffer, decryptBuffer, parseHexKey } = require('./vault-crypto.cjs');
const { isBootstrapServer } = require('./auto-decrypt.cjs');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = {
    from: null, vaultOut: null, embeddedOut: null, keepPlain: false, force: false,
    generateEmbedded: false, embedded: false, secretOnly: false, writeStubs: null
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--from') args.from = argv[++i];
    else if (arg === '--vault-out') args.vaultOut = argv[++i];
    else if (arg === '--embedded-out') args.embeddedOut = argv[++i];
    else if (arg === '--keep-plain') args.keepPlain = true;
    else if (arg === '--force') args.force = true;
    else if (arg === '--generate-embedded') args.generateEmbedded = true;
    else if (arg === '--embedded') args.embedded = true;
    else if (arg === '--secret-only') args.secretOnly = true;
    else if (arg === '--write-stubs') args.writeStubs = true;
    else if (arg === '--no-stubs') args.writeStubs = false;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function isRealServerFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 4096) return false;
    return !isBootstrapServer(filePath);
  } catch (_) {
    return false;
  }
}

function trackedRealGuard(force) {
  if (force) return;
  const rootServer = path.join(ROOT, 'server.js');
  if (!isRealServerFile(rootServer)) return; // stub or absent: fine
  const probe = spawnSync('git', ['ls-files', '--error-unmatch', 'server.js'], { cwd: ROOT, encoding: 'utf8' });
  if (probe.status === 0) {
    throw new Error(
      'repo-root server.js is REAL plaintext and tracked by git. Encrypt+stub first ' +
      'with --force in a dedicated commit, or move plaintext to .vault-plain/. ' +
      'NOTE: git history still contains old plaintext - see VAULT-README.md.'
    );
  }
}

function buildStubPackage(realPkg) {
  // Lockfile agreement is what lets `npm ci` accept the stub on every host.
  const lockPath = path.join(ROOT, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const lockRoot = lock.packages && lock.packages[''];
    if (!lockRoot || !lockRoot.dependencies) throw new Error('unsupported package-lock.json');
    if (JSON.stringify(lockRoot.dependencies) !== JSON.stringify(realPkg.dependencies)) {
      throw new Error('real package.json dependencies do not match package-lock.json - run npm install and commit the lockfile first');
    }
    if (lock.name && realPkg.name && lock.name !== realPkg.name) {
      throw new Error(`package name mismatch: package.json=${realPkg.name} lock=${lock.name}`);
    }
  }
  const auto = 'node scripts/auto-decrypt.cjs --if-needed';
  return {
    name: realPkg.name || 'service-runtime',
    version: realPkg.version || '0.0.0',
    private: true,
    main: 'server.js',
    scripts: {
      preinstall: auto,
      postinstall: auto,
      prepare: auto,
      prestart: `${auto} && node scripts/ensure-deps.js`,
      start: 'node server.js',
      dev: 'node server.js',
      build: `${auto} && node scripts/ensure-deps.js && node --check server.js && node --check scripts/memory-guard.js && node --check scripts/reality-bridge.js`,
      check: `${auto} && node --check server.js && node --check scripts/memory-guard.js && node --check scripts/reality-bridge.js && node --check scripts/build-protected-release.js && node --check scripts/release-bootstrap.cjs && node --check scripts/vault-crypto.cjs && node --check scripts/auto-decrypt.cjs && node --check scripts/decrypt-for-build.cjs`,
      test: `${auto} && node --test test/*.test.js`,
      'package:protected': `${auto} && node scripts/build-protected-release.js`,
      'vault:verify': 'node scripts/auto-decrypt.cjs --verify',
      'vault:decrypt': 'node scripts/auto-decrypt.cjs --materialize --out .vault-plain',
      'vault:encrypt': 'node scripts/encrypt-sources.js --from .vault-plain'
    },
    engines: realPkg.engines || { node: '>=20.3.0' },
    dependencies: realPkg.dependencies || {}
  };
}

function writeStubs(realPkg) {
  const bootstrapTemplate = path.join(__dirname, 'vault-bootstrap-server.js');
  fs.copyFileSync(bootstrapTemplate, path.join(ROOT, 'server.js'));
  const stub = buildStubPackage(realPkg);
  fs.writeFileSync(path.join(ROOT, 'package.json'), `${JSON.stringify(stub, null, 2)}\n`, { mode: 0o644 });
  console.log('[vault] wrote auto-bootstrap stubs: server.js + package.json');
}

function makeEmbeddedKeyFile(master, embeddedOut) {
  const realShares = [];
  for (let i = 0; i < 4; i++) realShares.push([...crypto.randomBytes(32)]);
  const last = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) {
    let v = master[i];
    for (const share of realShares) v ^= share[i];
    last[i] = v;
  }
  realShares.push([...last]);

  const pool = [];
  for (let i = 0; i < 4; i++) pool.push([...crypto.randomBytes(32)]);
  const indices = [];
  for (const share of realShares) {
    const at = crypto.randomInt(0, pool.length + 1);
    pool.splice(at, 0, share);
    for (let k = 0; k < indices.length; k++) if (indices[k] >= at) indices[k] += 1;
    indices.push(at);
  }
  const body =
    `'use strict';\n// GENERATED by scripts/encrypt-sources.js - do not edit by hand.\n` +
    `// XOR shares of the vault master key, shuffled among decoy arrays.\n` +
    `// WARNING: this is obfuscation only. Anyone who can run the app\n` +
    `// or builder can recover the plaintext. For real secrecy use\n` +
    `// secret-only mode (APP_BUILD_KEY host/GitHub secret) - see VAULT-README.md.\n` +
    `module.exports = {\n  enabled: true,\n` +
    `  shares: ${JSON.stringify(pool)},\n` +
    `  indices: ${JSON.stringify(indices)}\n};\n`;
  fs.writeFileSync(embeddedOut, body, { mode: 0o644 });
  const reconstructed = Buffer.alloc(32);
  for (const index of indices) {
    const share = Buffer.from(pool[index]);
    for (let i = 0; i < 32; i++) reconstructed[i] ^= share[i];
  }
  const ok = reconstructed.equals(master);
  reconstructed.fill(0);
  if (!ok) throw new Error('embedded share reconstruction self-test failed');
}

function writeSecretOnlyStub(embeddedOut) {
  fs.writeFileSync(embeddedOut,
    `'use strict';\n// GENERATED: secret-only mode. The build key comes exclusively from\n` +
    `// the APP_BUILD_KEY host/GitHub secret. See VAULT-README.md.\n` +
    `module.exports = { enabled: false };\n`, { mode: 0o644 });
}

function resolveFromDir(args) {
  if (args.from) return path.resolve(args.from);
  const plainDir = path.join(ROOT, '.vault-plain');
  if (isRealServerFile(path.join(plainDir, 'server.js'))) return plainDir;
  if (isRealServerFile(path.join(ROOT, 'server.js'))) return ROOT;
  throw new Error(
    'no real plaintext found. Materialize it first: ' +
    'node scripts/auto-decrypt.cjs --materialize --out .vault-plain'
  );
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/encrypt-sources.js [--generate-embedded|--embedded|--secret-only] [--from DIR] [--keep-plain] [--force] [--write-stubs|--no-stubs]');
    return;
  }
  if (args.generateEmbedded && args.embedded) throw new Error('--generate-embedded and --embedded are mutually exclusive');
  if (args.secretOnly && args.embedded) throw new Error('--secret-only and --embedded are mutually exclusive');

  const fromDir = resolveFromDir(args);
  const vaultOut = args.vaultOut ? path.resolve(args.vaultOut) : path.join(ROOT, 'vault');
  const embeddedOut = args.embeddedOut ? path.resolve(args.embeddedOut) : path.join(__dirname, 'vault-embedded-key.cjs');
  const writeStubsFlag = args.writeStubs !== null ? args.writeStubs : vaultOut === path.join(ROOT, 'vault');

  trackedRealGuard(args.force);

  const envKey = String(process.env.APP_BUILD_KEY || '').trim();
  let master;
  let embeddedEnabled;
  if (args.generateEmbedded) {
    if (envKey) throw new Error('APP_BUILD_KEY is set; drop --generate-embedded to encrypt with it');
    master = crypto.randomBytes(32);
    embeddedEnabled = true;
  } else if (envKey) {
    master = parseHexKey(envKey, 'APP_BUILD_KEY');
    embeddedEnabled = args.embedded && !args.secretOnly;
  } else {
    throw new Error('no key: set APP_BUILD_KEY (64 hex chars) or pass --generate-embedded');
  }

  try {
    fs.mkdirSync(vaultOut, { recursive: true });
    const inputs = [];
    let realPkg = null;
    for (const def of FILES) {
      const plainPath = path.join(fromDir, def.name);
      if (!fs.existsSync(plainPath)) throw new Error(`missing plaintext input: ${plainPath}`);
      if (def.name === 'server.js') {
        if (!isRealServerFile(plainPath)) {
          throw new Error(`input ${plainPath} is not the real application (missing or bootstrap stub)`);
        }
        const check = spawnSync(process.execPath, ['--check', plainPath], { encoding: 'utf8' });
        if (check.status !== 0) throw new Error(`syntax check failed for server.js: ${(check.stderr || '').trim()}`);
      }
      if (def.name === 'package.json') {
        realPkg = JSON.parse(fs.readFileSync(plainPath, 'utf8'));
      }
      inputs.push({ def, plainPath, plaintext: fs.readFileSync(plainPath) });
    }
    if (!realPkg || !realPkg.dependencies) throw new Error('real package.json has no dependencies');

    for (const { def, plaintext } of inputs) {
      const blob = encryptBuffer(master, def.id, plaintext);
      const outPath = path.join(vaultOut, `${def.name}.enc`);
      fs.writeFileSync(outPath, blob, { mode: 0o644 });
      const roundTrip = decryptBuffer(master, blob);
      if (!roundTrip.plaintext.equals(plaintext)) throw new Error(`self-test failed for ${def.name}`);
      roundTrip.plaintext.fill(0);
      console.log(`[vault] encrypted ${def.name} -> ${path.relative(ROOT, outPath) || outPath} (${blob.length} bytes)`);
    }

    if (embeddedEnabled) makeEmbeddedKeyFile(master, embeddedOut);
    else writeSecretOnlyStub(embeddedOut);
    console.log(`[vault] embedded key: ${embeddedEnabled ? 'ENABLED (obfuscation only)' : 'DISABLED (secret-only)'}`);

    if (!args.keepPlain) {
      for (const { plainPath } of inputs) {
        fs.unlinkSync(plainPath);
        console.log(`[vault] deleted plaintext ${path.relative(ROOT, plainPath) || plainPath}`);
      }
    } else {
      console.log('[vault] --keep-plain: plaintext inputs left in place (keep them gitignored!)');
    }

    if (writeStubsFlag) {
      if (args.keepPlain && fromDir === ROOT) {
        console.log('[vault] WARNING: --keep-plain with --from ROOT: stubs NOT written (would overwrite kept plaintext)');
      } else {
        writeStubs(realPkg);
      }
    }
    console.log('[vault] done. Every host now auto-decrypts with zero operator action.');
  } finally {
    if (master) master.fill(0);
  }
}

try {
  main();
} catch (err) {
  console.error(`[vault] ${err && err.message ? err.message : 'encryption failed'}`);
  process.exitCode = 1;
}
