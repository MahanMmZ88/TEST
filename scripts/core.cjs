'use strict';

// Sealed store format v1: gzip -> AES-256-GCM, per-file HKDF-SHA256 keys,
// AAD binds header + file id + plaintext SHA-256 (fail closed).
// Key candidates: secret file > APP_BUILD_KEY env > key-data.cjs shares.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const MAGIC = Buffer.from('RTSTORE1', 'ascii');
const VERSION = 1;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 8 + 1 + 1 + SALT_BYTES + IV_BYTES + TAG_BYTES + 8 + 32;
const MAX_PLAIN_BYTES = 16 * 1024 * 1024;
const MAX_CIPHERTEXT_BYTES = 32 * 1024 * 1024;

const FILES = [
  { id: 1, name: 'server.js' },
  { id: 2, name: 'package.json' },
  { id: 3, name: 'public/login.html' },
  { id: 4, name: 'public/dashboard.html' },
  { id: 5, name: 'test/cgroup-direct-stress.js' },
  { id: 6, name: 'test/cgroup-stream-stress.js' },
  { id: 7, name: 'test/cgroup-stress.js' },
  { id: 8, name: 'test/cgroup-udp-stress.js' },
  { id: 9, name: 'test/connection-lifecycle.test.js' },
  { id: 10, name: 'test/direct-config.test.js' },
  { id: 11, name: 'test/direct-dashboard.test.js' },
  { id: 12, name: 'test/direct-fail-closed.test.js' },
  { id: 13, name: 'test/enc-transports.test.js' },
  { id: 14, name: 'test/engine-direct-integration.js' },
  { id: 15, name: 'test/engine-integration.js' },
  { id: 16, name: 'test/entrypoint.test.js' },
  { id: 17, name: 'test/fingerprint-hardening.test.js' },
  { id: 18, name: 'test/helpers/block-event-loop.js' },
  { id: 19, name: 'test/helpers/controlled-clock.js' },
  { id: 20, name: 'test/helpers/loopback.js' },
  { id: 21, name: 'test/helpers/mock-memory-guard.js' },
  { id: 22, name: 'test/helpers/short-keepalive.js' },
  { id: 23, name: 'test/helpers/short-timeouts.js' },
  { id: 24, name: 'test/keepalive-humanizer.test.js' },
  { id: 25, name: 'test/memory-diagnostics.test.js' },
  { id: 26, name: 'test/memory-guard.test.js' },
  { id: 27, name: 'test/privacy-keepalive.test.js' },
  { id: 28, name: 'test/protected-release.test.js' },
  { id: 29, name: 'test/store-build.test.js' },
  { id: 30, name: 'test/store-deep.test.js' },
  { id: 31, name: 'test/stream-fairness.test.js' },
  { id: 32, name: 'test/traffic-encryption.test.js' },
  { id: 33, name: 'test/traffic-patterns.test.js' },
  { id: 34, name: 'test/transport-humanizer.test.js' },
  { id: 35, name: 'test/transports.test.js' },
  { id: 36, name: 'test/udp-stability.test.js' }
];

// --- HKDF-SHA256 (RFC 5869), implemented directly to avoid version quirks ---
function hkdfSha256(ikm, salt, info, length) {
  const prk = crypto.createHmac('sha256', salt).update(ikm).digest();
  const blocks = [];
  let previous = Buffer.alloc(0);
  let produced = 0;
  for (let counter = 1; produced < length; counter++) {
    previous = crypto.createHmac('sha256', prk)
      .update(previous).update(info).update(Buffer.from([counter])).digest();
    blocks.push(previous);
    produced += previous.length;
  }
  return Buffer.concat(blocks).subarray(0, length);
}

function deriveFileKey(master, salt, fileId) {
  return hkdfSha256(master, salt, Buffer.from(`RTSTORE1|file-${fileId}`, 'utf8'), 32);
}

function buildAad(fileId, salt, plainSha256) {
  return Buffer.concat([MAGIC, Buffer.from([VERSION, fileId]), salt, plainSha256]);
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest();
}

function encryptBuffer(master, fileId, plaintext) {
  if (!Buffer.isBuffer(master) || master.length !== 32) throw new Error('master key must be 32 bytes');
  if (!FILES.some((f) => f.id === fileId)) throw new Error(`unknown store file id: ${fileId}`);
  if (plaintext.length > MAX_PLAIN_BYTES) throw new Error('plaintext too large for store');

  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const plainSha = sha256(plaintext);
  const compressed = zlib.gzipSync(plaintext, { level: 9 });
  const key = deriveFileKey(master, salt, fileId);
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(buildAad(fileId, salt, plainSha));
    const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
    const header = Buffer.alloc(HEADER_BYTES);
    MAGIC.copy(header, 0);
    header.writeUInt8(VERSION, 8);
    header.writeUInt8(fileId, 9);
    salt.copy(header, 10);
    iv.copy(header, 10 + SALT_BYTES);
    cipher.getAuthTag().copy(header, 10 + SALT_BYTES + IV_BYTES);
    header.writeBigUInt64BE(BigInt(plaintext.length), 54);
    plainSha.copy(header, 62);
    return Buffer.concat([header, ciphertext]);
  } finally {
    key.fill(0);
    compressed.fill(0);
  }
}

