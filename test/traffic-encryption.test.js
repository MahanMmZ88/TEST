'use strict';

// Level-3 traffic encryption tests:
// - BLAKE3 (derive_key mode used by Shadowsocks 2022) against known vectors
//   generated independently with Python's blake3 package.
// - Shadowsocks 2022 end-to-end (TCP + UDP) through the panel listener,
//   including wrong-PSK and replay rejection.
// - REALITY auto-generated key/shortId material.
// - Built-in TLS termination (HTTPS + HSTS) when cert/key envs are set.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const dgram = require('node:dgram');
const os = require('node:os');
const path = require('node:path');
const bridge = require(path.join(__dirname, '..', 'scripts/reality-bridge.js'));

const ROOT = path.join(__dirname, '..');
const UUID = '11111111111111111111111111111111';
const USER_ID = 'fixture-user';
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

function httpRequest(port, method, route, body, headers = {}, useHttps = false) {
  const mod = useHttps ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request({
      host: '127.0.0.1', port, path: route, method, headers,
      rejectUnauthorized: false
    }, (res) => {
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-encryption-test-'));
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
  const useHttps = Boolean(overrides.TLS_CERT_PATH && overrides.TLS_KEY_PATH);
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
    try { return (await httpRequest(port, 'GET', '/health', null, {}, useHttps)).status === 200; } catch (_) { return false; }
  }, 'panel startup');
  return { port, child, logs: () => logs, dir, useHttps };
}

async function login(port, useHttps = false) {
  const body = Buffer.from(JSON.stringify({ username: 'fixture', password: 'fixture' }));
  const res = await httpRequest(port, 'POST', '/api/login', body, {
    'content-type': 'application/json', 'content-length': body.length
  }, useHttps);
  assert.equal(res.status, 200);
  return res.headers['set-cookie'][0].split(';')[0];
}

async function apiJson(port, route, cookie, useHttps = false) {
  const res = await httpRequest(port, 'GET', route, null, { cookie }, useHttps);
  assert.equal(res.status, 200, `GET ${route} -> ${res.status}: ${res.body.toString()}`);
  return JSON.parse(res.body.toString());
}

// ---------- BLAKE3 (single chunk) reference implementation for tests ----------
// Written independently from the server's copy; both are anchored to the
// hard-coded vectors below (generated with Python's blake3 package).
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

function ssTcpSendChunks(socket, key, counter, payload) {
  const parts = [];
  for (let off = 0; off < payload.length; off += 65535) {
    const chunk = payload.subarray(off, Math.min(payload.length, off + 65535));
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(chunk.length);
    parts.push(ssSeal(key, counter++, lenBuf), ssSeal(key, counter++, chunk));
  }
  if (parts.length) socket.write(Buffer.concat(parts));
  return counter;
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

async function udpEchoTarget(t) {
  const socket = dgram.createSocket('udp4');
  socket.on('message', (msg, rinfo) => socket.send(msg, rinfo.port, rinfo.address));
  socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');
  t.after(() => { try { socket.close(); } catch (_) {} });
  return socket.address().port;
}

function pattern(size) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 31 + 7) % 251;
  return buf;
}

test('BLAKE3 vectors match independent Python-generated values', () => {
  const hex = (buf) => buf.toString('hex');
  assert.equal(hex(b3SingleChunk(Buffer.alloc(0), B3_IV, 0)),
    'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262');
  assert.equal(hex(b3SingleChunk(Buffer.from('abc'), B3_IV, 0)),
    '6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85');
  assert.equal(hex(ssDeriveKey(Buffer.alloc(64))),
    '9003225aaedfad3071636bc1d95aeb39482cc501a1b68e062c142f072be60537');
  assert.equal(hex(ssDeriveKey(Buffer.from([...Array(64).keys()]))),
    '374fca03e4dae7f998fd7e59c1edfcc8e3197f4db1c19ca1671be3b66a92ddda');
  assert.equal(hex(ssDeriveKey(Buffer.concat([Buffer.alloc(32), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])]))),
    '3c877548282903a6deae5050d9dbdbd0bf6fc16bba8e36c94356094a248272d2');
});

