'use strict';

// Loopback tests for the observable-fingerprint hardening: configurable paths,
// minimal production health, generic 404/errors, no CORS/ETag/brand leaks and
// redacted WebSocket close reasons. Every test starts the real server.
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

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function request(port, method, route, { json, body, headers = {} } = {}) {
  if (json !== undefined) {
    body = Buffer.from(JSON.stringify(json));
    headers = { ...headers, 'content-type': 'application/json', 'content-length': body.length };
  } else if (body) {
    headers = { ...headers, 'content-length': body.length };
    if (!headers['content-type']) headers['content-type'] = 'application/octet-stream';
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
    req.end(body || undefined);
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-fp-test-'));
  const dbPath = path.join(dir, 'db.json');
  const passwordHash = crypto.createHash('sha256').update('fixtureMAHAN_PANEL_NODE_WS_SALT_v2').digest('hex');
  fs.writeFileSync(dbPath, JSON.stringify({
    admin: { username: 'fixture', password_hash: passwordHash },
    users: [{ id: 'u1', remark: 'fixture', uuid: UUID, sub_id: 'fixture-sub', is_active: 1, traffic_limit: 0, connection_limit: 0 }]
  }));
  const port = await freePort();
  const child = spawn(process.execPath, [
    '--require', path.join(__dirname, 'helpers/loopback.js'),
    path.join(ROOT, 'server.js')
  ], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), DB_PATH: dbPath, NODE_OPTIONS: '', MEMORY_GUARD: '0', DECOY_ENABLED: '0',
      STREAM_ENABLED: '0', KEEPALIVE_ENABLED: '0', LOG_SENSITIVE_DETAILS: '0',
      PUBLIC_HEALTH_MINIMAL: '', WS_CLOSE_REASON_DETAIL: '', UPLINK_CORS: '', NODE_ENV: '',
      ...overrides
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs = (logs + chunk).slice(-50000); });
  child.stderr.on('data', (chunk) => { logs = (logs + chunk).slice(-50000); });
  t.after(async () => {
    await stop(child);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`panel exited: ${logs}`);
    try {
      if ((await request(port, 'GET', '/health')).status === 200) return { port, logs: () => logs };
    } catch (_) {}
    await delay(50);
  }
  throw new Error(`panel did not start: ${logs}`);
}

function vlessWsPacket(targetPort, host, payload) {
  const name = Buffer.from(host);
  const p = Buffer.alloc(2);
  p.writeUInt16BE(targetPort);
  return Buffer.concat([Buffer.from([0]), Buffer.from(UUID, 'hex'), Buffer.from([0, 1]), p,
    Buffer.from([2, name.length]), name, payload]);
}

async function login(port) {
  const res = await request(port, 'POST', '/api/login', { json: { username: 'fixture', password: 'fixture' } });
  assert.equal(res.status, 200);
  return res.headers['set-cookie'][0].split(';')[0];
}

test('production defaults harden the anonymous surface without a flag', async (t) => {
  const panel = await launchPanel(t, { NODE_ENV: 'production' });

  // Health: minimal anonymous body, detailed after login, version not exposed.
  assert.equal((await request(panel.port, 'GET', '/health')).body.toString(), 'ok\n');
  assert.equal((await request(panel.port, 'GET', '/healthz')).body.toString(), 'ok\n');
  assert.deepEqual(JSON.parse((await request(panel.port, 'GET', '/api/health')).body), { ok: true });

  // 404s are compact plain text, identical for unknown routes and the app shell.
  for (const route of ['/does-not-exist', '/dashboard.html', '/favicon.ico', '/robots.txt', '/api/nope']) {
    const res = await request(panel.port, 'GET', route);
    assert.equal(res.status, 404, route);
    assert.equal(res.body.toString(), 'Not Found', route);
    assert.equal(res.headers['x-powered-by'], undefined, route);
    assert.equal(res.headers.etag, undefined, route);
    assert.match(res.headers['content-type'], /text\/plain/, route);
  }

  // Malformed JSON does not return Express' HTML error page or a stack trace.
  const bad = await request(panel.port, 'POST', '/api/login', {
    body: Buffer.from('{"username":'), headers: { 'content-type': 'application/json' }
  });
  assert.equal(bad.status, 400);
  assert.deepEqual(JSON.parse(bad.body), { error: 'Bad request' });
  assert.ok(!bad.body.toString().includes('SyntaxError'));

  // Anonymous shell pages carry no product or vendor branding.
  const root = await request(panel.port, 'GET', '/');
  assert.equal(root.status, 200);
  assert.equal(root.headers.etag, undefined);
  const html = root.body.toString();
  for (const marker of ['Mahan', 'MAHAN', 'fonts.googleapis.com', 'github.com/MahanMmZ88']) {
    assert.ok(!html.includes(marker), `login page leaked ${marker}`);
  }

  // Authenticated dashboard is reachable and still functional.
  const cookie = await login(panel.port);
  const dashboard = await request(panel.port, 'GET', '/panel', { headers: { cookie } });
  assert.equal(dashboard.status, 200);
  assert.ok(!dashboard.body.toString().includes('Mahan'));
  assert.ok(!dashboard.body.toString().includes('cdn-cgi/challenge-platform'));

  // The generated transport links still point at the default paths.
  const sub = await request(panel.port, 'GET', '/sub/fixture-sub?raw=1');
  const links = Buffer.from(sub.body.toString(), 'base64').toString().split('\n');
  const ws = new URL(links.find((link) => new URL(link).searchParams.get('type') === 'ws'));
  const xhttp = new URL(links.find((link) => new URL(link).searchParams.get('type') === 'xhttp'));
  assert.equal(ws.searchParams.get('path'), '/ws');
  assert.equal(xhttp.searchParams.get('path'), '/sync');
});

