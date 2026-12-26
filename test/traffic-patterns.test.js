'use strict';

// Level-4 traffic-pattern tests: session lifetime rotation. With the
// lifetime window shrunk via env (1-2s, zero idle requirement) the server
// must gracefully close the tunnel after the randomized lifetime; with
// SESSION_ROTATION=off the same session must stay open. Burst-shaping
// integrity under the level-2/4 shaper is covered by
// transport-humanizer.test.js; TLS cipher order by
// traffic-encryption.test.js.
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
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const UUID = '11111111111111111111111111111111';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function timeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms); })
  ]).finally(() => clearTimeout(timer));
}

async function eventually(fn, label, maxMs = 8000) {
  const until = Date.now() + maxMs;
  while (Date.now() < until) {
    const value = await fn();
    if (value) return value;
    await delay(25);
  }
  throw new Error(`timeout: ${label}`);
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function httpRequest(port, method, route, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(10000, () => req.destroy(new Error(`request timed out: ${route}`)));
    req.on('error', reject);
    req.end(body);
  });
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit').catch(() => {});
  child.kill('SIGTERM');
  await Promise.race([exited, delay(1200)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await exited;
  }
}

async function launchPanel(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-patterns-test-'));
  const dbPath = path.join(dir, 'db.json');
  const passwordHash = crypto.createHash('sha256').update('fixtureMAHAN_PANEL_NODE_WS_SALT_v2').digest('hex');
  fs.writeFileSync(dbPath, JSON.stringify({ admin: { username: 'fixture', password_hash: passwordHash }, users: [
    { id: 'fixture-user', remark: 'fixture', uuid: UUID, sub_id: 'fixture-sub', is_active: 1,
      traffic_limit: 0, connection_limit: 0 }
  ] }));
  const children = [];
  t.after(async () => {
    await Promise.all(children.map(stop));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const port = await freePort();
  const child = spawn(process.execPath, [
    '--require', path.join(__dirname, 'helpers/loopback.js'),
    path.join(ROOT, 'server.js')
  ], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), DB_PATH: dbPath, NODE_OPTIONS: '', MEMORY_GUARD: '0',
      REALITY_ENABLED: '0', KEEPALIVE_ENABLED: '0', SS2022_ENABLED: '0',
      ...overrides
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  children.push(child);
  let logs = '';
  child.stdout.on('data', (chunk) => { logs = (logs + chunk).slice(-200000); });
  child.stderr.on('data', (chunk) => { logs = (logs + chunk).slice(-200000); });
  await eventually(async () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`panel exited: ${logs}`);
    if (!logs.includes('[INFO] Boot:')) return false;
    try { return (await httpRequest(port, 'GET', '/health')).status === 200; } catch (_) { return false; }
  }, 'panel startup');
  return { port, child, logs: () => logs };
}

async function login(port) {
  const body = Buffer.from(JSON.stringify({ username: 'fixture', password: 'fixture' }));
  const res = await httpRequest(port, 'POST', '/api/login', body, {
    'content-type': 'application/json', 'content-length': body.length
  });
  assert.equal(res.status, 200);
  return res.headers['set-cookie'][0].split(';')[0];
}

function buffered(ws) {
  let bytes = Buffer.alloc(0), ended = null;
  const waiters = [];
  function settle() {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (bytes.length >= w.size) {
        waiters.splice(i, 1);
        const value = bytes.subarray(0, w.size);
        bytes = bytes.subarray(w.size);
        w.resolve(value);
      } else if (ended) {
        waiters.splice(i, 1);
        w.reject(ended);
      }
    }
  }
  ws.on('message', (data) => { bytes = Buffer.concat([bytes, Buffer.from(data)]); settle(); });
  ws.on('error', (err) => { ended = err; settle(); });
  ws.on('close', () => { ended = ended || new Error('stream closed'); settle(); });
  return (size) => timeout(new Promise((resolve, reject) => { waiters.push({ size, resolve, reject }); settle(); }), 8000, 'stream bytes');
}

function vlessHeader(port, host = 'target.test') {
  const name = Buffer.from(host), p = Buffer.alloc(2);
  p.writeUInt16BE(port);
  return Buffer.concat([Buffer.from([0]), Buffer.from(UUID, 'hex'), Buffer.from([0, 1]), p,
    Buffer.from([2, name.length]), name]);
}

async function echoTarget(t) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.pipe(socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { for (const s of sockets) s.destroy(); server.close(); });
  return server.address().port;
}

async function openEchoSession(t, panelPort, targetPort) {
  const ws = new WebSocket(`ws://127.0.0.1:${panelPort}/ws`, { perMessageDeflate: false });
  ws.on('error', () => {});
  t.after(() => ws.terminate());
  await timeout(once(ws, 'open'), 4000, 'WS open');
  const read = buffered(ws);
  const closed = new Promise((resolve) => ws.once('close', (code) => resolve(code)));
  closed.catch(() => {});
  const payload = Buffer.from('rotation-probe');
  ws.send(Buffer.concat([vlessHeader(targetPort), payload]));
  assert.deepEqual(await read(payload.length + 2), Buffer.concat([Buffer.from([0, 0]), payload]));
  return { ws, read, closed };
}

test('session rotation closes idle tunnels after the randomized lifetime', { timeout: 30000 }, async (t) => {
  const panel = await launchPanel(t, {
    SESSION_ROTATION_MIN_SEC: '1',
    SESSION_ROTATION_MAX_SEC: '2',
    SESSION_ROTATION_IDLE_SEC: '0'
  });
  const target = await echoTarget(t);
  const cookie = await login(panel.port);
  const before = JSON.parse((await httpRequest(panel.port, 'GET', '/api/keepalive', null, { cookie })).body.toString());
  assert.equal(before.session_rotation, true);

  const { ws, closed } = await openEchoSession(t, panel.port, target);
  const code = await timeout(closed, 8000, 'server-initiated rotation close');
  assert.equal(code, 1000);
  assert.notEqual(ws.readyState, WebSocket.OPEN);

  const after = JSON.parse((await httpRequest(panel.port, 'GET', '/api/keepalive', null, { cookie })).body.toString());
  assert.ok(after.session_rotation_closed >= 1, `expected rotation counter >= 1, got ${after.session_rotation_closed}`);
});

test('SESSION_ROTATION=off keeps the same session open past the window', { timeout: 30000 }, async (t) => {
  const panel = await launchPanel(t, {
    SESSION_ROTATION: 'off',
    SESSION_ROTATION_MIN_SEC: '1',
    SESSION_ROTATION_MAX_SEC: '2',
    SESSION_ROTATION_IDLE_SEC: '0'
  });
  const target = await echoTarget(t);
  const cookie = await login(panel.port);
  const snap = JSON.parse((await httpRequest(panel.port, 'GET', '/api/keepalive', null, { cookie })).body.toString());
  assert.equal(snap.session_rotation, false);

  const { ws, read } = await openEchoSession(t, panel.port, target);
  await delay(3500); // well past the 1-2s window that would rotate if enabled
  assert.equal(ws.readyState, WebSocket.OPEN);
  const payload2 = Buffer.from('still-open');
  ws.send(payload2);
  assert.deepEqual(await read(payload2.length), payload2);
  ws.terminate();
});