test('REALITY auto-generates keypair and shortId when env omits them', () => {
  const base = {
    REALITY_ENABLED: '1', REALITY_PORT: '8443', REALITY_PUBLIC_PORT: '443',
    REALITY_PUBLIC_HOST: 'edge.example.com', REALITY_SNI: 'cover.example.com',
    REALITY_ACK_DIRECT_SOURCE_IP: '1', XRAY_BIN: '/opt/xray'
  };
  const config = bridge.readConfig(base, 3000);
  assert.match(config.shortId, /^[0-9a-f]{16}$/);
  assert.equal(config.shortIdAuto, true);
  assert.equal(config.privateKeyAuto, true);
  assert.match(config.publicKey, /^[A-Za-z0-9_-]{43}$/);
  const link = bridge.makeLink(config, { uuid: UUID, remark: 'auto' });
  const url = new URL(link);
  assert.equal(url.searchParams.get('pbk'), config.publicKey);
  assert.equal(url.searchParams.get('sid'), config.shortId);
  assert.equal(link.includes(config.privateKey), false);
  // Malformed explicit material still fails closed.
  assert.throws(() => bridge.readConfig({ ...base, REALITY_SHORT_ID: 'zz' }, 3000),
    (err) => err.code === 'invalid_short_id');
  assert.throws(() => bridge.readConfig({ ...base, REALITY_PRIVATE_KEY: 'bad' }, 3000),
    (err) => err.code === 'invalid_private_key');
});

test('SS2022 TCP tunnels payloads intact and rejects replay/wrong PSK', { timeout: 40000 }, async (t) => {
  const ssPort = await freePort();
  const panel = await launchPanel(t, { SS2022_PORT: String(ssPort) });
  const target = await echoTarget(t);
  const cookie = await login(panel.port);

  const cfg = await apiJson(panel.port, `/api/users/${USER_ID}/config/ss2022`, cookie);
  assert.equal(cfg.method, '2022-blake3-aes-256-gcm');
  assert.equal(cfg.port, ssPort);
  const psk = Buffer.from(cfg.password, 'base64');
  assert.equal(psk.length, 32);
  assert.ok(cfg.link.startsWith('ss://'));
  const userinfo = Buffer.from(cfg.link.slice(5).split('@')[0], 'base64url').toString();
  assert.equal(userinfo, `2022-blake3-aes-256-gcm:${cfg.password}`);

  const keepalive = await apiJson(panel.port, '/api/keepalive', cookie);
  assert.equal(keepalive.ss2022_ready, true);
  assert.equal(keepalive.ss2022_port, ssPort);
  assert.equal(keepalive.traffic_encrypted, true);
  assert.equal(keepalive.tls_terminated, false);

  // Small payload in the variable header + a large multi-chunk payload.
  const socket = net.connect(ssPort, '127.0.0.1');
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  await timeout(once(socket, 'connect'), 4000, 'SS2022 TCP connect');
  const head = pattern(1024);
  const { salt, key, flight, counter } = ssTcpFirstFlight(psk, 'target.test', target, head);
  const big = pattern(200 * 1024);
  const collected = ssTcpCollect(socket, psk, salt, head.length + big.length);
  socket.write(flight);
  ssTcpSendChunks(socket, key, counter, big);
  assert.deepEqual(await collected, Buffer.concat([head, big]));
  socket.destroy();

  // Replay: resending the identical first flight on a new socket must fail.
  const replaySocket = net.connect(ssPort, '127.0.0.1');
  replaySocket.on('error', () => {});
  t.after(() => replaySocket.destroy());
  await timeout(once(replaySocket, 'connect'), 4000, 'SS2022 replay connect');
  let replayBytes = 0;
  let replayClosed = false;
  replaySocket.on('data', (chunk) => { replayBytes += chunk.length; });
  replaySocket.once('close', () => { replayClosed = true; });
  replaySocket.write(flight);
  await eventually(() => replayClosed || replayBytes > 0, 'replay handled', 4000).catch(() => {});
  assert.equal(replayBytes, 0, 'replayed flight must not produce a response');
  replaySocket.destroy();

  // Wrong PSK: header cannot decrypt anywhere; server must close quietly.
  const wrongPsk = crypto.randomBytes(32);
  const bad = ssTcpFirstFlight(wrongPsk, 'target.test', target, Buffer.from('hello'));
  const badSocket = net.connect(ssPort, '127.0.0.1');
  badSocket.on('error', () => {});
  t.after(() => badSocket.destroy());
  await timeout(once(badSocket, 'connect'), 4000, 'SS2022 wrong-psk connect');
  let badBytes = 0;
  let badClosed = false;
  badSocket.on('data', (chunk) => { badBytes += chunk.length; });
  badSocket.once('close', () => { badClosed = true; });
  badSocket.write(bad.flight);
  await eventually(() => badClosed || badBytes > 0, 'wrong PSK handled', 4000).catch(() => {});
  assert.equal(badBytes, 0, 'wrong PSK must not produce a response');
  badSocket.destroy();
});

