'use strict';
/* VAULT-BOOTSTRAP - this file is the committed root server.js stub.
 *
 * It contains NO application logic. The real application is stored
 * encrypted at vault/server.js.enc (gzip + AES-256-GCM, see
 * VAULT-README.md). On ANY host - npm start, pm2, Docker, Nixpacks,
 * `node server.js` directly - running this file automatically:
 *   1. resolves key candidates (secret file > APP_BUILD_KEY env >
 *      embedded shares) and tries them in order,
 *   2. decrypts the blob in memory (GCM tag + SHA-256 verified),
 *   3. compiles and executes it with __filename/__dirname pointing at
 *      this real server.js path, so relative requires, static paths
 *      and the DB seed path behave exactly like the plaintext app.
 * Plaintext is never written to disk by this bootstrap.
 * scripts/encrypt-sources.js regenerates this file verbatim.
 */
try {
  const fs = require('node:fs');
  const path = require('node:path');
  const Module = require('node:module');
  const { FILES, decryptBufferWithCandidates, masterKeyCandidates, zeroCandidates } = require('./scripts/vault-crypto.cjs');

  const def = FILES.find((f) => f.name === 'server.js');
  const blob = fs.readFileSync(path.join(__dirname, 'vault', 'server.js.enc'));
  const candidates = masterKeyCandidates({});
  let plaintext;
  try {
    ({ plaintext } = decryptBufferWithCandidates(candidates, blob));
  } finally {
    zeroCandidates(candidates);
  }
  try {
    const appModule = new Module(__filename, module.parent);
    appModule.filename = __filename;
    appModule.paths = Module._nodeModulePaths(path.dirname(__filename));
    appModule._compile(plaintext.toString('utf8'), __filename);
  } finally {
    plaintext.fill(0);
  }
} catch (err) {
  console.error(`[vault] cannot start encrypted application: ${err && err.message ? err.message : err}`);
  console.error('[vault] run `node scripts/auto-decrypt.cjs --verify` for details. See VAULT-README.md.');
  process.exit(1);
}
