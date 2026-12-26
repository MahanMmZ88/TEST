'use strict';

// Level-2 transport humanizer tests: slice/delay plans (unit), the
// reality-bridge downstream forwarder, and end-to-end WS/XHTTP
// integrity with large payloads through the shaped downlink. UDP is
// deliberately never shaped (datagram semantics); the existing
// transports/udp suites cover its integrity.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { PassThrough } = require('node:stream');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const bridge = require(path.join(__dirname, '..', 'scripts/reality-bridge.js'));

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

function httpRequest(port, method, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method }, (res) => {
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-transport-test-'));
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
      REALITY_ENABLED: '0', KEEPALIVE_ENABLED: '0', TRANSPORT_HUMANIZER_SEED: 'transport-test-seed',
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
  return { port, child, logs: () => logs, stop: () => stop(child) };
}

async function login(port) {
  const body = Buffer.from(JSON.stringify({ username: 'fixture', password: 'fixture' }));
  const res = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/login', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': body.length }
    }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
      r.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
  assert.equal(res.status, 200);
  return res.headers['set-cookie'][0].split(';')[0];
}

function buffered(stream, event = 'data') {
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
  stream.on(event, (chunk) => { bytes = Buffer.concat([bytes, Buffer.from(chunk)]); settle(); });
  stream.on('error', (err) => { ended = err; settle(); });
  stream.on('close', () => { ended = ended || new Error('stream closed'); settle(); });
  stream.on('end', () => { ended = ended || new Error('stream ended'); settle(); });
  return (size) => timeout(new Promise((resolve, reject) => { waiters.push({ size, resolve, reject }); settle(); }), 10000, 'stream bytes');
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

function pattern(size) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = i % 251;
  return buf;
}

test('slice plans preserve totals with mode-specific bounds', () => {
  for (const mode of ['off', 'light', 'full']) {
    const rng = bridge.makeTransportRng(`seed-${mode}`);
    for (const total of [0, 100, 1024, 65536, 200000]) {
      if (total === 0) continue;
      const sizes = bridge.transportSliceSizes(total, mode, rng);
      assert.equal(sizes.reduce((a, c) => a + c, 0), total, `${mode}/${total} sum`);
      assert.ok(sizes.every((s) => s > 0));
      if (mode === 'off' || total <= 1024) assert.deepEqual(sizes, [total]);
      if (mode === 'light') assert.ok(Math.max(...sizes) <= 16384, `light max slice ${Math.max(...sizes)}`);
      if (mode === 'full') assert.ok(Math.max(...sizes) <= 8192, `full max slice ${Math.max(...sizes)}`);
    }
    if (mode === 'light') assert.ok(bridge.transportSliceSizes(65536, mode, rng).length > 1);
    if (mode === 'full') assert.ok(bridge.transportSliceSizes(65536, mode, rng).length > 4);
  }
});

test('delay plans stay within mode bounds', () => {
  const light = bridge.makeTransportRng('delay-light');
  const lightDelays = Array.from({ length: 500 }, () => bridge.transportDelayMs('light', light));
  assert.ok(Math.min(...lightDelays) >= 0 && Math.max(...lightDelays) <= 2);
  const full = bridge.makeTransportRng('delay-full');
  const fullDelays = Array.from({ length: 500 }, () => bridge.transportDelayMs('full', full));
  assert.ok(Math.min(...fullDelays) >= 0 && Math.max(...fullDelays) <= 24);
  assert.ok(new Set(fullDelays).size > 5, 'full delays vary');
});

test('seeded RNG is deterministic; mode parsing falls back to light', () => {
  const a = bridge.makeTransportRng('same-seed');
  const b = bridge.makeTransportRng('same-seed');
  assert.deepEqual(
    Array.from({ length: 20 }, () => a()),
    Array.from({ length: 20 }, () => b()));
  assert.equal(bridge.parseTransportHumanizerMode('FULL'), 'full');
  assert.equal(bridge.parseTransportHumanizerMode(' Off '), 'off');
  assert.equal(bridge.parseTransportHumanizerMode('bogus'), 'light');
  assert.equal(bridge.parseTransportHumanizerMode(''), 'light');
});

