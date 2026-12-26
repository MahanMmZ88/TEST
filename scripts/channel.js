'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const storeCrypt = require('./core.cjs');
const master = storeCrypt.resolveMasterKey({});
let source;
try {
  const blob = fs.readFileSync(path.join(__dirname, '..', 'store', 'scripts', 'channel.js.enc'));
  source = storeCrypt.decryptBuffer(master, blob).plaintext.toString('utf8');
} finally {
  master.fill(0);
}
const mod = { exports: {} };
vm.compileFunction(source, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: path.join(__dirname, 'channel.js') })
  .call(mod.exports, mod.exports, require, mod, path.join(__dirname, 'channel.js'), __dirname);
module.exports = mod.exports;