test('transport paths, CORS and WebSocket close reasons are configurable', async (t) => {
  const panel = await launchPanel(t, {
    NODE_ENV: 'production',
    WS_PATH: '/media/stream',
    UPLINK_PATH: '/content/sync',
    UPLINK_CORS: '0'
  });

  // Old default paths are no longer accepted for websocket upgrades.
  const rejected = new WebSocket(`ws://127.0.0.1:${panel.port}/ws`);
  const rejection = await new Promise((resolve) => {
    rejected.on('unexpected-response', (req, res) => resolve(res.statusCode));
    rejected.on('error', () => {});
    rejected.on('open', () => resolve('open'));
  });
  assert.equal(rejection, 404);

  // XHTTP responses do not advertise CORS by default.
  const options = await request(panel.port, 'OPTIONS', '/content/sync/abc');
  assert.equal(options.status, 204);
  assert.equal(options.headers['access-control-allow-origin'], undefined);
  assert.equal(options.headers['access-control-allow-methods'], undefined);
  assert.equal(options.headers['x-accel-buffering'], 'no');

  // Subscription links follow the configured paths.
  const sub = await request(panel.port, 'GET', '/sub/fixture-sub?raw=1');
  const links = Buffer.from(sub.body.toString(), 'base64').toString().split('\n');
  const ws = new URL(links.find((link) => new URL(link).searchParams.get('type') === 'ws'));
  const xhttp = new URL(links.find((link) => new URL(link).searchParams.get('type') === 'xhttp'));
  assert.equal(ws.searchParams.get('path'), '/media/stream');
  assert.equal(xhttp.searchParams.get('path'), '/content/sync');

  // A real WS session on the custom path still tunnels data end-to-end.
  const echo = net.createServer((socket) => socket.pipe(socket));
  echo.listen(0, '127.0.0.1');
  await once(echo, 'listening');
  t.after(() => echo.close());
  const targetPort = echo.address().port;
  const wsClient = new WebSocket(`ws://127.0.0.1:${panel.port}/media/stream`);
  t.after(() => wsClient.terminate());
  await once(wsClient, 'open');
  const payload = Buffer.from('path-check');
  const received = new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    wsClient.on('message', (chunk) => {
      data = Buffer.concat([data, Buffer.from(chunk)]);
      if (data.length >= payload.length + 2) resolve(data);
    });
    wsClient.on('error', reject);
  });
  wsClient.send(vlessWsPacket(targetPort, 'target.test', payload));
  assert.deepEqual(await received, Buffer.concat([Buffer.from([0, 0]), payload]));

  // Production WS close frames carry the code but not an identifying reason.
  const invalid = new WebSocket(`ws://127.0.0.1:${panel.port}/media/stream`);
  invalid.on('error', () => {});
  await once(invalid, 'open');
  const closed = new Promise((resolve) => invalid.on('close', (code, reason) => resolve({ code, reason: String(reason) })));
  invalid.send(Buffer.alloc(19));
  const result = await closed;
  assert.equal(result.code, 1008);
  assert.equal(result.reason, '');

  // The dashboard receives the configured paths through the authenticated API.
  const cookie = await login(panel.port);
  const stats = JSON.parse((await request(panel.port, 'GET', '/api/stats', { headers: { cookie } })).body);
  assert.equal(stats.ws_path, '/media/stream');
  assert.equal(stats.xhttp_path, '/content/sync');
});

test('legacy behavior remains available through explicit opt-in flags', async (t) => {
  const panel = await launchPanel(t, {
    NODE_ENV: 'production',
    PUBLIC_HEALTH_MINIMAL: '0',
    UPLINK_CORS: '1',
    WS_CLOSE_REASON_DETAIL: '1'
  });
  assert.match((await request(panel.port, 'GET', '/health')).body.toString(), /stable-r1/);
  const options = await request(panel.port, 'OPTIONS', '/sync/abc');
  assert.equal(options.headers['access-control-allow-origin'], '*');
  const ws = new WebSocket(`ws://127.0.0.1:${panel.port}/ws`);
  ws.on('error', () => {});
  await once(ws, 'open');
  const closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve(String(reason))));
  ws.send(Buffer.alloc(19));
  assert.equal(await closed, 'bad client request');
});