function decryptBuffer(master, blob) {
  if (!Buffer.isBuffer(master) || master.length !== 32) throw new Error('master key must be 32 bytes');
  if (!Buffer.isBuffer(blob) || blob.length <= HEADER_BYTES || blob.length > HEADER_BYTES + MAX_CIPHERTEXT_BYTES) {
    throw new Error('invalid store blob size');
  }
  if (!blob.subarray(0, 8).equals(MAGIC)) throw new Error('invalid store blob magic');
  const version = blob.readUInt8(8);
  const fileId = blob.readUInt8(9);
  if (version !== VERSION || !FILES.some((f) => f.id === fileId)) {
    throw new Error('unsupported store blob version/file');
  }
  const salt = blob.subarray(10, 26);
  const iv = blob.subarray(26, 38);
  const tag = blob.subarray(38, 54);
  const plainLengthBig = blob.readBigUInt64BE(54);
  if (plainLengthBig > BigInt(MAX_PLAIN_BYTES)) throw new Error('store plaintext length exceeds limit');
  const plainLength = Number(plainLengthBig);
  const plainSha = blob.subarray(62, 94);

  const key = deriveFileKey(master, salt, fileId);
  let compressed;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(buildAad(fileId, salt, plainSha));
    decipher.setAuthTag(tag);
    try {
      // Nothing is released before final() verifies the GCM tag.
      compressed = Buffer.concat([decipher.update(blob.subarray(HEADER_BYTES)), decipher.final()]);
    } catch (_) {
      throw new Error('store authentication failed (wrong key or damaged/tampered blob)');
    }
  } finally {
    key.fill(0);
  }
  try {
    let plaintext;
    try {
      plaintext = zlib.gunzipSync(compressed, { maxOutputLength: plainLength || 1 });
    } catch (_) {
      throw new Error('store decompression failed');
    }
    if (plaintext.length !== plainLength) throw new Error('store integrity check failed (length)');
    const actualSha = sha256(plaintext);
    if (!crypto.timingSafeEqual(actualSha, plainSha)) {
      throw new Error('store integrity check failed (sha256)');
    }
    return { fileId, plaintext };
  } finally {
    compressed.fill(0);
  }
}

function parseHexKey(value, label) {
  const trimmed = String(value || '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new Error(`${label} must be exactly 64 hexadecimal characters (32 bytes)`);
  }
  return Buffer.from(trimmed, 'hex');
}

function tryParseHexKey(value) {
  const trimmed = String(value || '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) return null;
  return Buffer.from(trimmed, 'hex');
}

// Ordered, de-duplicated key candidates for auto resolution. Malformed
// secret-file/env values are skipped (see header comment). Callers own
// the returned Buffers and should zero them when done.
function masterKeyCandidates(options = {}) {
  const candidates = [];
  const seen = new Set();
  const push = (name, key) => {
    if (!key) return;
    const id = key.toString('hex');
    if (seen.has(id)) { key.fill(0); return; }
    seen.add(id);
    candidates.push({ name, key });
  };

  const secretFile = options.secretFile || '/run/secrets/app_build_key';
  try {
    if (secretFile && fs.existsSync(secretFile)) {
      push('secret-file', tryParseHexKey(fs.readFileSync(secretFile, 'utf8')));
    }
  } catch (_) {
    // Unreadable secret file: skip it, other candidates may still work.
  }

  const envName = options.envName || 'APP_BUILD_KEY';
  push(`env:${envName}`, tryParseHexKey(process.env[envName] || ''));

  try {
    const embedded = require(path.join(__dirname, 'key-data.cjs'));
    if (embedded && embedded.enabled) {
      const master = Buffer.alloc(32);
      for (const index of embedded.indices) {
        const share = Buffer.from(embedded.shares[index]);
        if (share.length !== 32) throw new Error('invalid embedded key share');
        for (let i = 0; i < 32; i++) master[i] ^= share[i];
      }
      push('embedded', master);
    }
  } catch (err) {
    if (err && err.code !== 'MODULE_NOT_FOUND' && !/invalid embedded key share/.test(err.message || '')) {
      // A broken embedded file should not mask a working secret candidate;
      // broken shares simply produce no embedded candidate.
    }
  }
  return candidates;
}

function zeroCandidates(candidates) {
  for (const candidate of candidates || []) {
    try { candidate.key.fill(0); } catch (_) {}
  }
}

// Try each candidate key until one authenticates. Returns the winning
// candidate name alongside the plaintext. Structural errors (bad magic,
// truncated, oversized) throw immediately without trying more keys.
function decryptBufferWithCandidates(candidates, blob) {
  if (!candidates || candidates.length === 0) {
    throw new Error(
      'no store key available: set APP_BUILD_KEY (64 hex chars) as a GitHub/host ' +
      'secret, or enable the embedded key. See OPERATIONS.md.'
    );
  }
  let lastError = null;
  for (const candidate of candidates) {
    try {
      const { fileId, plaintext } = decryptBuffer(candidate.key, blob);
      return { fileId, plaintext, keyName: candidate.name };
    } catch (err) {
      lastError = err;
      if (!/authentication failed/.test(err.message || '')) throw err;
    }
  }
  throw lastError || new Error('store authentication failed');
}

// Strict single-key resolution (first auto candidate). Kept for callers
// that need exactly one key (e.g. encrypt-sources self-tests). Auto
// runtime paths should prefer decryptBufferWithCandidates.
function resolveMasterKey(options = {}) {
  const candidates = masterKeyCandidates(options);
  if (candidates.length === 0) {
    throw new Error(
      'APP_BUILD_KEY is required: set the GitHub Actions secret APP_BUILD_KEY ' +
      '(64 hex chars) or provide it via the BuildKit secret mount. ' +
      'Embedded key is disabled (secret-only mode). See OPERATIONS.md.'
    );
  }
  const [first, ...rest] = candidates;
  zeroCandidates(rest);
  return first.key;
}

module.exports = {
  MAGIC, VERSION, HEADER_BYTES, FILES, MAX_PLAIN_BYTES,
  encryptBuffer, decryptBuffer, decryptBufferWithCandidates,
  masterKeyCandidates, zeroCandidates, resolveMasterKey, parseHexKey, sha256
};
