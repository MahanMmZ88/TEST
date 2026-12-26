'use strict';
// Runs the sealed test suite: unpacks store/test/*.enc into a temporary
// mirror of the repo (symlinks for runtime files, real copies for tests)
// and executes node --test there. The deployed tree stays text-neutral;
// nothing plaintext is left on disk afterwards.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const store = require('./core.cjs');

const ROOT = path.resolve(__dirname, '..');
const COPIED = ['scripts', 'public', 'server.js', 'index.js', 'package.json',
  'package-lock.json', 'index.html', 'sillydev.conf', '.env.example',
  '.node-version', 'Dockerfile'];
const LINKED = ['store', 'node_modules'];

function main() {
  const master = store.resolveMasterKey({});
  const entries = [];
  try {
    for (const def of store.FILES) {
      if (!def.name.startsWith('test/')) continue;
      const blob = fs.readFileSync(path.join(ROOT, 'store', `${def.name}.enc`));
      entries.push({ name: def.name, buf: store.decryptBuffer(master, blob).plaintext });
    }
  } finally {
    master.fill(0);
  }
  if (!entries.length) throw new Error('no sealed tests found');

  const mirror = fs.mkdtempSync(path.join(os.tmpdir(), '.rt-test-'));
  try {
    for (const rel of COPIED) {
      const src = path.join(ROOT, rel);
      if (!fs.existsSync(src)) continue;
      fs.cpSync(src, path.join(mirror, rel), { recursive: true });
    }
    for (const rel of LINKED) {
      const src = path.join(ROOT, rel);
      if (!fs.existsSync(src)) continue;
      fs.symlinkSync(src, path.join(mirror, rel), fs.statSync(src).isDirectory() ? 'dir' : 'file');
    }
    for (const entry of entries) {
      const dst = path.join(mirror, entry.name);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, entry.buf);
      entry.buf.fill(0);
    }
    const testFiles = entries.map((e) => e.name).filter((n) => n.endsWith('.test.js')).sort();
    const result = spawnSync(process.execPath, ['--test', ...testFiles], { cwd: mirror, stdio: 'inherit', env: process.env });
    return result.status === null || result.status === undefined ? 1 : result.status;
  } finally {
    for (const rel of LINKED) {
      try { fs.unlinkSync(path.join(mirror, rel)); } catch (_) {}
    }
    fs.rmSync(mirror, { recursive: true, force: true });
  }
}

try {
  process.exit(main());
} catch (err) {
  console.error('[core] test runner failed: ' + (err && err.message ? err.message : String(err)));
  process.exit(1);
}