test('bridge downstream forwarder preserves bytes and ends cleanly (full + off)', { timeout: 20000 }, async (t) => {
  for (const mode of ['full', 'off']) {
    const src = new PassThrough();
    const dst = new PassThrough();
    const chunks = [];
    let ended = false;
    dst.on('data', (c) => chunks.push(Buffer.from(c)));
    dst.on('end', () => { ended = true; });
    bridge.forwardShapedDownstream(src, dst, mode, bridge.makeTransportRng(`fwd-${mode}`));
    const payload = pattern(128 * 1024);
    src.write(payload);
    await eventually(() => Buffer.concat(chunks).length === payload.length, `${mode} forwarded all bytes`);
    src.end();
    await eventually(() => ended, `${mode} downstream ended`);
    assert.deepEqual(Buffer.concat(chunks), payload, `${mode} bytes intact and in order`);
    if (mode === 'full') assert.ok(chunks.length > 1, `full mode should split writes, got ${chunks.length} chunk(s)`);
  }
});

test('WS and XHTTP downlinks deliver large payloads intact under shaping', { timeout: 30000 }, async (t) => {
  const panel = await launchPanel(t, { TRANSPORT_HUMANIZER: 'full' });
  const target = await echoTarget(t);

  const ws = new WebSocket(`ws://127.0.0.1:${panel.port}/ws`, { perMessageDeflate: false });
  ws.on('error', () => {});
  t.after(() => ws.terminate());
  await timeout(once(ws, 'open'), 4000, 'WS open');
  const readWs = buffered(ws, 'message');
  const wsPayload = pattern(256 * 1024);
  ws.send(Buffer.concat([vlessHeader(target), wsPayload]));
  assert.deepEqual(await readWs(wsPayload.length + 2), Buffer.concat([Buffer.from([0, 0]), wsPayload]));
  ws.terminate();

  const sid = 'transport-humanizer-xhttp';
  const get = http.get({ host: '127.0.0.1', port: panel.port, path: `/xhttp/${sid}` });
  get.on('error', () => {});
  t.after(() => get.destroy());
  const responsePromise = once(get, 'response');
  responsePromise.catch(() => {});
  const readXhttpPromise = responsePromise.then(([res]) => buffered(res));
  const xhttpPayload = pattern(64 * 1024);
  const post = await httpRequest(panel.port, 'POST', `/xhttp/${sid}/0`,
    Buffer.concat([vlessHeader(target), xhttpPayload]));
  assert.equal(post.status, 200);
  const [res] = await timeout(responsePromise, 4000, 'XHTTP downlink');
  const readXhttp = await readXhttpPromise;
  assert.deepEqual(await readXhttp(xhttpPayload.length + 2), Buffer.concat([Buffer.from([0, 0]), xhttpPayload]));

  const cookie = await login(panel.port);
  const snap = await httpRequest(panel.port, 'GET', '/api/keepalive');
  assert.equal(snap.status, 401);
  const authed = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: panel.port, path: '/api/keepalive', headers: { cookie } }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => resolve(JSON.parse(Buffer.concat(chunks))));
      r.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(authed.transport_humanizer_mode, 'full');
});

test('invalid TRANSPORT_HUMANIZER falls back to light', async (t) => {
  const panel = await launchPanel(t, { TRANSPORT_HUMANIZER: 'bogus' });
  const cookie = await login(panel.port);
  const state = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: panel.port, path: '/api/keepalive', headers: { cookie } }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => resolve(JSON.parse(Buffer.concat(chunks))));
      r.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(state.transport_humanizer_mode, 'light');
});
