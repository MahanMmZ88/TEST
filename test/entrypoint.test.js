'use strict';

// Entrypoint compatibility: hosts that default to `node index.js` (instead
// of the package.json start of `node server.js`) must boot the same app.
// index.js is a logic-free shim that loads server.js (the vault bootstrap).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function getHealth(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.setTimeout(2000, () => { req.destroy(); resolve(0); });
    req.on('error', () => resolve(0));
  });
}

async function bootVia(t, entry, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-entrypoint-test-'));
  const dbPath = path.join(dir, 'db.json');
  const passwordHash = crypto.createHash('sha256').update('fixtureMAHAN_PANEL_NODE_WS_SALT_v2').digest('hex');
  fs.writeFileSync(dbPath, JSON.stringify({ admin: { username: 'fixture', password_hash: passwordHash }, users: [
    { id: 'fixture-user', remark: 'fixture', uuid: '11111111111111111111111111111111', sub_id: 'fixture-sub', is_active: 1,
      traffic_limit: 0, connection_limit: 0 }
  ] }));
  const port = options.expectPort || await freePort();
  const env = {
    ...process.env, PORT: String(port), DB_PATH: dbPath, NODE_OPTIONS: '', MEMORY_GUARD: '0',
    REALITY_ENABLED: '0', KEEPALIVE_ENABLED: '0', SS2022_ENABLED: '0',
    ...(options.extraEnv || {})
  };
  if (options.dropPort) delete env.PORT;
  const child = spawn(process.execPath, [path.join(ROOT, entry)], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs = (logs + chunk).slice(-100000); });
  child.stderr.on('data', (chunk) => { logs = (logs + chunk).slice(-100000); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit').catch(() => {});
      child.kill('SIGTERM');
      await Promise.race([exited, delay(1200)]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const until = Date.now() + 10000;
  while (Date.now() < until) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    if ((await getHealth(port)) === 200) return { port, logs: () => logs };
    await delay(100);
  }
  throw new Error(`panel did not come up via ${entry}:\n${logs}`);
}

test('boots via node index.js (host-default entrypoint)', { timeout: 30000 }, async (t) => {
  const { port } = await bootVia(t, 'index.js');
  assert.equal(await getHealth(port), 200);
});

test('boots via node server.js (package.json entrypoint)', { timeout: 30000 }, async (t) => {
  const { port } = await bootVia(t, 'server.js');
  assert.equal(await getHealth(port), 200);
});

test('boots on SERVER_PORT when PORT is unset (Pterodactyl/Wispbyte)', { timeout: 30000 }, async (t) => {
  const serverPort = await freePort();
  const { port } = await bootVia(t, 'server.js', {
    dropPort: true,
    expectPort: serverPort,
    extraEnv: { SERVER_PORT: String(serverPort) }
  });
  assert.equal(port, serverPort);
  assert.equal(await getHealth(serverPort), 200);
});
