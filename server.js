'use strict';
// RT-LOADER
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const store = require('./scripts/core.cjs');
try {
  const master = store.resolveMasterKey({});
  let plaintext;
  try {
    const blob = fs.readFileSync(path.join(__dirname, 'store', 'server.js.enc'));
    plaintext = store.decryptBuffer(master, blob).plaintext;
  } finally {
    master.fill(0);
  }
  const source = plaintext.toString('utf8');
  plaintext.fill(0);
  const mod = { exports: {} };
  const fn = vm.compileFunction(source, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: path.join(__dirname, 'server.js') });
  fn.call(mod.exports, mod.exports, require, mod, path.join(__dirname, 'server.js'), __dirname);
  module.exports = mod.exports;
} catch (err) {
  console.error('[core] loader failed: ' + (err && err.message ? err.message : String(err)));
  process.exit(1);
}
