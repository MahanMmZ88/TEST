'use strict';

// SS2022-over-transport tests: the SS2022 AEAD engine (2022-blake3-aes-256-gcm)
// hosted on the panel port over WebSocket (/ssws) and XHTTP (/xhttp-ss) for
// deployments that cannot expose the raw 8388 listener. The client crypto
// below mirrors the TCP client in traffic-encryption.test.js.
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

const ROOT = path.join(__dirname, '..');
const UUID = '11111111111111111111111111111111';
const USER_ID = 'fixture-user';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pattern = (n) => Buffer.from({ length: n }, (_, i) => i % 251);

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-ss-transports-test-'));
  const dbPath = path.join(dir, 'db.json');
  const passwordHash = crypto.createHash('sha256').update('fixtureMAHAN_PANEL_NODE_WS_SALT_v2').digest('hex');
  fs.writeFileSync(dbPath, JSON.stringify({ admin: { username: 'fixture', password_hash: passwordHash }, users: [
    { id: USER_ID, remark: 'fixture', uuid: UUID, sub_id: 'fixture-sub', is_active: 1,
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
      REALITY_ENABLED: '0', KEEPALIVE_ENABLED: '0',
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

async function apiJson(port, route, cookie) {
  const res = await httpRequest(port, 'GET', route, null, { cookie });
  assert.equal(res.status, 200, `GET ${route} -> ${res.status}`);
  return JSON.parse(res.body.toString());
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

const B3_IV = [0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A, 0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19];
const B3_PERM = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
function b3Rotr(x, n) { return ((x >>> n) | (x << (32 - n))) >>> 0; }
function b3G(s, a, b, c, d, mx, my) {
  s[a] = (s[a] + s[b] + mx) >>> 0; s[d] = b3Rotr(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = b3Rotr(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b] + my) >>> 0; s[d] = b3Rotr(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = b3Rotr(s[b] ^ s[c], 7);
}
function b3Round(s, m) {
  b3G(s, 0, 4, 8, 12, m[0], m[1]); b3G(s, 1, 5, 9, 13, m[2], m[3]);
  b3G(s, 2, 6, 10, 14, m[4], m[5]); b3G(s, 3, 7, 11, 15, m[6], m[7]);
  b3G(s, 0, 5, 10, 15, m[8], m[9]); b3G(s, 1, 6, 11, 12, m[10], m[11]);
  b3G(s, 2, 7, 8, 13, m[12], m[13]); b3G(s, 3, 4, 9, 14, m[14], m[15]);
}
function b3Compress(cv, blockWords, blockLen, flags) {
  const s = [...cv, B3_IV[0], B3_IV[1], B3_IV[2], B3_IV[3], 0, 0, blockLen, flags];
  let m = blockWords;
  for (let r = 0; r < 7; r++) { b3Round(s, m); if (r < 6) m = B3_PERM.map((i) => m[i]); }
  const out = new Array(16);
  for (let i = 0; i < 8; i++) { out[i] = (s[i] ^ s[i + 8]) >>> 0; out[i + 8] = (s[i + 8] ^ cv[i]) >>> 0; }
  return out;
}
function b3SingleChunk(data, keyWords, baseFlags) {
  let cv = [...keyWords];
  let state = null;
  const blocks = Math.max(1, Math.ceil(data.length / 64));
  for (let b = 0; b < blocks; b++) {
    const slice = data.subarray(b * 64, Math.min(data.length, (b + 1) * 64));
    const padded = Buffer.alloc(64);
    slice.copy(padded);
    const words = [];
    for (let i = 0; i < 16; i++) words.push(padded.readUInt32LE(i * 4));
    let flags = baseFlags;
    if (b === 0) flags |= 1;
    if (b === blocks - 1) flags |= 2 | 8;
    state = b3Compress(cv, words, slice.length, flags);
    if (b < blocks - 1) cv = state.slice(0, 8);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) out.writeUInt32LE(state[i], i * 4);
  return out;
}
function b3KeyWords(keyBuf) {
  const words = [];
  for (let i = 0; i < 8; i++) words.push(keyBuf.readUInt32LE(i * 4));
  return words;
}
let b3ContextWords = null;
function ssDeriveKey(material) {
  if (!b3ContextWords) {
    b3ContextWords = b3KeyWords(b3SingleChunk(Buffer.from('shadowsocks 2022 session subkey', 'utf8'), B3_IV, 32));
  }
  return b3SingleChunk(material, b3ContextWords, 64);
}

// ---------- Shadowsocks 2022 test client ----------
function ssNonce(counter) {
  const nonce = Buffer.alloc(12);
  nonce.writeUInt32LE(counter >>> 0, 0);
  nonce.writeUInt32LE(Math.floor(counter / 4294967296) >>> 0, 4);
  return nonce;
}
function ssSealRaw(key, nonce, plaintext) {
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}
function ssOpenRaw(key, nonce, ciphertext) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  return Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
}
const ssSeal = (key, counter, pt) => ssSealRaw(key, ssNonce(counter), pt);
const ssOpen = (key, counter, ct) => ssOpenRaw(key, ssNonce(counter), ct);
const ssSubkey = (psk, salt) => ssDeriveKey(Buffer.concat([psk, salt]));
function ssAesEcb(key, block, encrypt) {
  const cipher = encrypt
    ? crypto.createCipheriv('aes-256-ecb', key, null)
    : crypto.createDecipheriv('aes-256-ecb', key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
}
function ssAddrPart(host, port) {
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port);
  const family = net.isIP(host);
  if (family === 4) return Buffer.concat([Buffer.from([0x01, ...host.split('.').map(Number)]), portBuf]);
  const name = Buffer.from(host, 'utf8');
  return Buffer.concat([Buffer.from([0x02, name.length]), name, portBuf]);
}

// Builds salt||fixed||variable exactly as one flight; payload chunks follow.
function ssTcpFirstFlight(psk, targetHost, targetPort, initialPayload) {
  const salt = crypto.randomBytes(32);
  const key = ssSubkey(psk, salt);
  const padding = crypto.randomBytes(16);
  const addr = ssAddrPart(targetHost, targetPort);
  const paddingLen = Buffer.alloc(2);
  paddingLen.writeUInt16BE(padding.length);
  const varPlain = Buffer.concat([addr, paddingLen, padding, initialPayload]);
  const fixed = Buffer.alloc(11);
  fixed[0] = 0;
  fixed.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)), 1);
  fixed.writeUInt16BE(varPlain.length, 9);
  const flight = Buffer.concat([salt, ssSeal(key, 0, fixed), ssSeal(key, 1, varPlain)]);
  return { salt, key, flight, counter: 2 };
}


// Decrypts a response stream until `expected` payload bytes are assembled.
function ssTcpCollect(socket, psk, clientSalt, expected) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let stage = 'salt';
    let respKey = null, counter = 0, lengths = [];
    const out = [];
    let received = 0;
    const timer = setTimeout(() => reject(new Error(`ss2022 collect timeout at ${received}/${expected}`)), 10000);
    socket.on('data', (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      try {
        for (;;) {
          if (stage === 'salt') {
            if (buffer.length < 32) break;
            const salt = buffer.subarray(0, 32);
            respKey = ssSubkey(psk, salt);
            buffer = Buffer.from(buffer.subarray(32));
            stage = 'header';
          } else if (stage === 'header') {
            if (buffer.length < 43 + 16) break;
            const header = ssOpen(respKey, counter++, buffer.subarray(0, 43 + 16));
            assert.equal(header[0], 1);
            assert.ok(header.subarray(9, 41).equals(clientSalt), 'response echoes request salt');
            lengths.push(header.readUInt16BE(41));
            buffer = Buffer.from(buffer.subarray(43 + 16));
            stage = 'payload';
          } else if (stage === 'length') {
            if (buffer.length < 18) break;
            const plain = ssOpen(respKey, counter++, buffer.subarray(0, 18));
            lengths.push(plain.readUInt16BE(0));
            buffer = Buffer.from(buffer.subarray(18));
            stage = 'payload';
          } else {
            const len = lengths[0];
            if (!Number.isInteger(len) || buffer.length < len + 16) break;
            lengths.shift();
            const plain = ssOpen(respKey, counter++, buffer.subarray(0, len + 16));
            out.push(plain);
            received += plain.length;
            buffer = Buffer.from(buffer.subarray(len + 16));
            stage = 'length';
            if (received >= expected) {
              clearTimeout(timer);
              resolve(Buffer.concat(out));
              return;
            }
          }
        }
      } catch (err) {
        clearTimeout(timer);
        reject(err);
      }
    });
    socket.once('error', (err) => { clearTimeout(timer); reject(err); });
    socket.once('close', () => { clearTimeout(timer); reject(new Error(`ss2022 socket closed at ${received}/${expected}`)); });
  });
}