test('SS2022 UDP relays datagrams and drops replays', { timeout: 30000 }, async (t) => {
  const ssPort = await freePort();
  const panel = await launchPanel(t, { SS2022_PORT: String(ssPort) });
  const target = await udpEchoTarget(t);
  const cookie = await login(panel.port);
  const cfg = await apiJson(panel.port, `/api/users/${USER_ID}/config/ss2022`, cookie);
  const psk = Buffer.from(cfg.password, 'base64');

  const sessionId = crypto.randomBytes(8);
  let packetId = 0n;
  function buildPacket(payload) {
    const sep = Buffer.alloc(16);
    sessionId.copy(sep, 0);
    sep.writeBigUInt64BE(packetId, 8);
    const addr = ssAddrPart('slow-udp.test', target);
    const body = Buffer.concat([
      Buffer.from([0]),
      (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)), 0); return b; })(),
      Buffer.from([0, 0]),
      addr,
      payload
    ]);
    return Buffer.concat([
      ssAesEcb(psk, sep, true),
      ssSealRaw(ssSubkey(psk, sessionId), sep.subarray(4, 16), body)
    ]);
  }
  function parseReply(packet) {
    const sep = ssAesEcb(psk, packet.subarray(0, 16), false);
    const serverSessionId = sep.subarray(0, 8);
    const body = ssOpenRaw(ssSubkey(psk, serverSessionId), sep.subarray(4, 16), packet.subarray(16));
    assert.equal(body[0], 1);
    assert.ok(body.subarray(9, 17).equals(sessionId), 'reply maps client session');
    let off = 17;
    const paddingLen = body.readUInt16BE(off); off += 2 + paddingLen;
    assert.equal(body[off], 0x01);
    off += 1 + 4 + 2;
    return body.subarray(off);
  }

  const client = dgram.createSocket('udp4');
  client.on('error', () => {});
  t.after(() => { try { client.close(); } catch (_) {} });
  client.bind(0, '127.0.0.1');
  await once(client, 'listening');
  const replies = [];
  const waiters = [];
  client.on('message', (msg) => {
    if (waiters.length) waiters.shift()(msg);
    else replies.push(msg);
  });
  const nextReply = () => (replies.length
    ? Promise.resolve(replies.shift())
    : timeout(new Promise((resolve) => waiters.push(resolve)), 4000, 'SS2022 UDP reply'));

  const payload = Buffer.from('encrypted udp echo');
  const packet = buildPacket(payload);
  packetId += 1n;
  client.send(packet, ssPort, '127.0.0.1');
  assert.deepEqual(parseReply(await nextReply()), payload);

  // Same packet again (same packet ID): sliding window must drop it.
  client.send(packet, ssPort, '127.0.0.1');
  await delay(600);
  assert.equal(replies.length, 0, 'replayed UDP packet must not be answered');

  // A fresh packet ID in the same session still works.
  const payload2 = Buffer.from('second datagram');
  client.send(buildPacket(payload2), ssPort, '127.0.0.1');
  packetId += 1n;
  assert.deepEqual(parseReply(await nextReply()), payload2);
});

test('built-in TLS termination serves HTTPS with HSTS', { timeout: 40000 }, async (t) => {
  const probe = spawnSync('openssl', ['version'], { encoding: 'utf8' });
  if (probe.status !== 0) { t.skip('openssl unavailable'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-tls-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  const gen = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048',
    '-keyout', keyPath, '-out', certPath, '-days', '2', '-nodes', '-subj', '/CN=127.0.0.1'],
    { encoding: 'utf8' });
  assert.equal(gen.status, 0, gen.stderr);

  const ssPort = await freePort();
  const panel = await launchPanel(t, {
    TLS_CERT_PATH: certPath, TLS_KEY_PATH: keyPath, SS2022_PORT: String(ssPort)
  });
  const health = await httpRequest(panel.port, 'GET', '/health', null, {}, true);
  assert.equal(health.status, 200);
  assert.match(String(health.headers['strict-transport-security'] || ''), /max-age=31536000/);
  assert.match(String(health.headers['x-content-type-options'] || ''), /nosniff/);

  // Cipher preference must be the mainstream nginx-like order (the test
  // certificate is RSA, so only the RSA entries can be negotiated).
  const negotiated = await new Promise((resolve, reject) => {
    const req = https.get({ host: '127.0.0.1', port: panel.port, path: '/health', rejectUnauthorized: false, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' }, (res) => {
      res.resume();
      res.on('end', () => resolve(req.socket.getCipher().name));
    });
    req.on('error', reject);
  });
  assert.ok(
    ['ECDHE-RSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES256-GCM-SHA384', 'ECDHE-RSA-CHACHA20-POLY1305'].includes(negotiated),
    `unexpected negotiated cipher: ${negotiated}`);

  const cookie = await login(panel.port, true);
  const keepalive = await apiJson(panel.port, '/api/keepalive', cookie, true);
  assert.equal(keepalive.tls_terminated, true);
  assert.equal(keepalive.tls_seen, true);
  assert.equal(keepalive.traffic_encrypted, true);

  // Plain HTTP against the TLS port must not succeed.
  await assert.rejects(httpRequest(panel.port, 'GET', '/health', null, {}, false));
});
