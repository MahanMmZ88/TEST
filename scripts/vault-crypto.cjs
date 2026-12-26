'use strict';

// Vault format v1 for server.js / package.json at rest in git.
//
// Layers per file:
//   plaintext -> gzip(level 9) -> AES-256-GCM (random 96-bit IV, 128-bit tag)
// File keys are never the master key directly: each file key is derived
// from the master key with HKDF-SHA256 (RFC 5869) using a random per-file
// salt and a per-file info string. The GCM AAD binds magic + version +
// file id + salt + SHA-256(plaintext), so blobs cannot be swapped between
// files or have their headers edited. Ciphertext is only released after
// the GCM tag verifies, the gunzip output length matches, and SHA-256
// matches (fail closed).
//
// Header (94 bytes, all binary - no readable strings):
//   0..8    MAGIC 'PMVAULT1'
//   8       version (u8)
//   9       file id (u8)         1 = server.js, 2 = package.json
//   10..26  salt (16 bytes, random per encryption)
//   26..38  IV (12 bytes, random per encryption)
//   38..54  GCM tag (16 bytes)
//   54..62  plaintext length (u64 BE)
//   62..94  SHA-256(plaintext)
//   94..    ciphertext (gzip(plaintext))
//
// Key candidates ("auto" resolution, used by bootstrap/hooks):
//   1. BuildKit secret file (default /run/secrets/app_build_key), if present
//   2. Environment variable APP_BUILD_KEY, if set to valid 64-hex
//   3. Built-in XOR shares (scripts/vault-embedded-key.cjs), if enabled
// Decryption tries candidates in order until one authenticates the blob.
// This makes every host work with zero configuration (candidate 3, the
// shipped default) while still allowing a GitHub Actions secret or host
// env var to take over. In secret-only mode candidate 3 is disabled by
// generation (enabled:false), so only the real secret can decrypt.
// Malformed (non-64-hex) secret/env values are skipped as candidates
// rather than aborting the whole boot - a stale env var on some host
// must not take the app down when a working embedded key exists.
// NOTE: candidate 3 is obfuscation only - anyone who can run the app or
// builder can recover the plaintext. See VAULT-README.md.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const MAGIC = Buffer.from('PMVAULT1', 'ascii');
const VERSION = 1;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 8 + 1 + 1 + SALT_BYTES + IV_BYTES + TAG_BYTES + 8 + 32;
const MAX_PLAIN_BYTES = 16 * 1024 * 1024;
const MAX_CIPHERTEXT_BYTES = 32 * 1024 * 1024;

const FILES = [
  { id: 1, name: 'server.js' },
  { id: 2, name: 'package.json' }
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
  return hkdfSha256(master, salt, Buffer.from(`PMVAULT1|file-${fileId}`, 'utf8'), 32);
}

function buildAad(fileId, salt, plainSha256) {
  return Buffer.concat([MAGIC, Buffer.from([VERSION, fileId]), salt, plainSha256]);
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest();
}

function encryptBuffer(master, fileId, plaintext) {
  if (!Buffer.isBuffer(master) || master.length !== 32) throw new Error('master key must be 32 bytes');
  if (!FILES.some((f) => f.id === fileId)) throw new Error(`unknown vault file id: ${fileId}`);
  if (plaintext.length > MAX_PLAIN_BYTES) throw new Error('plaintext too large for vault');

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
    throw new Error('invalid vault blob size');
  }
  if (!blob.subarray(0, 8).equals(MAGIC)) throw new Error('invalid vault blob magic');
  const version = blob.readUInt8(8);
  const fileId = blob.readUInt8(9);
  if (version !== VERSION || !FILES.some((f) => f.id === fileId)) {
    throw new Error('unsupported vault blob version/file');
  }
  const salt = blob.subarray(10, 26);
  const iv = blob.subarray(26, 38);
  const tag = blob.subarray(38, 54);
  const plainLengthBig = blob.readBigUInt64BE(54);
  if (plainLengthBig > BigInt(MAX_PLAIN_BYTES)) throw new Error('vault plaintext length exceeds limit');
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
      throw new Error('vault authentication failed (wrong key or damaged/tampered blob)');
    }
  } finally {
    key.fill(0);
  }
  try {
    let plaintext;
    try {
      plaintext = zlib.gunzipSync(compressed, { maxOutputLength: plainLength || 1 });
    } catch (_) {
      throw new Error('vault decompression failed');
    }
    if (plaintext.length !== plainLength) throw new Error('vault integrity check failed (length)');
    const actualSha = sha256(plaintext);
    if (!crypto.timingSafeEqual(actualSha, plainSha)) {
      throw new Error('vault integrity check failed (sha256)');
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
    const embedded = require(path.join(__dirname, 'vault-embedded-key.cjs'));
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
      'no vault key available: set APP_BUILD_KEY (64 hex chars) as a GitHub/host ' +
      'secret, or enable the embedded key. See VAULT-README.md.'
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
  throw lastError || new Error('vault authentication failed');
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
      'Embedded key is disabled (secret-only mode). See VAULT-README.md.'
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