function ssChunkBytes(key, counter, payload) {
  const parts = [];
  for (let off = 0; off < payload.length; off += 65535) {
    const chunk = payload.subarray(off, Math.min(payload.length, off + 65535));
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(chunk.length);
    parts.push(ssSeal(key, counter++, lenBuf), ssSeal(key, counter++, chunk));
  }
  return Buffer.concat(parts);
}

async function ssOverWs(t, panelPort, psk, targetPort, head, big) {
  const ws = new WebSocket(`ws://127.0.0.1:${panelPort}/ssws`, { perMessageDeflate: false });
  ws.on('error', () => {});
  t.after(() => { try { ws.terminate(); } catch (_) {} });
  await timeout(once(ws, 'open'), 4000, 'SS-over-WS open');
  const pt = new PassThrough();
  ws.on('message', (data) => pt.write(Buffer.from(data)));
  ws.on('close', () => pt.destroy());
  const { salt, key, flight, counter } = ssTcpFirstFlight(psk, 'target.test', targetPort, head);
  const collected = ssTcpCollect(pt, psk, salt, head.length + big.length);
  collected.catch(() => {});
  // Split the first flight across two WS messages: stream reassembly must hold.
  ws.send(flight.subarray(0, 20));
  await delay(30);
  ws.send(flight.subarray(20));
  let c = counter;
  for (let off = 0; off < big.length; off += 65535) {
    const chunk = big.subarray(off, Math.min(big.length, off + 65535));
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(chunk.length);
    ws.send(Buffer.concat([ssSeal(key, c++, lenBuf), ssSeal(key, c++, chunk)]));
  }
  return collected;
}

