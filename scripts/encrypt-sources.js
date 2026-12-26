#!/usr/bin/env node
'use strict';

// Owner tool: seal plaintext sources into store/<name>.enc and
// (re)write the auto-loading stubs at the repo root. Key modes:
// --generate-embedded (key-data.cjs shares) or APP_BUILD_KEY env.
// Safety: refuses tracked plaintext without --force, self-verifies
// every blob, writes stubs last, deletes plaintext by default.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { FILES, encryptBuffer, decryptBuffer, parseHexKey } = require('./core.cjs');
const { isStub } = require('./prepare.cjs');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = {
    from: null, storeOut: null, embeddedOut: null, keepPlain: false, force: false,
    generateEmbedded: false, embedded: false, secretOnly: false, writeStubs: null
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--from') args.from = argv[++i];
    else if (arg === '--store-out') args.storeOut = argv[++i];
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
    return !isStub(filePath);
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
      'NOTE: git history still contains old plaintext - see OPERATIONS.md.'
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
  const auto = 'node scripts/prepare.cjs --if-needed';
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
      build: `${auto} && node scripts/ensure-deps.js && node --check server.js && node --check scripts/memory-guard.js && node --check scripts/channel.js`,
      check: `${auto} && node --check server.js && node --check scripts/memory-guard.js && node --check scripts/channel.js && node --check scripts/build-protected-release.js && node --check scripts/release-bootstrap.cjs && node --check scripts/core.cjs && node --check scripts/prepare.cjs && node --check scripts/build-check.cjs`,
      test: `${auto} && node scripts/run-tests.cjs`,
      'package:protected': `${auto} && node scripts/build-protected-release.js`,
      'verify': 'node scripts/prepare.cjs --verify',
      'unpack': 'node scripts/prepare.cjs --materialize --out .vault-plain',
      'seal': 'node scripts/encrypt-sources.js --from .vault-plain'
    },
    engines: realPkg.engines || { node: '>=20.3.0' },
    dependencies: realPkg.dependencies || {}
  };
}

function writeStubs(realPkg) {
  const bootstrapTemplate = path.join(__dirname, 'loader-template.js');
  fs.copyFileSync(bootstrapTemplate, path.join(ROOT, 'server.js'));
  const stub = buildStubPackage(realPkg);
  fs.writeFileSync(path.join(ROOT, 'package.json'), `${JSON.stringify(stub, null, 2)}\n`, { mode: 0o644 });
  console.log('[core] wrote loader stubs: server.js + package.json');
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
    `// XOR shares of the master key, shuffled among decoy arrays.\n` +
    `// WARNING: this is obfuscation only. Anyone who can run the app\n` +
    `// or builder can recover the plaintext. For real secrecy use\n` +
    `// secret-only mode (APP_BUILD_KEY host/GitHub secret) - see OPERATIONS.md.\n` +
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
    `// the APP_BUILD_KEY host/GitHub secret. See OPERATIONS.md.\n` +
    `module.exports = { enabled: false };\n`, { mode: 0o644 });
}

function resolveFromDir(args) {
  if (args.from) return path.resolve(args.from);
  const plainDir = path.join(ROOT, '.vault-plain');
  if (isRealServerFile(path.join(plainDir, 'server.js'))) return plainDir;
  if (isRealServerFile(path.join(ROOT, 'server.js'))) return ROOT;
  throw new Error(
    'no real plaintext found. Materialize it first: ' +
    'node scripts/prepare.cjs --materialize --out .vault-plain'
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
  const storeOut = args.storeOut ? path.resolve(args.storeOut) : path.join(ROOT, 'store');
  const embeddedOut = args.embeddedOut ? path.resolve(args.embeddedOut) : path.join(__dirname, 'key-data.cjs');
  const writeStubsFlag = args.writeStubs !== null ? args.writeStubs : storeOut === path.join(ROOT, 'store');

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
    fs.mkdirSync(storeOut, { recursive: true });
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
      const outPath = path.join(storeOut, `${def.name}.enc`);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, blob, { mode: 0o644 });
      const roundTrip = decryptBuffer(master, blob);
      if (!roundTrip.plaintext.equals(plaintext)) throw new Error(`self-test failed for ${def.name}`);
      roundTrip.plaintext.fill(0);
      console.log(`[core] encrypted ${def.name} -> ${path.relative(ROOT, outPath) || outPath} (${blob.length} bytes)`);
    }

    if (embeddedEnabled) makeEmbeddedKeyFile(master, embeddedOut);
    else writeSecretOnlyStub(embeddedOut);
    console.log(`[core] embedded key: ${embeddedEnabled ? 'ENABLED (obfuscation only)' : 'DISABLED (secret-only)'}`);

    if (!args.keepPlain) {
      for (const { plainPath } of inputs) {
        fs.unlinkSync(plainPath);
        console.log(`[core] deleted plaintext ${path.relative(ROOT, plainPath) || plainPath}`);
      }
    } else {
      console.log('[core] --keep-plain: plaintext inputs left in place (keep them gitignored!)');
    }

    if (writeStubsFlag) {
      if (args.keepPlain && fromDir === ROOT) {
        console.log('[core] WARNING: --keep-plain with --from ROOT: stubs NOT written (would overwrite kept plaintext)');
      } else {
        writeStubs(realPkg);
      }
    }
    console.log('[core] done. Every host now auto-prepares with zero operator action.');
  } finally {
    if (master) master.fill(0);
  }
}

try {
  main();
} catch (err) {
  console.error(`[core] ${err && err.message ? err.message : 'encryption failed'}`);
  process.exitCode = 1;
}
