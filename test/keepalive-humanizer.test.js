'use strict';

// Level-1 humanizer tests for the server's own self-ping. A recording
// sink stands in for the public URL; the panel's scheduler tick is
// accelerated by the test preload so many sessions run quickly while
// production timing math (log-normal gaps clamped to the interval)
// stays unchanged. Modes: full (default), light, off (legacy).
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

function request(port, method, route, { json, headers = {} } = {}) {
  let body;
  if (json !== undefined) {
    body = Buffer.from(JSON.stringify(json));
    headers = { ...headers, 'content-type': 'application/json', 'content-length': body.length };
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(4000, () => req.destroy(new Error(`request timed out: ${route}`)));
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-humanizer-test-'));
  const dbPath = path.join(dir, 'db.json');
  const passwordHash = crypto.createHash('sha256').update('fixtureMAHAN_PANEL_NODE_WS_SALT_v2').digest('hex');
  fs.writeFileSync(dbPath, JSON.stringify({ admin: { username: 'fixture', password_hash: passwordHash }, users: [] }));
  const children = [];
  t.after(async () => {
    await Promise.all(children.map(stop));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const port = await freePort();
  const child = spawn(process.execPath, [
    '--require', path.join(__dirname, 'helpers/loopback.js'),
    '--require', path.join(__dirname, 'helpers/short-keepalive.js'),
    path.join(ROOT, 'server.js')
  ], { cwd: ROOT, env: {
    ...process.env, PORT: String(port), DB_PATH: dbPath, NODE_OPTIONS: '', MEMORY_GUARD: '0',
    REALITY_ENABLED: '0', KEEPALIVE_ENABLED: '0', KEEPALIVE_URL: '', KEEPALIVE_AUTO_DETECT: '1',
    KEEPALIVE_USER_AGENT: '', KEEPALIVE_INTERVAL_MS: '', PANEL_TEST_KEEPALIVE_TICK_MS: '120',
    LOG_SENSITIVE_DETAILS: '0', PUBLIC_HEALTH_MINIMAL: '0', ...overrides
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let logs = '';
  child.stdout.on('data', (chunk) => { logs = (logs + chunk).slice(-200000); });
  child.stderr.on('data', (chunk) => { logs = (logs + chunk).slice(-200000); });
  await eventually(async () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`panel exited: ${logs}`);
    if (!logs.includes('[INFO] Boot:')) return false;
    try { return (await request(port, 'GET', '/health')).status === 200; } catch (_) { return false; }
  }, 'panel startup');
  return { port, child, logs: () => logs, stop: () => stop(child) };
}

async function login(port) {
  const res = await request(port, 'POST', '/api/login', { json: { username: 'fixture', password: 'fixture' } });
  assert.equal(res.status, 200);
  return res.headers['set-cookie'][0].split(';')[0];
}

async function snapshot(port, cookie) {
  const res = await request(port, 'GET', '/api/keepalive', { headers: { cookie } });
  assert.equal(res.status, 200);
  return JSON.parse(res.body);
}

async function pingSink(t, { statusByPath = () => 200, delayMs = 0 } = {}) {
  const hits = [], sockets = new Set(), timers = new Set();
  const server = http.createServer((req, res) => {
    const hit = {
      path: req.url, at: Date.now(), closed: false,
      userAgent: req.headers['user-agent'], lang: req.headers['accept-language'],
      referer: req.headers['referer'] || '', secFetchDest: req.headers['sec-fetch-dest'] || '',
      remotePort: req.socket.remotePort
    };
    hits.push(hit);
    res.on('close', () => { hit.closed = true; });
    const respond = () => {
      timers.delete(timer);
      if (res.destroyed || res.writableEnded) return;
      try { res.writeHead(statusByPath(req.url)); res.end('ok'); } catch (_) {}
    };
    const timer = setTimeout(respond, delayMs);
    timers.add(timer);
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { for (const timer of timers) clearTimeout(timer); for (const s of sockets) s.destroy(); server.close(); });
  return { hits, port: server.address().port };
}

// Split recorded hits into sessions; each session ends at its /health hit.
function sessionsOf(hits) {
  const sessions = [];
  let current = [];
  for (const hit of hits) {
    current.push(hit);
    if (hit.path === '/health') { sessions.push(current); current = []; }
  }
  return sessions;
}

test('full mode: coherent persona per session, rotation between sessions, log-normal-ish gaps', async (t) => {
  const sink = await pingSink(t);
  const panel = await launchPanel(t, {
    KEEPALIVE_ENABLED: '1', KEEPALIVE_URL: `http://127.0.0.1:${sink.port}`,
    KEEPALIVE_HUMANIZER: 'full', KEEPALIVE_HUMANIZER_SEED: 'humanizer-test-1'
  });
  const cookie = await login(panel.port);
  await eventually(() => sessionsOf(sink.hits).length >= 3, 'three humanizer sessions');
  const sessions = sessionsOf(sink.hits).slice(0, 3);

  const uas = [];
  for (const session of sessions) {
    assert.ok(session.length >= 2 && session.length <= 5, `session length ${session.length}`);
    assert.equal(session[session.length - 1].path, '/health', 'health ends the session');
    assert.ok(['/', '/login'].includes(session[0].path), `entry path ${session[0].path}`);
    for (const hit of session) {
      assert.ok(['/', '/login', '/favicon.ico', '/health'].includes(hit.path), `unexpected path ${hit.path}`);
      assert.match(hit.userAgent, /^Mozilla\/5\.0/, 'persona UA, not the legacy probe');
      assert.notEqual(hit.userAgent, 'health-check/1.0');
      assert.ok(hit.lang, 'Accept-Language present');
      assert.equal(hit.remotePort, session[0].remotePort, 'connection reused inside the session');
    }
    assert.equal(new Set(session.map((h) => h.userAgent)).size, 1, 'one UA per session');
    assert.equal(new Set(session.map((h) => h.lang)).size, 1, 'one locale per session');
    assert.equal(session[0].secFetchDest, 'document');
    assert.equal(session[session.length - 1].secFetchDest, 'empty');
    uas.push(session[0].userAgent);
  }
  assert.ok(new Set(uas).size >= 2, `UA must rotate between sessions, got ${uas.length} distinct`);

  const starts = sessions.map((s) => s[0].at);
  const gaps = starts.slice(1).map((v, i) => v - starts[i]);
  assert.ok(new Set(gaps).size >= 2, `session gaps must vary, got ${gaps}`);
  // The drawn idle gap is clamped to <= 98% of the interval (scaled down
  // by the test tick ratio 120/240000). Start-to-start gaps additionally
  // include the previous session's own duration and one tick of
  // scheduling quantization, so subtract the session duration first.
  const idleBound = 240000 * 0.98 * (120 / 240000) + 120 + 10;
  gaps.forEach((gap, i) => {
    const prev = sessions[i];
    const idleOnly = gap - (prev[prev.length - 1].at - prev[0].at);
    assert.ok(idleOnly <= idleBound, `idle gap above clamp: ${idleOnly} > ${idleBound}`);
  });

  const dwells = sessions.flatMap((s) => s.slice(1).map((h, i) => h.at - s[i].at));
  assert.ok(new Set(dwells).size >= 2, `dwell times must vary, got ${dwells}`);

  const state = await snapshot(panel.port, cookie);
  assert.equal(state.humanizer_mode, 'full');
  assert.ok(state.humanizer_sessions >= 3);
  assert.ok(state.total_pings >= 3);
  assert.equal(state.interval_ms, 240000);
});

test('light mode: one jittered health ping per cycle with rotating persona', async (t) => {
  const sink = await pingSink(t);
  const panel = await launchPanel(t, {
    KEEPALIVE_ENABLED: '1', KEEPALIVE_URL: `http://127.0.0.1:${sink.port}`,
    KEEPALIVE_HUMANIZER: 'light', KEEPALIVE_HUMANIZER_SEED: 'humanizer-light'
  });
  await eventually(() => sink.hits.length >= 4, 'four light pings');
  const hits = sink.hits.slice(0, 4);
  assert.ok(hits.every((h) => h.path === '/health'));
  assert.ok(hits.every((h) => /^Mozilla\/5\.0/.test(h.userAgent)));
  assert.ok(new Set(hits.map((h) => h.userAgent)).size >= 2, 'UA rotates between cycles');
  const gaps = hits.slice(1).map((h, i) => h.at - hits[i].at);
  assert.ok(new Set(gaps).size >= 2, `light gaps must vary, got ${gaps}`);
  const cookie = await login(panel.port);
  assert.equal((await snapshot(panel.port, cookie)).humanizer_mode, 'light');
});

test('off mode preserves legacy fixed ping and configured UA', async (t) => {
  const sink = await pingSink(t);
  const panel = await launchPanel(t, {
    KEEPALIVE_ENABLED: '1', KEEPALIVE_URL: `http://127.0.0.1:${sink.port}`,
    KEEPALIVE_HUMANIZER: 'off', KEEPALIVE_USER_AGENT: 'legacy-probe/9'
  });
  await eventually(() => sink.hits.length >= 3, 'legacy pings');
  assert.ok(sink.hits.slice(0, 3).every((h) => h.path === '/health' && h.userAgent === 'legacy-probe/9'));
  const cookie = await login(panel.port);
  assert.equal((await snapshot(panel.port, cookie)).humanizer_mode, 'off');
});

test('explicit UA overrides persona UA but sessions stay humanized', async (t) => {
  const sink = await pingSink(t);
  const panel = await launchPanel(t, {
    KEEPALIVE_ENABLED: '1', KEEPALIVE_URL: `http://127.0.0.1:${sink.port}`,
    KEEPALIVE_HUMANIZER: 'full', KEEPALIVE_HUMANIZER_SEED: 'humanizer-explicit',
    KEEPALIVE_USER_AGENT: 'ExplicitBot/3.0'
  });
  await eventually(() => sessionsOf(sink.hits).length >= 1, 'one session');
  const [session] = sessionsOf(sink.hits);
  assert.ok(session.length >= 2, 'session still browses beyond the health hit');
  assert.ok(session.every((h) => h.userAgent === 'ExplicitBot/3.0'));
});

test('full mode pause aborts the pending session and resume starts a new one', async (t) => {
  const sink = await pingSink(t, { delayMs: 1500 });
  const panel = await launchPanel(t, {
    KEEPALIVE_ENABLED: '1', KEEPALIVE_URL: `http://127.0.0.1:${sink.port}`,
    KEEPALIVE_HUMANIZER: 'full', KEEPALIVE_HUMANIZER_SEED: 'humanizer-pause'
  });
  const cookie = await login(panel.port);
  await eventually(async () => sink.hits.length > 0 && (await snapshot(panel.port, cookie)).in_flight > 0, 'pending session request');
  const paused = await request(panel.port, 'POST', '/api/keepalive', { json: { enabled: false }, headers: { cookie } });
  assert.equal(paused.status, 200);
  await eventually(async () => (await snapshot(panel.port, cookie)).in_flight === 0, 'session aborted');
  await delay(300);
  const stoppedAt = sink.hits.length;
  await delay(500);
  assert.equal(sink.hits.length, stoppedAt, 'no new requests while paused');
  const resumed = await request(panel.port, 'POST', '/api/keepalive', { json: { enabled: true }, headers: { cookie } });
  assert.equal(resumed.status, 200);
  await eventually(() => sink.hits.length > stoppedAt, 'new session after resume');
});

test('seeded RNG is deterministic across restarts', async (t) => {
  const firstUas = [];
  for (let run = 0; run < 2; run++) {
    const sink = await pingSink(t);
    const panel = await launchPanel(t, {
      KEEPALIVE_ENABLED: '1', KEEPALIVE_URL: `http://127.0.0.1:${sink.port}`,
      KEEPALIVE_HUMANIZER: 'full', KEEPALIVE_HUMANIZER_SEED: 'seed-det'
    });
    await eventually(() => sink.hits.length >= 1, 'first hit');
    firstUas.push(sink.hits[0].userAgent);
    await panel.stop();
  }
  assert.equal(firstUas[0], firstUas[1]);
});

test('full mode records health HTTP errors and ignores asset outcomes', async (t) => {
  const sink = await pingSink(t, { statusByPath: (p) => (p === '/health' ? 503 : 200) });
  const panel = await launchPanel(t, {
    KEEPALIVE_ENABLED: '1', KEEPALIVE_URL: `http://127.0.0.1:${sink.port}`,
    KEEPALIVE_HUMANIZER: 'full', KEEPALIVE_HUMANIZER_SEED: 'humanizer-503'
  });
  const cookie = await login(panel.port);
  const state = await eventually(async () => {
    const value = await snapshot(panel.port, cookie);
    return value.last_error === 'HTTP 503' ? value : false;
  }, 'health 503 recorded');
  assert.equal(state.last_success_at, 'never');
  assert.ok(sink.hits.some((h) => h.path !== '/health' && h.userAgent === sink.hits[0].userAgent));
});

test('invalid humanizer mode falls back to full', async (t) => {
  const sink = await pingSink(t);
  const panel = await launchPanel(t, {
    KEEPALIVE_ENABLED: '1', KEEPALIVE_URL: `http://127.0.0.1:${sink.port}`,
    KEEPALIVE_HUMANIZER: 'bogus', KEEPALIVE_HUMANIZER_SEED: 'humanizer-bogus'
  });
  const cookie = await login(panel.port);
  assert.equal((await snapshot(panel.port, cookie)).humanizer_mode, 'full');
  await eventually(() => sink.hits.length >= 1, 'ping with fallback mode');
});