async function ssOverXhttp(t, panelPort, psk, targetPort, head, big) {
  const sid = `ssxhttp-${crypto.randomBytes(4).toString('hex')}`;
  const pt = new PassThrough();
  const res = await timeout(new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: panelPort, path: `/xhttp-ss/${sid}` }, resolve);
    req.on('error', reject);
  }), 5000, 'XHTTP downlink headers');
  assert.equal(res.statusCode, 200);
  t.after(() => { try { res.destroy(); } catch (_) {} });
  res.on('error', () => {});
  res.on('data', (chunk) => pt.write(chunk));
  res.on('close', () => pt.destroy());
  const { salt, key, flight, counter } = ssTcpFirstFlight(psk, 'target.test', targetPort, head);
  const collected = ssTcpCollect(pt, psk, salt, head.length + big.length);
  collected.catch(() => {});
  assert.equal((await httpRequest(panelPort, 'POST', `/xhttp-ss/${sid}/0`, flight.subarray(0, 25))).status, 200);
  const rest = Buffer.concat([flight.subarray(25), ssChunkBytes(key, counter, big)]);
  assert.equal((await httpRequest(panelPort, 'POST', `/xhttp-ss/${sid}/1`, rest)).status, 200);
  return collected;
}

test('SS2022 runs over WS and XHTTP on the panel port', { timeout: 60000 }, async (t) => {
  const ssPort = await freePort();
  const panel = await launchPanel(t, { SS2022_PORT: String(ssPort) });
  const target = await echoTarget(t);
  const cookie = await login(panel.port);

  const cfg = await apiJson(panel.port, `/api/users/${USER_ID}/config/ss2022`, cookie);
  const psk = Buffer.from(cfg.password, 'base64');
  assert.equal(psk.length, 32);

  const transportsCfg = await apiJson(panel.port, `/api/users/${USER_ID}/config/ss2022-transports`, cookie);
  assert.equal(transportsCfg.method, '2022-blake3-aes-256-gcm');
  assert.equal(transportsCfg.password, cfg.password);
  assert.equal(transportsCfg.ws.protocol, 'shadowsocks');
  assert.equal(transportsCfg.ws.streamSettings.network, 'ws');
  assert.equal(transportsCfg.ws.streamSettings.wsSettings.path, '/ssws');
  assert.equal(transportsCfg.ws.settings.servers[0].port, panel.port);
  assert.equal(transportsCfg.ws.settings.servers[0].method, '2022-blake3-aes-256-gcm');
  assert.equal(transportsCfg.xhttp.protocol, 'shadowsocks');
  assert.equal(transportsCfg.xhttp.streamSettings.network, 'xhttp');
  assert.equal(transportsCfg.xhttp.streamSettings.xhttpSettings.path, '/xhttp-ss');
  assert.equal(transportsCfg.xhttp.streamSettings.xhttpSettings.mode, 'packet-up');
  assert.equal(transportsCfg.xhttp.settings.servers[0].port, panel.port);

  // Full Xray configs are what v2rayNG-style clients import as custom
  // configs from the clipboard (a bare outbound fragment is rejected).
  assert.equal(transportsCfg.wsConfig.outbounds[0].protocol, 'shadowsocks');
  assert.equal(transportsCfg.wsConfig.outbounds[0].streamSettings.network, 'ws');
  assert.equal(transportsCfg.wsConfig.outbounds[0].settings.servers[0].port, panel.port);
  assert.ok(Array.isArray(transportsCfg.wsConfig.inbounds) && transportsCfg.wsConfig.inbounds.length >= 1);
  assert.equal(transportsCfg.xhttpConfig.outbounds[0].streamSettings.network, 'xhttp');
  assert.equal(transportsCfg.xhttpConfig.outbounds[0].settings.servers[0].port, panel.port);
  // sing-box variant (Hiddify / NekoBox) for the WS transport.
  assert.equal(transportsCfg.wsSingbox.type, 'shadowsocks');
  assert.equal(transportsCfg.wsSingbox.method, '2022-blake3-aes-256-gcm');
  assert.equal(transportsCfg.wsSingbox.server_port, panel.port);
  assert.equal(transportsCfg.wsSingbox.password, transportsCfg.password);
  assert.equal(transportsCfg.wsSingbox.transport.type, 'ws');
  assert.equal(transportsCfg.wsSingbox.transport.path, '/ssws');

  const keepalive = await apiJson(panel.port, '/api/keepalive', cookie);
  assert.equal(keepalive.ss_over_transports, true);
  assert.equal(keepalive.ss_ws_path, '/ssws');
  assert.equal(keepalive.ss_xhttp_path, '/xhttp-ss');

  const head = pattern(1024);
  const big = pattern(200 * 1024);
  assert.deepEqual(await ssOverWs(t, panel.port, psk, target, head, big), Buffer.concat([head, big]));
  assert.deepEqual(await ssOverXhttp(t, panel.port, psk, target, head, big), Buffer.concat([head, big]));
});

test('SS-over-WS quietly rejects a wrong PSK', { timeout: 30000 }, async (t) => {
  const panel = await launchPanel(t, {});
  const target = await echoTarget(t);
  const ws = new WebSocket(`ws://127.0.0.1:${panel.port}/ssws`, { perMessageDeflate: false });
  ws.on('error', () => {});
  t.after(() => { try { ws.terminate(); } catch (_) {} });
  await timeout(once(ws, 'open'), 4000, 'SS-over-WS open (bad PSK)');
  let received = 0;
  ws.on('message', (data) => { received += data.length; });
  const closed = new Promise((resolve) => ws.once('close', () => resolve(true)));
  const { flight } = ssTcpFirstFlight(crypto.randomBytes(32), 'target.test', target, Buffer.from('probe'));
  ws.send(flight);
  const wasClosed = await Promise.race([closed, delay(4000).then(() => false)]);
  assert.equal(wasClosed, true);
  assert.equal(received, 0);
});
