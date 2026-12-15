'use strict';

const http = require('http');
const net = require('net');
const dgram = require('dgram');
const os = require('os');
const dns = require('dns').promises;
const path = require('path');
const fs = require('fs');
const v8 = require('v8');
const { monitorEventLoopDelay } = require('perf_hooks');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const QRCode = require('qrcode');
const { WebSocketServer } = require('ws');
const { MemoryGuard } = require('./scripts/memory-guard');
const { RealityBridge } = require('./scripts/reality-bridge');

const app = express();
app.disable('x-powered-by');
app.disable('etag');
app.set('trust proxy', true);

// These settings reduce information exposed in ordinary HTTP responses and
// operational logs. They cannot conceal the process or network flows from the
// host. Detailed health stays public by default for existing monitoring.
// Production containers (NODE_ENV=production, as set by both Dockerfiles) get
// the minimal anonymous health surface unless explicitly disabled. Local dev
// and the test harness keep the detailed response. PUBLIC_HEALTH_MINIMAL=1/0
// always wins when set.
const PRODUCTION_RUNTIME = process.env.NODE_ENV === 'production';
const PUBLIC_HEALTH_MINIMAL = process.env.PUBLIC_HEALTH_MINIMAL === '1' ||
  (process.env.PUBLIC_HEALTH_MINIMAL !== '0' && PRODUCTION_RUNTIME);
const LOG_SENSITIVE_DETAILS = process.env.LOG_SENSITIVE_DETAILS === '1';

// A bounded rolling event-loop histogram helps distinguish an overloaded Node
// process from latency elsewhere in the network. It is not a network ping.
const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
eventLoopDelay.enable();
function eventLoopDelaySnapshot() {
  const samples = Number(eventLoopDelay.count || 0);
  const ms = (ns) => Math.round((Number(ns) / 1e6) * 10) / 10;
  return {
    samples,
    p95_ms: samples ? ms(eventLoopDelay.percentile(95)) : null,
    p99_ms: samples ? ms(eventLoopDelay.percentile(99)) : null,
    max_ms: samples ? ms(eventLoopDelay.max) : null
  };
}
let previousEventLoopWindow = null;
setInterval(() => {
  previousEventLoopWindow = eventLoopDelaySnapshot();
  eventLoopDelay.reset();
}, 10000).unref();

// Deplexo injects PORT from `run.port` in deplexo.yaml. An invalid saved PORT can
// stay in the environment while routing still uses 3000, so always validate it.
function resolvePort() {
  const raw = Number(process.env.PORT);
  if (Number.isInteger(raw) && raw > 0 && raw <= 65535) return raw;
  if (process.env.PORT) log('[WARN] Invalid PORT in environment - falling back to 3000');
  return 3000;
}
const PORT = resolvePort();
const BUILD_ID = String(process.env.BUILD_ID || 'stable-r1');
// Branding shown on the user-facing subscription page. Neutral by default;
// operators can set their own label with PANEL_BRAND.
const PAGE_BRAND = String(process.env.PANEL_BRAND || 'Subscription').slice(0, 64).replace(/[<>"'&]/g, '');

// Transport paths are deployment configuration, not protocol constants. Any
// non-empty path made of ordinary URL characters is accepted; the defaults
// (/ws and /xhttp) keep every existing client and subscription link working.
function envPath(name, fallback) {
  const raw = String(process.env[name] || '').trim();
  if (!raw || raw.length > 64) return fallback;
  const normalized = raw.startsWith('/') ? raw : `/${raw}`;
  if (!/^\/[A-Za-z0-9._~\/-]+$/.test(normalized)) return fallback;
  return normalized.replace(/\/+$/, '') || fallback;
}
const WS_PATH = envPath('WS_PATH', '/ws');
const XHTTP_PATH = envPath('XHTTP_PATH', '/xhttp');

function envNumber(name, fallback, min, max) {
  const raw = process.env[name];
  const n = raw === undefined || String(raw).trim() === '' ? fallback : Number(raw);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.trunc(n))) : fallback;
}

// Prefer cgroup accounting, including a limiting parent cgroup. On hosts that
// do not expose it, MEMORY_LIMIT_MB provides an explicit ceiling and RSS is an
// estimate (it cannot include other processes or kernel socket memory).
const CONFIGURED_MEMORY_LIMIT_MB = envNumber('MEMORY_LIMIT_MB', 0, 0, 1048576);
const memoryProbe = new MemoryGuard({ enabled: false, limitMb: CONFIGURED_MEMORY_LIMIT_MB });
memoryProbe.sample();
const CONSTRAINED_MEMORY_MB = Math.floor(memoryProbe.detectedLimitBytes / (1024 * 1024));
const EFFECTIVE_MEMORY_LIMIT_MB = Math.floor(memoryProbe.limitResolvedBytes / (1024 * 1024));
const LOW_MEMORY_MODE = EFFECTIVE_MEMORY_LIMIT_MB > 0 && EFFECTIVE_MEMORY_LIMIT_MB <= 192;
// Small plans need extra headroom for kernel TCP buffers, which can grow between
// sampling ticks. Larger plans keep the less conservative default thresholds.
const memoryThresholds = LOW_MEMORY_MODE
  ? { soft: 0.60, hard: 0.72, recover: 0.53 }
  : { soft: 0.62, hard: 0.78, recover: 0.55 };
const memoryGuard = new MemoryGuard({
  enabled: process.env.MEMORY_GUARD !== '0',
  limitMb: CONFIGURED_MEMORY_LIMIT_MB,
  cgroup: memoryProbe.cgroup,
  defaultRatios: memoryThresholds,
  softRatio: Number(process.env.MEMORY_GUARD_SOFT || memoryThresholds.soft),
  hardRatio: Number(process.env.MEMORY_GUARD_HARD || memoryThresholds.hard),
  recoverRatio: Number(process.env.MEMORY_GUARD_RECOVER || memoryThresholds.recover),
  intervalMs: Number(process.env.MEMORY_GUARD_INTERVAL_MS || 200),
  admissionWindowMs: envNumber('MEMORY_GUARD_BURST_WINDOW_MS', 300, 50, 5000),
  onLevelChange: (level, previous, stats) => {
    log('[MEM] Pressure', `${previous} -> ${level} (${stats.state}) used=${stats.used_mb}MB limit=${stats.limit_mb}MB source=${stats.usage_source}`);
  }
});
memoryGuard.sample();
// Disabled unless explicitly configured; starting or failing this optional
// listener never replaces the existing HTTP, WebSocket or HTTP listener.
const realityBridge = new RealityBridge({
  httpPort: PORT, guard: memoryGuard, memoryLimitMb: EFFECTIVE_MEMORY_LIMIT_MB,
  onTunnel: attachRealityTunnel, log
});
// A newly opened TCP tunnel can charge several MiB of kernel socket buffers
// after the WS handshake. Temporarily project that cost so a simultaneous
// burst cannot all pass the gate before cgroup usage catches up.
const ADMISSION_RESERVE_BYTES = LOW_MEMORY_MODE
  ? envNumber('MEMORY_GUARD_ADMISSION_MB', 10, 0, 64) * 1024 * 1024 : 0;
const ADMISSION_WAIT_MS = envNumber('MEMORY_GUARD_WAIT_MS', LOW_MEMORY_MODE ? 3000 : 0, 0, 5000);
const MAX_PENDING_ADMISSIONS = LOW_MEMORY_MODE ? 32 : 128;

// Node + express + ws + qrcode already cost ~60 MB RSS on a cold start. On a
// 128 MB container that leaves ~65 MB, so traffic buffers must stay in the low
// hundreds of KB instead of the multi-MB "speed" defaults.
function lowMemCap(value, cap) {
  return LOW_MEMORY_MODE ? Math.min(value, cap) : value;
}
// Hard caps for low-memory hosts. Values are bytes unless noted.
const LOW_WS_LIMIT = 256 * 1024;
const LOW_WS_RESUME = 64 * 1024;
const LOW_XHTTP_LIMIT = 256 * 1024;
const LOW_SOCKET_HWM = 16 * 1024;
// At hard pressure a fast client may drain the JS queue instantly, yet rapid
// allocations can still outrun the sampler. Pace TCP reads for a short time.
const HARD_PACE_BYTES = 64 * 1024;
const HARD_PACE_MS = 25;

// Deplexo's root filesystem is read-only at runtime. The only writable locations
// are the persistent data volume (/data by default) and /tmp (100 MB, ephemeral).
// DB_PATH can point at either; DB_FALLBACK_PATHS allows extra custom mounts.
const DB_FILE_NAME = 'db.json';
const SEED_DB_PATH = path.join(__dirname, DB_FILE_NAME);

function dbCandidates() {
  const list = [];
  const add = (p) => {
    if (!p) return;
    const resolved = path.resolve(String(p).trim());
    if (resolved && !list.includes(resolved)) list.push(resolved);
  };
  add(process.env.DB_PATH);
  add(SEED_DB_PATH); // local development (writable source tree)
  add(path.join('/data', DB_FILE_NAME)); // Deplexo persistent volume
  for (const p of String(process.env.DB_FALLBACK_PATHS || '').split(',')) add(p);
  add(path.join(os.tmpdir(), DB_FILE_NAME)); // last-resort ephemeral fallback
  return list;
}

function dirIsWritable(dir) {
  try {
    const probe = path.join(dir, `.deplexo-write-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return true;
  } catch (_) {
    return false;
  }
}

function fileIsWritable(filePath) {
  if (!fs.existsSync(filePath)) return true;
  try { fs.accessSync(filePath, fs.constants.W_OK); return true; } catch (_) { return false; }
}

function seedDbTo(targetPath) {
  if (targetPath === SEED_DB_PATH || fs.existsSync(targetPath)) return;
  try {
    if (fs.existsSync(SEED_DB_PATH)) {
      fs.copyFileSync(SEED_DB_PATH, targetPath);
      log('[DB] Seeded database from image at', targetPath);
    }
  } catch (err) {
    log('[DB] Could not seed', targetPath + ':', err.code || err.message);
  }
}

function resolveInitialDbPath() {
  for (const candidate of dbCandidates()) {
    if (!dirIsWritable(path.dirname(candidate)) || !fileIsWritable(candidate)) {
      log('[DB] Skipping unwritable location:', candidate);
      continue;
    }
    seedDbTo(candidate);
    return candidate;
  }
  log('[DB] WARNING: no writable database location found; changes will not be persisted');
  return SEED_DB_PATH;
}
let DB_PATH = resolveInitialDbPath();

function storageMode(dbPath) {
  if (dbPath === SEED_DB_PATH) return 'local-file';
  if (dbPath.startsWith('/data/')) return 'persistent-volume';
  if (dbPath.startsWith(os.tmpdir())) return 'ephemeral-tmp';
  return 'custom-path';
}

// Legacy pre-rotation salt: only used to verify old SHA-256 hashes before
// upgrading them to scrypt on the next successful login.
const PASSWORD_SALT = 'MAHAN_PANEL_NODE_WS_SALT_v2';
const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 });
const CONNECT_TIMEOUT_MS = 15000;
const IDLE_TIMEOUT_MS = 120000;
// Largest possible client header (including 255-byte options and hostname).
// Payloads are limited separately by the WebSocket and HTTP transport caps.
const MAX_VLESS_HEADER_BYTES = 1 + 16 + 1 + 255 + 1 + 2 + 1 + 1 + 255;
const MAX_WS_PAYLOAD = lowMemCap(envNumber('MAX_WS_PAYLOAD', 8 * 1024 * 1024, 64 * 1024, 16 * 1024 * 1024), 1024 * 1024);
const WS_BACKPRESSURE_LIMIT = lowMemCap(envNumber('WS_BACKPRESSURE_LIMIT', 4 * 1024 * 1024, 64 * 1024, 16 * 1024 * 1024), LOW_WS_LIMIT);
const WS_BACKPRESSURE_RESUME = LOW_MEMORY_MODE ? LOW_WS_RESUME : 1 * 1024 * 1024;
const MAX_UDP_PACKET_SIZE = 64 * 1024;
const UDP_IDLE_TIMEOUT_MS = 60000;
const SELF_PING_INTERVAL_MS = 5 * 60 * 1000;
const MAX_XHTTP_POST_SIZE = lowMemCap(envNumber('MAX_XHTTP_POST_SIZE', 4 * 1024 * 1024, 64 * 1024, 16 * 1024 * 1024), 1024 * 1024);
// Allow modest reordering/bursts even on small hosts. The independent global
// byte budget still caps memory; eight tiny packets could reject an otherwise
// healthy flow while its destination was only briefly slow to connect.
const MAX_XHTTP_BUFFERED_POSTS = envNumber('MAX_XHTTP_BUFFERED_POSTS', 32, 2, 64);
const MAX_XHTTP_DOWNLINK_BUFFER = lowMemCap(envNumber('MAX_XHTTP_DOWNLINK_BUFFER', LOW_MEMORY_MODE ? 1024 * 1024 : 4 * 1024 * 1024, 256 * 1024, 16 * 1024 * 1024), LOW_XHTTP_LIMIT);
// Global, not merely per-session: parallel/out-of-order POSTs from many
// sessions must not accumulate an unbounded amount of memory.
const MAX_XHTTP_QUEUED_BYTES = envNumber('MAX_XHTTP_QUEUED_BYTES', LOW_MEMORY_MODE ? 4 * 1024 * 1024 : 64 * 1024 * 1024, 1024 * 1024, 256 * 1024 * 1024);
// Byte limits alone do not bound HTTP/Promise/Map overhead for many tiny or
// empty packets, especially when an upstream is stalled. Keep a global count
// as well as the per-session count, with one reserved expected packet below.
const MAX_XHTTP_QUEUED_PACKETS = envNumber('MAX_XHTTP_QUEUED_PACKETS', LOW_MEMORY_MODE ? 256 : 4096, 32, 65536);
const XHTTP_SESSION_TIMEOUT_MS = 300000;
// A universal Access-Control-Allow-Origin: * on every transport response is an
// application-level fingerprint (and unnecessary for native clients). It stays
// available behind XHTTP_CORS=1 for browser-based clients that need it.
const XHTTP_CORS = process.env.XHTTP_CORS === '1';
const XHTTP_RESPONSE_HEADERS = {
  'content-type': 'application/octet-stream',
  'cache-control': 'no-store',
  'x-accel-buffering': 'no',
  ...(XHTTP_CORS ? {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS'
  } : {})
};
const DB_SAVE_DEBOUNCE_MS = 5000;
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const ACTIVE_CONNECTION_STALE_MS = 60 * 1000;
const CONNECTION_CLEANUP_INTERVAL_MS = 500;
// Online client accounting: keep a client slot alive from socket/session heartbeat,
// not only from real traffic bytes. This prevents connected-but-idle clients
// from disappearing in the panel while still removing truly stale slots.
const ACTIVE_CLIENT_SLOT_TTL_MS = Math.max(30000, Number(process.env.ACTIVE_CLIENT_SLOT_TTL_MS || 75000));
const DEVICE_DRAINING_MS = Math.max(500, Number(process.env.DEVICE_DRAINING_MS || 1200));
const DEVICE_PASSIVE_DRAIN_MS = Math.max(800, Number(process.env.DEVICE_PASSIVE_DRAIN_MS || 1800));
const DEVICE_CLUSTER_WINDOW_MS = Math.max(3000, Number(process.env.DEVICE_CLUSTER_WINDOW_MS || 30000));
const DEVICE_RECENT_WINDOW_MS = Math.max(3000, Number(process.env.DEVICE_RECENT_WINDOW_MS || 12000));
const DEVICE_STALE_MS = Math.max(30000, Number(process.env.DEVICE_STALE_MS || 90000));
// MDIE v3: Active Client is recent client-side activity/heartbeat, not raw open sockets.
const DEVICE_ACTIVITY_WINDOW_MS = Math.max(3000, Number(process.env.DEVICE_ACTIVITY_WINDOW_MS || 7000));
// Dashboard activity is based on application traffic, not HTTP/2 PINGs:
// those terminate at a reverse proxy and do not reach this process.
const ACTIVE_CLIENT_TTL_MS = Math.max(1500, Number(process.env.ACTIVE_CLIENT_TTL_MS || 6000));
const ACTIVE_CLIENT_STABILIZE_MS = Math.max(0, Number(process.env.ACTIVE_CLIENT_STABILIZE_MS || 800));
const ACTIVE_CLIENT_SPLIT_STABLE_MS = Math.max(2000, Number(process.env.ACTIVE_CLIENT_SPLIT_STABLE_MS || 8000));
const ACTIVE_CLIENT_CLOSE_GRACE_MS = Math.max(100, Number(process.env.ACTIVE_CLIENT_CLOSE_GRACE_MS || 500));
// Cohort tuning: /23 fixes mobile/PaaS IP pool flips like 31.171.100.x <-> 31.171.101.x.
const ACTIVE_CLIENT_IPV4_PREFIX = Math.max(16, Math.min(32, Number(process.env.ACTIVE_CLIENT_IPV4_PREFIX || 23)));
// Legacy WS cohort knobs are retained for compatibility; open parallel WS
// streams are not evicted merely because they share an endpoint.
const WS_MAX_CONNECTIONS_PER_COHORT = Math.max(1, Number(process.env.WS_MAX_CONNECTIONS_PER_COHORT || 2));
const WS_DUPLICATE_CLOSE_GRACE_MS = Math.max(250, Number(process.env.WS_DUPLICATE_CLOSE_GRACE_MS || 1500));
// Legacy HTTP cohort thresholds apply only to already-closed stale entries;
// a healthy session is never evicted for exceeding the cohort size. Memory
// guard admission and per-stream buffer limits still apply.
const XHTTP_MAX_CONNECTIONS_PER_COHORT = Math.max(2, Number(process.env.XHTTP_MAX_CONNECTIONS_PER_COHORT || 8));
const XHTTP_MIN_IDLE_BEFORE_TRIM_MS = Math.max(5000, Number(process.env.XHTTP_MIN_IDLE_BEFORE_TRIM_MS || 15000));
// Hybrid WS Fast Liveness: dashboard can go offline before transport termination.
const WS_PING_INTERVAL_MS = Math.max(500, Number(process.env.WS_PING_INTERVAL_MS || 1500));
const WS_DASHBOARD_OFFLINE_MS = Math.max(1500, Number(process.env.WS_DASHBOARD_OFFLINE_MS || 5000));
const WS_TERMINATE_MS = Math.max(3000, Number(process.env.WS_TERMINATE_MS || 9000));
const WS_MISSED_PONGS_OFFLINE = 2;
const WS_MISSED_PONGS_TERMINATE = 4;
const DEBUG_ACTIVE_CLIENTS = process.env.DEBUG_ACTIVE_CLIENTS === '1';

// Smart Booster: adaptive low-latency/throughput tuning on the same /ws and /xhttp paths.
// It does not change user configs; each connection is tuned after the destination is parsed.
const SMART_BOOSTER_ENABLED = process.env.SMART_BOOSTER === '0' ? false : true;
const BOOSTER_DNS_TTL_MS = Math.max(5000, Number(process.env.BOOSTER_DNS_TTL_MS || 60000));
const BOOSTER_DNS_CACHE_MAX = lowMemCap(Math.max(64, Number(process.env.BOOSTER_DNS_CACHE_MAX || 512)), 64);
const BOOSTER_DEST_MEMORY_MAX = lowMemCap(Math.max(128, Number(process.env.BOOSTER_DEST_MEMORY_MAX || 2048)), 128);
// Reject a new mux substream at the limit; never evict an existing one.
const MAX_MUX_SESSIONS = envNumber('MAX_MUX_SESSIONS', LOW_MEMORY_MODE ? 32 : 0, 0, 4096);
const BOOSTER_BAD_ADDRESS_TTL_MS = Math.max(10000, Number(process.env.BOOSTER_BAD_ADDRESS_TTL_MS || 120000));
// Aggregate overload diagnostics for this process; reset on restart.
const udpDrops = { uplink_queue_full: 0, downlink_pressure: 0 };

// Fixed, aggregate buckets only: no user IDs, addresses, destinations or
// session IDs. These count transport lifecycles, not physical clients.
// A peer closure may be a normal client close OR a proxy/network interruption.
function makeTransportCounters() {
  return {
    opened: 0,
    closed: 0,
    closed_by: { peer: 0, upstream: 0, timeout: 0, policy: 0, protocol: 0, error: 0, other: 0 }
  };
}
const transportCounters = {
  websocket: makeTransportCounters(),
  xhttp: makeTransportCounters(),
  reality: makeTransportCounters(),
  xhttp_packet_503: 0,
  xhttp_packet_413: 0
};

function countTransportClose(kind, reason) {
  const counters = transportCounters[kind];
  const why = String(reason || '');
  let bucket = 'other';
  if (why.includes('timeout')) bucket = 'timeout';
  else if (['client limit exceeded', 'quota exceeded', 'expired', 'user disabled', 'user deleted', 'connections cleared'].includes(why)) bucket = 'policy';
  else if (why.startsWith('bad ') || why === 'binary frames required') bucket = 'protocol';
  else if (['remote closed', 'remote error', 'remote not available', 'udp closed', 'udp error', 'udp send or resolve failed'].includes(why)) bucket = 'upstream';
  else if (['websocket closed', 'underlying socket closed', 'underlying socket ended', 'underlying socket error',
    'downlink closed', 'downlink error', 'stream-up aborted', 'stream-up request error'].includes(why)) bucket = 'peer';
  else if (why.includes('error') || why.includes('failed')) bucket = 'error';
  counters.closed += 1;
  counters.closed_by[bucket] += 1;
}

// The "smart booster" picks a profile per destination. Its speed/stable
// presets allow multi-MiB queues and otherwise override low-memory settings.
// Clamp the thresholds (they are limits, not preallocated buffer sizes).
function clampProfileForMemory(profile) {
  if (!LOW_MEMORY_MODE) return Object.freeze(profile);
  return Object.freeze({
    ...profile,
    wsBackpressureLimit: Math.min(profile.wsBackpressureLimit, WS_BACKPRESSURE_LIMIT),
    wsBackpressureResume: Math.min(profile.wsBackpressureResume, LOW_WS_RESUME),
    xhttpDownlinkBufferLimit: Math.min(profile.xhttpDownlinkBufferLimit, MAX_XHTTP_DOWNLINK_BUFFER),
    socketHighWaterMark: Math.min(profile.socketHighWaterMark, LOW_SOCKET_HWM)
  });
}
const BOOSTER_PROFILE_BALANCED = clampProfileForMemory({
  name: 'balanced',
  wsBackpressureLimit: 4 * 1024 * 1024,
  wsBackpressureResume: 1 * 1024 * 1024,
  xhttpDownlinkBufferLimit: MAX_XHTTP_DOWNLINK_BUFFER,
  idleTimeoutMs: 180000,
  udpIdleTimeoutMs: 90000,
  connectTimeoutMs: CONNECT_TIMEOUT_MS,
  wsPingIntervalMs: 1500,
  autoSelectFamilyAttemptTimeout: 220,
  socketHighWaterMark: 64 * 1024,
  allowMux: true
});
const BOOSTER_PROFILE_LATENCY = clampProfileForMemory({
  name: 'latency',
  wsBackpressureLimit: 512 * 1024,
  wsBackpressureResume: 128 * 1024,
  xhttpDownlinkBufferLimit: 1 * 1024 * 1024,
  idleTimeoutMs: 300000,
  udpIdleTimeoutMs: 180000,
  connectTimeoutMs: 10000,
  wsPingIntervalMs: 1500,
  autoSelectFamilyAttemptTimeout: 120,
  socketHighWaterMark: 16 * 1024,
  allowMux: false
});
const BOOSTER_PROFILE_SPEED = clampProfileForMemory({
  name: 'speed',
  wsBackpressureLimit: 16 * 1024 * 1024,
  wsBackpressureResume: 4 * 1024 * 1024,
  xhttpDownlinkBufferLimit: 8 * 1024 * 1024,
  idleTimeoutMs: 300000,
  udpIdleTimeoutMs: 120000,
  connectTimeoutMs: CONNECT_TIMEOUT_MS,
  wsPingIntervalMs: 1500,
  autoSelectFamilyAttemptTimeout: 250,
  socketHighWaterMark: 256 * 1024,
  allowMux: true
});
const BOOSTER_PROFILE_STABLE = clampProfileForMemory({
  name: 'stable',
  wsBackpressureLimit: 8 * 1024 * 1024,
  wsBackpressureResume: 2 * 1024 * 1024,
  xhttpDownlinkBufferLimit: 6 * 1024 * 1024,
  idleTimeoutMs: 600000,
  udpIdleTimeoutMs: 300000,
  connectTimeoutMs: 20000,
  wsPingIntervalMs: 1500,
  autoSelectFamilyAttemptTimeout: 300,
  socketHighWaterMark: 128 * 1024,
  allowMux: true
});

let DB = { admin: null, users: [] };
let dbSaveTimer = null;
let lastCpuUsage = process.cpuUsage();
let lastCpuCheck = process.hrtime.bigint();
let cachedCpuUsage = 0;
let trafficCurrentMinuteBytes = 0;
let trafficHistory = [];
const pendingTrafficBytes = new Map(); // user.id -> total bytes waiting for batched commit
const pendingUplinkBytes = new Map(); // user.id -> upload/uplink bytes waiting for commit
const pendingDownlinkBytes = new Map(); // user.id -> download/downlink bytes waiting for commit
const pendingLastSeen = new Map(); // user.id -> latest timestamp waiting for batched commit
let selfPingHealthUrl = '';
let lastSelfPingUrlLog = '';
// Optional self-ping for hosts that sleep. The deployment default is preserved:
// enabled unless KEEPALIVE_ENABLED=0. The admin can temporarily pause/resume it
// without restarting this process; a restart restores the configured default.
const KEEPALIVE_URL = String(process.env.KEEPALIVE_URL || '').trim();
const KEEPALIVE_INITIAL_ENABLED = process.env.KEEPALIVE_ENABLED !== '0';
const KEEPALIVE_AUTO_DETECT = process.env.KEEPALIVE_AUTO_DETECT !== '0';
// NaN or a value above Node's timer limit becomes a 1ms timer. Validate both
// ends so a malformed setting cannot accidentally flood the host with pings.
const KEEPALIVE_INTERVAL_MS = envNumber('KEEPALIVE_INTERVAL_MS', 4 * 60 * 1000, 60000, 2147483647);
// A generic health-probe agent by default; the old vendor string was a
// self-identifying fingerprint in every self-ping request.
const DEFAULT_KEEPALIVE_USER_AGENT = 'health-check/1.0';
const configuredKeepaliveAgent = String(process.env.KEEPALIVE_USER_AGENT || '').trim();
const KEEPALIVE_USER_AGENT = configuredKeepaliveAgent && configuredKeepaliveAgent.length <= 128 && /^[\x20-\x7e]+$/.test(configuredKeepaliveAgent)
  ? configuredKeepaliveAgent : DEFAULT_KEEPALIVE_USER_AGENT;
if (configuredKeepaliveAgent && KEEPALIVE_USER_AGENT !== configuredKeepaliveAgent) {
  log('[KEEPALIVE] Invalid user agent; using the default');
}
let keepaliveEnabled = KEEPALIVE_INITIAL_ENABLED;
let keepalivePingCount = 0;
let keepaliveLastSuccessAt = 0;
let keepaliveLastError = '';
const keepaliveRequests = new Set();
const activeSessions = new Set();
const loginAttempts = new Map(); // ip -> { count, firstAt, lockedUntil }
const activeConnections = new Map(); // user.id -> Map(connectionId, { ip, clientKey, kind, closeFn, lastSeen })
const clientSlots = new Map(); // legacy placeholder; active client accounting is handled by the Device Intelligence Engine.
const activeDevices = new Map(); // kept for endpoint correlation; active count comes from activeClientActivity.
const activeClientActivity = new Map(); // user.id -> Map(endpointKey, { lastActivity, ip, uaFamily, transports })
const adminEventClients = new Set();
const subEventClients = new Map(); // sub_id -> Set(res)
const boosterDnsCache = new Map(); // hostname -> { expiresAt, addresses, next }
const boosterDestMemory = new Map(); // host:port -> adaptive performance memory
let realtimeBroadcastTimer = null;

app.use(express.json({ limit: '256kb' }));
app.use(cookieParser());

function rememberPublicSelfUrl(req) {
  // An explicit URL always wins. Auto-detection uses request headers and is
  // therefore untrusted; operators can disable it and configure an explicit
  // KEEPALIVE_URL instead. Existing installations retain their old default.
  if (!keepaliveEnabled || KEEPALIVE_URL || !KEEPALIVE_AUTO_DETECT) return;
  const host = String(req.headers.host || '').trim();
  if (!host) return;

  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = forwardedProto || (req.secure ? 'https' : req.protocol || 'http');
  if (proto !== 'http' && proto !== 'https') return;

  const nextUrl = `${proto}://${host}/health`;
  if (selfPingHealthUrl !== nextUrl) {
    selfPingHealthUrl = nextUrl;
    logSensitive('[KEEPALIVE] Public URL auto-detected:', nextUrl);
  }
}

app.use((req, res, next) => {
  rememberPublicSelfUrl(req);
  next();
});

// The dashboard shell must only be reachable through the authenticated /panel
// route; express.static would otherwise serve /dashboard.html anonymously.
app.use((req, res, next) => {
  if (/^\/(?:public\/)?dashboard\.html$/i.test(req.path)) return res.status(404).type('text/plain').send('Not Found');
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { index: false, etag: false, lastModified: false }));

function log(message, extra = '') {
  const suffix = extra ? ` ${extra}` : '';
  console.log(`[${new Date().toISOString()}] ${message}${suffix}`);
}

function logSensitive(message, detail = '') {
  log(message, LOG_SENSITIVE_DETAILS ? detail : '');
}

function logTransportError(message, err, detailed = '') {
  if (LOG_SENSITIVE_DETAILS) {
    log(message, detailed || (err && err.message ? err.message : 'unknown'));
    return;
  }
  // Error messages can contain a destination or untrusted input. Keep a
  // bounded system error code when available, but never echo the raw message.
  const code = typeof err?.code === 'string' ? err.code : '';
  log(message, /^[A-Z][A-Z0-9_]{0,39}$/.test(code) ? code : 'details omitted');
}

// Drop only disposable caches under pressure; never close a live stream to
// reclaim memory. The guard cannot guarantee avoidance of every OOM (e.g. a
// huge allocation between samples, or memory consumed by another process).
memoryGuard.onHard(() => shedMemory());
let lastCacheShedAt = 0;
function shedMemory() {
  const now = Date.now();
  if (now - lastCacheShedAt < 5000) return;
  lastCacheShedAt = now;
  if (boosterDnsCache.size > 32) boosterDnsCache.clear();
  if (boosterDestMemory.size > 32) boosterDestMemory.clear();
  for (const [ip, state] of loginAttempts) {
    if (!state || (Number(state.lockedUntil || 0) <= now && Number(state.firstAt || 0) + LOGIN_WINDOW_MS < now)) loginAttempts.delete(ip);
  }
}

function debugActive(message, data = null) {
  if (!DEBUG_ACTIVE_CLIENTS) return;
  try {
    const payload = data ? ` ${JSON.stringify(data)}` : '';
    log(`[ACTIVE-DEBUG] ${message}`, payload);
  } catch (_) {
    log(`[ACTIVE-DEBUG] ${message}`);
  }
}

// Modern credential hashing: scrypt (memory-hard) with a random per-hash salt.
// Stored format: scrypt$N$r$p$<salt-hex>$<hash-hex>.
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_PARAMS.keylen, SCRYPT_PARAMS).toString('hex');
  return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt}$${hash}`;
}

// Timing-safe password verification. Accepts both the current scrypt format
// and the legacy SHA-256(salt+password) format so existing databases keep
// working; callers re-hash legacy results after a successful login.
function verifyPassword(password, stored) {
  const value = String(stored || '');
  if (value.startsWith('scrypt$')) {
    const parts = value.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]); const r = Number(parts[2]); const p = Number(parts[3]);
    if (!Number.isInteger(N) || N < 1024 || N > 1 << 18 ||
        !Number.isInteger(r) || r < 1 || r > 32 ||
        !Number.isInteger(p) || p < 1 || p > 16) return false;
    const salt = parts[4];
    const expected = Buffer.from(parts[5], 'hex');
    if (expected.length !== SCRYPT_PARAMS.keylen) return false;
    let derived;
    try {
      derived = crypto.scryptSync(String(password), salt, expected.length, { N, r, p, maxmem: SCRYPT_PARAMS.maxmem });
    } catch (_) {
      return false;
    }
    return crypto.timingSafeEqual(derived, expected);
  }
  // Legacy SHA-256 path (fixed app salt, hex digest).
  const legacy = Buffer.from(crypto.createHash('sha256').update(String(password) + PASSWORD_SALT).digest('hex'), 'hex');
  const candidate = Buffer.from(value, 'hex');
  if (legacy.length === 0 || candidate.length !== legacy.length) return false;
  return crypto.timingSafeEqual(legacy, candidate);
}

function needsRehash(stored) {
  return !String(stored || '').startsWith('scrypt$');
}

function getTrafficChart() {
  const now = Date.now();
  const points = trafficHistory.slice(-59).concat([{ ts: now, bytes: trafficCurrentMinuteBytes }]);
  const padded = [];
  const missing = Math.max(0, 60 - points.length);

  for (let i = missing; i > 0; i--) {
    padded.push({ ts: now - i * 60 * 1000, bytes: 0 });
  }
  padded.push(...points);

  return {
    labels: padded.map((p) => new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tehran', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(p.ts))),
    values: padded.map((p) => Number((p.bytes / 1024 / 1024).toFixed(3)))
  };
}

function sampleCpuUsage() {
  const currentUsage = process.cpuUsage();
  const currentTime = process.hrtime.bigint();
  const elapsedMicros = Number(currentTime - lastCpuCheck) / 1000;
  const usedMicros = (currentUsage.user - lastCpuUsage.user) + (currentUsage.system - lastCpuUsage.system);

  lastCpuUsage = currentUsage;
  lastCpuCheck = currentTime;

  if (!elapsedMicros || elapsedMicros <= 0) return cachedCpuUsage;

  const rawPercent = Math.max(0, Math.min(100, (usedMicros / elapsedMicros) * 100));
  // Smooth short page-refresh/build spikes so the dashboard shows stable process load.
  cachedCpuUsage = Number(((cachedCpuUsage * 0.65) + (rawPercent * 0.35)).toFixed(1));
  return cachedCpuUsage;
}

function getCpuUsagePercent() {
  return cachedCpuUsage;
}

function parseUserNumber(value, fallback = 0) {
  if (value === null || value === undefined) return fallback;
  const fa = '۰۱۲۳۴۵۶۷۸۹';
  const ar = '٠١٢٣٤٥٦٧٨٩';
  let s = String(value).trim();
  s = s.replace(/[۰-۹]/g, (d) => String(fa.indexOf(d)));
  s = s.replace(/[٠-٩]/g, (d) => String(ar.indexOf(d)));
  s = s.replace(/,/g, '.');
  s = s.replace(/[^0-9.+-]/g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

function calcPercent(used, limit) {
  if (!limit || limit <= 0) return 0;
  return Math.min(100, (used / limit) * 100);
}

function formatTehranDate(timestamp) {
  if (!timestamp || timestamp <= 0) return 'Never';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tehran',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date(timestamp));

  const get = (type) => (parts.find((p) => p.type === type) || {}).value || '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

function safeName(value) {
  return String(value || '').replace(/[<>"'&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '&': '&amp;' }[c]));
}

function normalizeUser(u) {
  if (!u || typeof u !== 'object') return null;
  return {
    id: String(u.id || crypto.randomUUID()),
    remark: String(u.remark || 'user'),
    uuid: String(u.uuid || crypto.randomUUID()).toLowerCase(),
    sub_id: String(u.sub_id || crypto.randomBytes(8).toString('hex')),
    traffic_limit: Number(u.traffic_limit || 0),
    connection_limit: Number(u.connection_limit || u.ip_limit || 0),
    used_bytes: Number(u.used_bytes || 0),
    uplink_bytes: Number(u.uplink_bytes || 0),
    downlink_bytes: Number(u.downlink_bytes !== undefined ? u.downlink_bytes : 0),
    expiry_time: Number(u.expiry_time || 0),
    last_seen: Number(u.last_seen || 0),
    is_active: Number(u.is_active === 0 ? 0 : 1),
    protocol: 'ws+http',
    created_on: String(u.created_on || 'other'),
    created_at: String(u.created_at || new Date().toISOString())
  };
}

// Optional data-at-rest encryption for the database file (AES-256-GCM),
// enabled by setting DB_ENCRYPTION_KEY. Without it the file stays plain JSON.
const DB_ENCRYPTION_KEY = String(process.env.DB_ENCRYPTION_KEY || '');

function dbEncryptionEnabled() {
  return DB_ENCRYPTION_KEY.length > 0;
}

function deriveDbKey(saltHex) {
  return crypto.scryptSync(DB_ENCRYPTION_KEY, Buffer.from(saltHex, 'hex'), 32, {
    N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024
  });
}

function encryptDbPayload(plainJson) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveDbKey(salt.toString('hex')), iv);
  const data = Buffer.concat([cipher.update(plainJson, 'utf8'), cipher.final()]);
  return JSON.stringify({
    __enc: 1,
    v: 1,
    alg: 'aes-256-gcm',
    salt: salt.toString('hex'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64')
  });
}

function decryptDbPayload(envelope) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveDbKey(String(envelope.salt || '')), Buffer.from(String(envelope.iv || ''), 'base64'));
  decipher.setAuthTag(Buffer.from(String(envelope.tag || ''), 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(String(envelope.data || ''), 'base64')),
    decipher.final()
  ]).toString('utf8');
}

function readDbFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    log('[DB] Cannot read/parse', filePath + ':', err.message);
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.__enc === 1) {
    // Fail closed: never fall back to the seed database when the real file
    // cannot be decrypted, or the next save would silently destroy it.
    if (!dbEncryptionEnabled()) {
      log('[DB] FATAL: database file is encrypted but DB_ENCRYPTION_KEY is not set');
      process.exit(1);
    }
    try {
      const plain = JSON.parse(decryptDbPayload(parsed));
      return plain && typeof plain === 'object' ? plain : null;
    } catch (err) {
      log('[DB] FATAL: cannot decrypt database file (wrong DB_ENCRYPTION_KEY?)');
      process.exit(1);
    }
  }
  return parsed;
}

function loadDB() {
  let parsed = readDbFile(DB_PATH);
  if (!parsed && DB_PATH !== SEED_DB_PATH) {
    log('[DB] Falling back to seed database bundled in the image');
    parsed = readDbFile(SEED_DB_PATH);
  }
  if (parsed) {
    DB.admin = parsed.admin || null;
    DB.users = Array.isArray(parsed.users) ? parsed.users.map(normalizeUser).filter(Boolean) : [];
  }

  if (!DB.admin) {
    DB.admin = { username: 'admin', password_hash: hashPassword('admin') };
  }
  if (!Array.isArray(DB.users)) DB.users = [];

  scheduleSaveDB(true);
  log('[DB] Database path:', DB_PATH);
  log('[DB] Storage mode:', storageMode(DB_PATH));
  log('[DB] Encryption:', dbEncryptionEnabled() ? 'aes-256-gcm' : 'off');
  log('[DB] Loaded users:', String(DB.users.length));
}

function writeDbFile(targetPath) {
  try { fs.mkdirSync(path.dirname(targetPath), { recursive: true }); } catch (_) {}
  const tmp = `${targetPath}.${process.pid}.tmp`;
  const json = JSON.stringify(DB, null, 2);
  const payload = dbEncryptionEnabled() ? encryptDbPayload(json) : json;
  fs.writeFileSync(tmp, payload, { mode: 0o600 });
  fs.renameSync(tmp, targetPath);
}

function saveDBNow() {
  if (dbSaveTimer) clearTimeout(dbSaveTimer);
  dbSaveTimer = null;

  // On a read-only root filesystem (Deplexo), writing beside the source fails
  // with EROFS/EACCES/EPERM/ENOENT. Try every writable location in order instead
  // of crashing or silently losing the database.
  const ordered = [DB_PATH, ...dbCandidates().filter((p) => p !== DB_PATH)];
  let lastError = null;
  for (const candidate of ordered) {
    try {
      writeDbFile(candidate);
      if (candidate !== DB_PATH) {
        log('[DB] Switched to writable fallback:', candidate);
        DB_PATH = candidate;
      }
      return;
    } catch (err) {
      lastError = err;
      log('[DB] Write failed at', candidate + ':', err.code || err.message);
    }
  }
  throw lastError || new Error('No writable database location');
}

function scheduleSaveDB(immediate = false) {
  if (immediate) {
    try { saveDBNow(); } catch (err) { log('[DB] Save failed:', err.message); }
    return;
  }
  if (dbSaveTimer) return;
  dbSaveTimer = setTimeout(() => {
    try { saveDBNow(); } catch (err) { log('[DB] Save failed:', err.message); }
  }, DB_SAVE_DEBOUNCE_MS);
}

function getPendingTraffic(userId) {
  return Number(pendingTrafficBytes.get(userId) || 0);
}

function getPendingUplink(userId) {
  return Number(pendingUplinkBytes.get(userId) || 0);
}

function getPendingDownlink(userId) {
  return Number(pendingDownlinkBytes.get(userId) || 0);
}

function getEffectiveUsedBytes(user) {
  if (!user) return 0;
  return Number(user.used_bytes || 0) + getPendingTraffic(user.id);
}

function getEffectiveUplinkBytes(user) {
  if (!user) return 0;
  return Number(user.uplink_bytes || 0) + getPendingUplink(user.id);
}

function getEffectiveDownlinkBytes(user) {
  if (!user) return 0;
  return Number(user.downlink_bytes !== undefined ? user.downlink_bytes : 0) + getPendingDownlink(user.id);
}

function getEffectiveLastSeen(user) {
  if (!user) return 0;
  return Math.max(Number(user.last_seen || 0), Number(pendingLastSeen.get(user.id) || 0));
}

function isUserExpired(user) {
  if (!user) return true;
  const now = Date.now();
  const trafficExceeded = user.traffic_limit > 0 && user.used_bytes >= user.traffic_limit;
  const timeExceeded = user.expiry_time > 0 && now > user.expiry_time;
  return trafficExceeded || timeExceeded;
}

function isUserExpiredEffective(user) {
  if (!user) return true;
  const now = Date.now();
  const trafficExceeded = user.traffic_limit > 0 && getEffectiveUsedBytes(user) >= user.traffic_limit;
  const timeExceeded = user.expiry_time > 0 && now > user.expiry_time;
  return trafficExceeded || timeExceeded;
}

function getUserStatus(user) {
  if (!user || user.is_active !== 1) return 'Inactive';
  if (isUserExpiredEffective(user)) return 'Expired';
  return 'Active';
}

function flushTrafficBuffers() {
  if (pendingTrafficBytes.size === 0 && pendingUplinkBytes.size === 0 && pendingDownlinkBytes.size === 0 && pendingLastSeen.size === 0) return false;

  let changed = false;
  const ids = new Set([...pendingTrafficBytes.keys(), ...pendingUplinkBytes.keys(), ...pendingDownlinkBytes.keys(), ...pendingLastSeen.keys()]);

  for (const userId of ids) {
    const user = DB.users.find((u) => u.id === userId);
    const bytes = Number(pendingTrafficBytes.get(userId) || 0);
    const uplink = Number(pendingUplinkBytes.get(userId) || 0);
    const downlink = Number(pendingDownlinkBytes.get(userId) || 0);
    const seen = Number(pendingLastSeen.get(userId) || 0);

    pendingTrafficBytes.delete(userId);
    pendingUplinkBytes.delete(userId);
    pendingDownlinkBytes.delete(userId);
    pendingLastSeen.delete(userId);

    if (!user) continue;
    if (bytes > 0) {
      user.used_bytes = Number(user.used_bytes || 0) + bytes;
      user.uplink_bytes = Number(user.uplink_bytes || 0) + uplink;
      user.downlink_bytes = Number(user.downlink_bytes !== undefined ? user.downlink_bytes : 0) + downlink;
      changed = true;
    }
    if (seen > Number(user.last_seen || 0)) {
      user.last_seen = seen;
      changed = true;
    }

    if (user.is_active === 1 && isUserExpired(user)) {
      user.is_active = 0;
      logSensitive('[QUOTA] Limit reached:', `${user.remark} total=${formatBytes(user.used_bytes)}`);
      closeUserConnections(user.id, 'quota exceeded');
      changed = true;
    }
  }

  if (changed) {
    scheduleRealtimeBroadcast();
    scheduleSaveDB(false);
  }
  return changed;
}

function getActiveUserByUuid(uuidBytes) {
  const uuidHex = uuidBytes.toString('hex');
  const user = DB.users.find((u) => String(u.uuid).replace(/-/g, '').toLowerCase() === uuidHex);
  if (!user) return null;
  if (user.is_active !== 1 || isUserExpiredEffective(user)) return null;
  return user;
}

function removeConnection(userId, connectionId, reason = 'removed') {
  const map = activeConnections.get(userId);
  if (!map) return false;
  const conn = map.get(connectionId);
  const existed = map.delete(connectionId);
  if (map.size === 0) activeConnections.delete(userId);
  if (existed) {
    releaseClientSlotIfUnused(userId, conn?.clientKey, connectionId);
    // Do not force dashboard offline if another socket for the same endpoint is
    // still alive. Duplicate WS/HTTP streams are common during reconnect/peaks and
    // forcing offline here caused online/offline flicker.
    if (conn?.clientKey && !hasConnectedEndpoint(userId, conn.clientKey)) {
      scheduleActiveClientOffline(userId, conn.clientKey, conn.kind === 'ws' ? 1 : ACTIVE_CLIENT_CLOSE_GRACE_MS, conn.kind === 'ws');
    }
    scheduleRealtimeBroadcast();
  }
  return existed;
}

function connectionTransportIsOpen(conn) {
  // A quiet but open tunnel is not stale. Unknown transport state must not
  // cause an otherwise valid connection to be closed solely for inactivity.
  if (typeof conn?.isOpen !== 'function') return true;
  try { return Boolean(conn.isOpen()); } catch (_) { return true; }
}

function pruneStaleConnections(userId, maxAge = ACTIVE_CONNECTION_STALE_MS) {
  const map = activeConnections.get(userId);
  if (!map) return 0;

  const now = Date.now();
  let removed = 0;
  for (const conn of Array.from(map.values())) {
    if (now - conn.lastSeen > maxAge && !connectionTransportIsOpen(conn)) {
      try { conn.closeFn('connection stale'); } catch (_) {}
      if (removeConnection(userId, conn.id, 'stale')) removed += 1;
    }
  }
  return removed;
}

function getActiveIpSet(userId) {
  pruneStaleConnections(userId, ACTIVE_CONNECTION_STALE_MS);
  const map = activeConnections.get(userId);
  if (!map) return new Set();
  return new Set(Array.from(map.values()).map((conn) => conn.ip).filter(Boolean));
}

function getActiveSessionCount(userId) {
  pruneStaleConnections(userId, ACTIVE_CONNECTION_STALE_MS);
  return activeConnections.get(userId)?.size || 0;
}

function shortHash(value, len = 16) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, len);
}

function normalizeUserAgent(value) {
  return String(value || '').toLowerCase().replace(/\s+/g, ' ').slice(0, 240);
}

function getUserAgentFamily(ua) {
  const v = normalizeUserAgent(ua);
  if (!v) return 'unknown';
  const families = [
    'hiddify', 'v2rayng', 'v2rayn', 'nekobox', 'nekoray', 'sing-box', 'singbox', 'shadowrocket',
    'streisand', 'foxray', 'sagernet', 'sager', 'clash', 'mihomo', 'surge', 'quantumult', 'loon',
    'curl', 'go-http-client', 'okhttp', 'python-requests'
  ];
  return families.find((x) => v.includes(x)) || v.split(/[\/\s(;]+/).filter(Boolean)[0] || 'unknown';
}

function getIpGroup(ip) {
  const h = normalizeIpAddress(ip);
  if (!h || h === 'unknown') return 'unknown';
  if (net.isIP(h) === 4) {
    const parts = h.split('.').map((x) => Number(x) & 255);
    if (parts.length !== 4) return h;
    const prefix = ACTIVE_CLIENT_IPV4_PREFIX;
    const ipNum = (((parts[0] << 24) >>> 0) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    const netNum = (ipNum & mask) >>> 0;
    return `${(netNum >>> 24) & 255}.${(netNum >>> 16) & 255}.${(netNum >>> 8) & 255}.${netNum & 255}/${prefix}`;
  }
  if (net.isIP(h) === 6) {
    const clean = h.toLowerCase();
    return clean.split(':').slice(0, 4).join(':') + '::/64';
  }
  return h;
}

function getConnectionDeviceMeta(req, ip, transport = 'unknown', target = {}) {
  const ua = String(req?.headers?.['user-agent'] || req?.headers?.['sec-ch-ua'] || '').slice(0, 300);
  const normalizedIp = normalizeIpAddress(ip || getClientIp(req) || 'unknown') || 'unknown';
  const ipGroup = getIpGroup(normalizedIp);
  const uaNorm = normalizeUserAgent(ua);
  const uaFamily = getUserAgentFamily(uaNorm);
  const uaHash = shortHash(uaNorm || uaFamily || 'unknown', 12);
  const command = Number(target.command || 0);
  const host = String(target.host || '').toLowerCase();
  const port = Number(target.port || 0);
  const category = detectDestinationCategory({ command, host, port });
  const role = String(target.role || 'active');
  // Active Client Cohort Engine:
  // Use IP prefix cohorts (IPv4 /24, IPv6 /64) instead of exact IP/UA/connection count.
  // During traffic peaks, clients may open many streams and PaaS/proxy headers or IPv6
  // privacy addresses can vary; cohorting collapses that noise into one online client.
  const identityBase = ipGroup && ipGroup !== 'unknown'
    ? `cohort|${ipGroup}`
    : `ip|${normalizedIp}`;
  return {
    ip: normalizedIp,
    ipGroup,
    ua: uaNorm,
    uaHash,
    uaFamily,
    transport: String(transport || 'unknown'),
    command,
    host,
    port,
    category,
    role,
    endpointKey: `ep_${shortHash(identityBase, 18)}`,
    createdAt: Date.now()
  };
}

function getDeviceMap(userId, create = true) {
  let map = activeDevices.get(userId);
  if (!map && create) {
    map = new Map();
    activeDevices.set(userId, map);
  }
  return map || null;
}

function getActivityMap(userId, create = true) {
  let map = activeClientActivity.get(userId);
  if (!map && create) {
    map = new Map();
    activeClientActivity.set(userId, map);
  }
  return map || null;
}

function touchActiveClient(userId, endpointKey, meta = {}) {
  if (!userId || !endpointKey) return;
  const map = getActivityMap(userId, true);
  const now = Date.now();
  const existing = map.get(endpointKey) || {
    firstActivity: now,
    lastActivity: 0,
    activityCount: 0,
    ip: meta.ip || 'unknown',
    ipGroup: meta.ipGroup || 'unknown',
    uaFamily: meta.uaFamily || 'unknown',
    transports: new Set(),
    exactEndpoints: new Map(),
    closeTimer: null
  };
  if (existing.closeTimer) {
    clearTimeout(existing.closeTimer);
    existing.closeTimer = null;
  }
  existing.lastActivity = now;
  existing.activityCount = Number(existing.activityCount || 0) + 1;
  if (!existing.exactEndpoints) existing.exactEndpoints = new Map();
  const exactKey = meta.ip ? `ip:${meta.ip}` : 'ip:unknown';
  const exact = existing.exactEndpoints.get(exactKey) || {
    ip: meta.ip || 'unknown',
    firstActivity: now,
    lastActivity: 0,
    activityCount: 0,
    uaFamily: meta.uaFamily || 'unknown',
    transports: new Set()
  };
  exact.lastActivity = now;
  exact.activityCount = Number(exact.activityCount || 0) + 1;
  if (meta.uaFamily) exact.uaFamily = meta.uaFamily;
  if (meta.transport) exact.transports.add(meta.transport);
  existing.exactEndpoints.set(exactKey, exact);
  if (meta.ip) existing.ip = meta.ip;
  if (meta.ipGroup) existing.ipGroup = meta.ipGroup;
  if (meta.uaFamily) existing.uaFamily = meta.uaFamily;
  if (meta.transport) existing.transports.add(meta.transport);
  map.set(endpointKey, existing);
  debugActive('touch', {
    userId,
    endpointKey,
    ip: existing.ip,
    ipGroup: existing.ipGroup,
    uaFamily: existing.uaFamily,
    transport: meta.transport || '',
    activityCount: existing.activityCount,
    activeCount: getActivityMap(userId, false)?.size || 0
  });
}

function scheduleActiveClientOffline(userId, endpointKey, delayMs = ACTIVE_CLIENT_CLOSE_GRACE_MS, force = false) {
  if (!userId || !endpointKey) return;
  debugActive('schedule-offline', { userId, endpointKey, delayMs, force });
  const map = getActivityMap(userId, false);
  const item = map?.get(endpointKey);
  if (!item) return;
  if (item.closeTimer) clearTimeout(item.closeTimer);
  item.closeTimer = setTimeout(() => {
    // Do not remove the dashboard endpoint if another socket/session with the
    // same endpoint is still connected, unless this is a liveness-forced offline
    // (e.g. WS pong disappeared while the proxy has not closed the socket yet).
    if (!force && hasConnectedEndpoint(userId, endpointKey)) return;
    const currentMap = getActivityMap(userId, false);
    const current = currentMap?.get(endpointKey);
    if (!current) return;
    currentMap.delete(endpointKey);
    debugActive('offline', { userId, endpointKey, force });
    if (currentMap.size === 0) activeClientActivity.delete(userId);
    scheduleRealtimeBroadcast();
  }, delayMs);
}

function pruneActiveClientActivity(userId) {
  const map = getActivityMap(userId, false);
  if (!map) return 0;
  const now = Date.now();
  let removed = 0;
  for (const [key, item] of Array.from(map.entries())) {
    if (now - Number(item.lastActivity || 0) > ACTIVE_CLIENT_TTL_MS) {
      if (item.closeTimer) clearTimeout(item.closeTimer);
      map.delete(key);
      debugActive('prune-ttl', { userId, endpointKey: key, age: now - Number(item.lastActivity || 0) });
      removed += 1;
    }
  }
  if (map.size === 0) activeClientActivity.delete(userId);
  if (removed) scheduleRealtimeBroadcast();
  return removed;
}

function getActiveClientActivityCount(userId) {
  pruneActiveClientActivity(userId);
  const map = getActivityMap(userId, false);
  if (!map) return 0;
  const now = Date.now();
  let count = 0;

  for (const [cohortKey, item] of map.entries()) {
    const fresh = now - Number(item.lastActivity || 0) <= ACTIVE_CLIENT_TTL_MS;
    const stableCohort = Number(item.activityCount || 0) >= 2 || now - Number(item.firstActivity || 0) >= ACTIVE_CLIENT_STABILIZE_MS;
    if (!fresh || !stableCohort) continue;

    count += 1;
  }
  return count;
}

function scoreDeviceCandidate(device, meta, now = Date.now()) {
  if (!device || !meta) return -999;
  let score = 0;
  const age = now - Number(device.lastSeen || device.firstSeen || 0);
  const sinceFirst = now - Number(device.firstSeen || now);
  const exactIp = device.ipSet?.has(meta.ip);
  const groupIp = device.ipGroupSet?.has(meta.ipGroup);
  const sameUa = device.uaHash && meta.uaHash && device.uaHash === meta.uaHash;
  const sameUaFamily = device.uaFamily && meta.uaFamily && device.uaFamily === meta.uaFamily;
  const unknownUaPair = (!device.uaFamily || device.uaFamily === 'unknown' || !meta.uaFamily || meta.uaFamily === 'unknown');
  const inClusterWindow = age < DEVICE_CLUSTER_WINDOW_MS;

  // Hard guard: never merge across completely different IP ranges.
  // Two connections from different /23 networks are almost certainly
  // different physical devices, even if they share the same browser UA.
  if (!exactIp && !groupIp) return -999;

  // Endpoint Cluster Lock: multiple WS/HTTP pipes/probes from the same endpoint burst
  // are almost always one physical client, even when one request has missing/slightly
  // different UA. This prevents one desktop/mobile app from becoming 2-4 clients.
  if (inClusterWindow && (exactIp || groupIp) && (sameUa || sameUaFamily || unknownUaPair)) score += 42;

  if (exactIp) score += 38;
  else if (groupIp) score += 20;

  if (sameUa) score += 38;
  else if (sameUaFamily && meta.uaFamily !== 'unknown') score += 18;
  else if (device.uaFamily !== 'unknown' && meta.uaFamily !== 'unknown') score -= 34;

  if (device.transportSet?.has(meta.transport)) score += 8;
  if (device.categorySet?.has(meta.category)) score += 8;
  if (device.state === 'draining') score += 28;
  if (age < 3000) score += 20;
  else if (age < DEVICE_RECENT_WINDOW_MS) score += 12;
  else if (age > DEVICE_STALE_MS) score -= 50;

  // A burst of multiple streams during the first seconds is usually one app opening WS/HTTP pipes.
  if (sinceFirst < 8000 && (exactIp || groupIp) && (sameUa || sameUaFamily)) score += 14;

  // If exact same UA/IP has active connections, strongly prefer grouping.
  if ((device.connections?.size || 0) > 0 && exactIp && sameUa) score += 20;
  return score;
}

function findBestDeviceCandidate(userId, meta) {
  const map = getDeviceMap(userId, false);
  if (!map || !meta) return null;
  const now = Date.now();
  let best = null;
  for (const device of map.values()) {
    if (device.state === 'offline') continue;
    const score = scoreDeviceCandidate(device, meta, now);
    if (!best || score > best.score) best = { device, score };
  }
  if (!best) return null;
  const threshold = best.device.state === 'draining' ? 48 : 55;
  return best.score >= threshold ? best : null;
}

function createDeviceState(userId, meta) {
  const now = Date.now();
  const id = meta?.endpointKey || `dev_${crypto.randomBytes(8).toString('hex')}`;
  return {
    id,
    userId,
    state: 'online',
    connections: new Set(),
    anchorConnections: new Set(),
    passiveConnections: new Set(),
    connectionRoles: new Map(),
    ipSet: new Set(meta?.ip ? [meta.ip] : []),
    ipGroupSet: new Set(meta?.ipGroup ? [meta.ipGroup] : []),
    uaHash: meta?.uaHash || 'unknown',
    uaFamily: meta?.uaFamily || 'unknown',
    transportSet: new Set(meta?.transport ? [meta.transport] : []),
    categorySet: new Set(meta?.category ? [meta.category] : []),
    recentDestinations: meta?.host ? [{ host: meta.host, port: meta.port, ts: now }] : [],
    firstSeen: now,
    lastSeen: now,
    lastAnchorSeen: meta?.role === 'passive' ? 0 : now,
    passiveOnlySince: 0,
    lastTrafficAt: 0,
    confidence: 1,
    closeTimer: null
  };
}

function updateDeviceState(device, meta, connectionId = '') {
  if (!device || !meta) return;
  const now = Date.now();
  clearTimeout(device.closeTimer);
  device.closeTimer = null;
  device.state = 'online';
  device.lastSeen = now;
  const role = meta.role === 'passive' ? 'passive' : 'active';
  if (connectionId) {
    device.connections.add(connectionId);
    device.connectionRoles.set(connectionId, role);
    if (role === 'passive') device.passiveConnections.add(connectionId);
    else {
      device.anchorConnections.add(connectionId);
      device.lastAnchorSeen = now;
      device.passiveOnlySince = 0;
    }
  }
  if (meta.ip) device.ipSet.add(meta.ip);
  if (meta.ipGroup) device.ipGroupSet.add(meta.ipGroup);
  if (meta.uaHash && device.uaHash === 'unknown') device.uaHash = meta.uaHash;
  if (meta.uaFamily && device.uaFamily === 'unknown') device.uaFamily = meta.uaFamily;
  if (meta.transport) device.transportSet.add(meta.transport);
  if (meta.category) device.categorySet.add(meta.category);
  if (meta.host) {
    device.recentDestinations.unshift({ host: meta.host, port: meta.port, ts: now });
    device.recentDestinations = device.recentDestinations.slice(0, 10);
  }
}

function attachDeviceConnection(userId, connectionId, meta = {}, preferredDeviceId = '') {
  const map = getDeviceMap(userId, true);
  const stableKey = preferredDeviceId || meta?.endpointKey || '';
  let device = stableKey ? map.get(stableKey) : null;
  // Check for a matching existing device before creating a new one.
  // This prevents CGNAT / multi-homed clients that appear from different
  // IP ranges from being counted as separate devices.
  if (!device) device = findBestDeviceCandidate(userId, meta)?.device || null;
  if (!device) {
    device = createDeviceState(userId, meta);
    map.set(device.id, device);
  }
  updateDeviceState(device, meta, connectionId);
  scheduleRealtimeBroadcast();
  return device.id;
}

function refreshClientSlot(userId, clientKey, traffic = false) {
  if (!clientKey) return;
  const device = getDeviceMap(userId, false)?.get(clientKey);
  if (!device) return;
  const now = Date.now();
  device.lastSeen = now;
  if (traffic) {
    device.lastTrafficAt = now;
    if ((device.anchorConnections?.size || 0) > 0) device.lastAnchorSeen = now;
  }
  if (device.state === 'draining' && ((device.anchorConnections?.size || 0) > 0)) {
    clearTimeout(device.closeTimer);
    device.closeTimer = null;
    device.state = 'online';
    device.passiveOnlySince = 0;
    scheduleRealtimeBroadcast();
  }
}

function pruneClientSlots(userId) {
  const map = getDeviceMap(userId, false);
  if (!map) return 0;
  const now = Date.now();
  let removed = 0;
  for (const [id, device] of Array.from(map.entries())) {
    const anchors = device.anchorConnections?.size || 0;
    const passives = device.passiveConnections?.size || 0;
    if (anchors === 0 && passives > 0 && device.state !== 'draining') {
      if (!device.passiveOnlySince) device.passiveOnlySince = now;
      if (now - Number(device.passiveOnlySince || now) > DEVICE_PASSIVE_DRAIN_MS) {
        scheduleDeviceOffline(userId, id, 1);
      }
      continue;
    }
    if ((device.connections?.size || 0) === 0 && device.state !== 'draining') {
      if (now - Number(device.lastSeen || 0) > DEVICE_DRAINING_MS) {
        clearTimeout(device.closeTimer);
        map.delete(id);
        removed += 1;
      }
      continue;
    }
    if (now - Number(device.lastSeen || 0) > DEVICE_STALE_MS) {
      clearTimeout(device.closeTimer);
      map.delete(id);
      removed += 1;
    }
  }
  if (map.size === 0) activeDevices.delete(userId);
  if (removed) scheduleRealtimeBroadcast();
  return removed;
}

function getClientSlotCount(userId) {
  // Active Client v3: count only endpoints with very recent real activity or WS pong.
  // This intentionally ignores long-open/stuck sockets so dashboard changes within ~2-3s.
  return getActiveClientActivityCount(userId);
}

function makeClientKey(ip) {
  return `ip:${normalizeIpAddress(ip) || 'unknown'}`;
}

function getConnectedEndpointCount(userId) {
  pruneStaleConnections(userId, ACTIVE_CONNECTION_STALE_MS);
  const map = activeConnections.get(userId);
  if (!map) return 0;
  const keys = new Set();
  for (const conn of map.values()) {
    if (conn?.clientKey) keys.add(conn.clientKey);
  }
  return keys.size;
}

function hasConnectedEndpoint(userId, clientKey) {
  if (!clientKey) return false;
  const map = activeConnections.get(userId);
  if (!map) return false;
  for (const conn of map.values()) {
    if (conn?.clientKey === clientKey) return true;
  }
  return false;
}

function hasConnectedEndpointExcept(userId, clientKey, exceptConnectionId = '') {
  if (!clientKey) return false;
  const map = activeConnections.get(userId);
  if (!map) return false;
  for (const conn of map.values()) {
    if (conn?.id !== exceptConnectionId && conn?.clientKey === clientKey) return true;
  }
  return false;
}

function canAcceptUserSession(user, clientKey) {
  const limit = Number(user.connection_limit || user.ip_limit || 0);
  if (!limit || limit <= 0) return true;
  // Rollback architecture: connection admission/client limit must be conservative
  // and independent from the fast dashboard activity TTL. Otherwise HTTP packet-up
  // streams can be rejected when the UI activity window expires.
  if (clientKey && hasConnectedEndpoint(user.id, clientKey)) return true;
  return getConnectedEndpointCount(user.id) < limit;
}

function scheduleDeviceOffline(userId, clientKey, delayMs) {
  const device = getDeviceMap(userId, false)?.get(clientKey);
  if (!device) return;
  clearTimeout(device.closeTimer);
  device.state = 'draining';
  device.closeTimer = setTimeout(() => {
    const current = getDeviceMap(userId, false)?.get(clientKey);
    if (!current) return;
    if ((current.anchorConnections?.size || 0) > 0) {
      current.state = 'online';
      current.closeTimer = null;
      return;
    }
    const currentMap = getDeviceMap(userId, false);
    currentMap?.delete(clientKey);
    if (currentMap && currentMap.size === 0) activeDevices.delete(userId);
    scheduleRealtimeBroadcast();
  }, delayMs);
  scheduleRealtimeBroadcast();
}

function releaseClientSlotIfUnused(userId, clientKey, connectionId) {
  if (!clientKey) return;
  const map = getDeviceMap(userId, false);
  const device = map?.get(clientKey);
  if (!device) return;
  if (connectionId) {
    device.connections.delete(connectionId);
    const role = device.connectionRoles?.get(connectionId) || 'active';
    device.connectionRoles?.delete(connectionId);
    if (role === 'passive') device.passiveConnections?.delete(connectionId);
    else device.anchorConnections?.delete(connectionId);
  }
  const now = Date.now();
  device.lastSeen = now;
  const anchors = device.anchorConnections?.size || 0;
  const passives = device.passiveConnections?.size || 0;
  if (anchors === 0) {
    if (!device.passiveOnlySince) device.passiveOnlySince = now;
    scheduleDeviceOffline(userId, clientKey, passives > 0 ? DEVICE_PASSIVE_DRAIN_MS : DEVICE_DRAINING_MS);
    return;
  }
  device.state = 'online';
  device.passiveOnlySince = 0;
  scheduleRealtimeBroadcast();
}

function scheduleWsDuplicateCohortCleanup(userId, clientKey, currentConnectionId) {
  // Data-plane safety: do not close WebSocket connections just because several
  // sockets belong to the same active-client cohort. Apps like Telegram open
  // multiple parallel TCP flows over WS; closing "duplicates" causes
  // reconnect loops (Connecting/Connected). Active Client counting is cohort-based
  // and does not require destructive WS cleanup.
  return;
}

function trimXhttpCohortConnections(userId) {
  const map = activeConnections.get(userId);
  if (!map) return 0;
  const now = Date.now();
  // Most sessions are open. Avoid sorting every large live cohort twice a
  // second just to discover there is nothing eligible for cleanup.
  let hasClosedCandidate = false;
  for (const conn of map.values()) {
    if (conn.kind === 'xhttp' && !connectionTransportIsOpen(conn) &&
        now - Number(conn.lastDataAt || conn.createdAt || 0) >= XHTTP_MIN_IDLE_BEFORE_TRIM_MS) {
      hasClosedCandidate = true;
      break;
    }
  }
  if (!hasClosedCandidate) return 0;
  const groups = new Map();

  for (const conn of map.values()) {
    if (conn.kind !== 'xhttp' || !conn.clientKey) continue;
    if (!groups.has(conn.clientKey)) groups.set(conn.clientKey, []);
    groups.get(conn.clientKey).push(conn);
  }

  let trimmed = 0;
  for (const [clientKey, conns] of groups.entries()) {
    if (conns.length <= XHTTP_MAX_CONNECTIONS_PER_COHORT) continue;

    // Keep newest / recently data-active streams first. A long-lived quiet
    // session is still valid: only trim one whose transport is already closed.
    const rankedNewest = conns.slice().sort((a, b) => {
      const aActive = Number(a.lastDataAt || a.createdAt || 0);
      const bActive = Number(b.lastDataAt || b.createdAt || 0);
      if (bActive !== aActive) return bActive - aActive;
      return Number(b.createdAt || 0) - Number(a.createdAt || 0);
    });
    const protectedIds = new Set(rankedNewest.slice(0, XHTTP_MAX_CONNECTIONS_PER_COHORT).map((conn) => conn.id));
    const candidates = rankedNewest
      .slice(XHTTP_MAX_CONNECTIONS_PER_COHORT)
      .filter((conn) => !connectionTransportIsOpen(conn) &&
        now - Number(conn.lastDataAt || conn.createdAt || 0) >= XHTTP_MIN_IDLE_BEFORE_TRIM_MS)
      .sort((a, b) => Number(a.lastDataAt || a.createdAt || 0) - Number(b.lastDataAt || b.createdAt || 0));

    let currentSize = conns.length;
    for (const conn of candidates) {
      if (currentSize <= XHTTP_MAX_CONNECTIONS_PER_COHORT) break;
      if (protectedIds.has(conn.id)) continue;
      debugActive('stream-trim-idle', {
        userId,
        endpointKey: clientKey,
        connectionId: conn.id,
        idleFor: now - Number(conn.lastDataAt || conn.createdAt || 0),
        currentSize,
        limit: XHTTP_MAX_CONNECTIONS_PER_COHORT
      });
      try { conn.closeFn('xhttp idle cohort trim'); } catch (_) {}
      if (removeConnection(userId, conn.id, 'xhttp idle cohort trim')) {
        trimmed += 1;
        currentSize -= 1;
      }
    }
  }

  return trimmed;
}

function registerConnection(userId, closeFn, meta = {}) {
  if (!activeConnections.has(userId)) activeConnections.set(userId, new Map());
  const map = activeConnections.get(userId);
  const id = crypto.randomBytes(8).toString('hex');
  const deviceMeta = meta.deviceMeta || {
    ip: normalizeIpAddress(meta.ip || 'unknown') || 'unknown',
    ipGroup: getIpGroup(meta.ip || 'unknown'),
    ua: '',
    uaHash: 'unknown',
    uaFamily: 'unknown',
    transport: String(meta.kind || 'unknown'),
    command: 0,
    host: '',
    port: 0,
    category: 'general',
    createdAt: Date.now()
  };
  const deviceKey = attachDeviceConnection(userId, id, deviceMeta, meta.clientKey || deviceMeta.endpointKey || '');
  touchActiveClient(userId, deviceKey, deviceMeta);
  const conn = {
    id,
    ip: String(deviceMeta.ip || meta.ip || 'unknown'),
    clientKey: deviceKey,
    kind: String(meta.kind || deviceMeta.transport || 'unknown'),
    closeFn,
    isOpen: typeof meta.isOpen === 'function' ? meta.isOpen : null,
    createdAt: Date.now(),
    lastSeen: Date.now(),
    lastDataAt: 0,
    lastPongAt: Date.now(),
    wsDashboardOffline: false
  };
  map.set(id, conn);
  if (conn.kind === 'ws') scheduleWsDuplicateCohortCleanup(userId, conn.clientKey, id);
  scheduleRealtimeBroadcast();

  const unregister = () => {
    removeConnection(userId, id, 'unregister');
  };
  unregister.touchLiveness = () => {
    const current = activeConnections.get(userId);
    const item = current?.get(id);
    if (item) item.lastSeen = Date.now();
  };
  unregister.touch = () => {
    const current = activeConnections.get(userId);
    const item = current?.get(id);
    if (item) {
      const now = Date.now();
      // Client-originated heartbeat/activity renews dashboard activity. Server-only
      // keepalive should call touchLiveness() instead so HTTP remains stable without
      // keeping the UI online forever.
      item.lastSeen = now;
      refreshClientSlot(userId, item.clientKey);
      touchActiveClient(userId, item.clientKey, { ip: item.ip, transport: item.kind });
    }
  };
  unregister.touchData = () => {
    const current = activeConnections.get(userId);
    const item = current?.get(id);
    if (item) {
      const now = Date.now();
      item.lastSeen = now;
      item.lastDataAt = now;
      refreshClientSlot(userId, item.clientKey, true);
      touchActiveClient(userId, item.clientKey, { ip: item.ip, transport: item.kind });
    }
  };
  unregister.markPong = () => {
    const current = activeConnections.get(userId);
    const item = current?.get(id);
    if (item) {
      const now = Date.now();
      item.lastSeen = now;
      item.lastPongAt = now;
      item.wsDashboardOffline = false;
      // WS pong is the standard lightweight client heartbeat. It keeps the
      // dashboard online while a client is connected but idle; missing pong still
      // triggers fast dashboard-offline via Hybrid WS Fast Liveness.
      touchActiveClient(userId, item.clientKey, { ip: item.ip, transport: item.kind });
    }
  };
  unregister.markWsDashboardOffline = () => {
    const current = activeConnections.get(userId);
    const item = current?.get(id);
    if (item) item.wsDashboardOffline = true;
  };
  unregister.id = id;
  unregister.clientKey = conn.clientKey;
  return unregister;
}

function closeUserConnections(userId, reason = 'user disabled') {
  const map = activeConnections.get(userId);
  if (!map) return;
  for (const conn of Array.from(map.values())) {
    try { conn.closeFn(reason); } catch (_) {}
    removeConnection(userId, conn.id, reason);
  }
}

function forceClearUserConnections(userId, reason = 'connections cleared') {
  const map = activeConnections.get(userId);
  if (map) {
    for (const conn of Array.from(map.values())) {
      try { conn.closeFn(reason); } catch (_) {}
    }
  }
  activeConnections.delete(userId);
  const deviceMap = activeDevices.get(userId);
  if (deviceMap) {
    for (const device of deviceMap.values()) clearTimeout(device.closeTimer);
  }
  activeDevices.delete(userId);
  const activityMap = activeClientActivity.get(userId);
  if (activityMap) {
    for (const item of activityMap.values()) clearTimeout(item.closeTimer);
  }
  activeClientActivity.delete(userId);
  scheduleRealtimeBroadcast();
}

function markUserDataActivity(userId) {
  const map = activeConnections.get(userId);
  if (!map) return;
  const now = Date.now();
  for (const conn of map.values()) {
    conn.lastSeen = now;
    conn.lastDataAt = now;
    refreshClientSlot(userId, conn.clientKey, true);
    touchActiveClient(userId, conn.clientKey, { ip: conn.ip, transport: conn.kind });
  }
}

function updateTraffic(user, bytes, direction = 'total', touchActivity = null) {
  if (!user || !bytes || bytes <= 0) return;

  // Touch only the connection/session that actually moved bytes. Previously we
  // refreshed every connection for the user, which could keep disconnected
  // client slots alive while another device was still passing traffic.
  if (typeof touchActivity === 'function') touchActivity();
  else markUserDataActivity(user.id);

  // Fast data-plane path: only increment in-memory counters here.
  // Expensive UI/DB/quota work is committed in a 1s batch by flushTrafficBuffers().
  trafficCurrentMinuteBytes += bytes;
  pendingTrafficBytes.set(user.id, getPendingTraffic(user.id) + bytes);
  if (direction === 'uplink') pendingUplinkBytes.set(user.id, getPendingUplink(user.id) + bytes);
  else if (direction === 'downlink') pendingDownlinkBytes.set(user.id, getPendingDownlink(user.id) + bytes);
  pendingLastSeen.set(user.id, Date.now());

  // Enforce quota promptly when the buffered total crosses the limit.
  if (user.traffic_limit > 0 && getEffectiveUsedBytes(user) >= user.traffic_limit) {
    flushTrafficBuffers();
  }
}

function uuidToBytes(uuid) {
  const hex = String(uuid || '').replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) return null;
  return Buffer.from(hex, 'hex');
}

// Close frames are visible on the wire and the internal reason strings
// ("bad client request", "client limit exceeded", ...) identify the software.
// Only the close code is sent unless WS_CLOSE_REASON_DETAIL=1 is set.
const WS_CLOSE_REASON_DETAIL = process.env.WS_CLOSE_REASON_DETAIL === '1' ||
  (process.env.WS_CLOSE_REASON_DETAIL !== '0' && !PRODUCTION_RUNTIME && process.env.NODE_ENV !== 'test');
function safeCloseWebSocket(ws, code = 1000, reason = '') {
  if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
    try { ws.close(code, WS_CLOSE_REASON_DETAIL ? reason : ''); } catch (_) {}
  }
}

function destroySocket(socket) {
  if (socket && !socket.destroyed) {
    try { socket.destroy(); } catch (_) {}
  }
}

function closeUdpSocket(socket) {
  if (socket) {
    try { socket.close(); } catch (_) {}
  }
}

// Used by HTTP and MUX uploads. A false return from socket.write means the
// producer must wait for drain; continuing to write would buffer without limit.
function waitForSocketEvent(socket, event) {
  return new Promise((resolve, reject) => {
    if (!socket || socket.destroyed) return reject(new Error('remote socket closed'));
    const cleanup = () => {
      socket.removeListener(event, onReady);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    };
    const onReady = () => { cleanup(); resolve(); };
    const onError = (err) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error('remote socket closed')); };
    socket.once(event, onReady);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

function writeSocketWithBackpressure(socket, data) {
  if (!socket || socket.destroyed) return Promise.reject(new Error('remote socket closed'));
  try {
    return socket.write(data) ? Promise.resolve() : waitForSocketEvent(socket, 'drain');
  } catch (err) {
    return Promise.reject(err);
  }
}

function isForbiddenTarget(host, port) {
  const h = String(host || '').toLowerCase();
  if (!h || port <= 0 || port > 65535) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '0.0.0.0' || h === '::' || h === '::1') return true;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  return false;
}

function getBoosterProfile(profileName) {
  if (!SMART_BOOSTER_ENABLED) return BOOSTER_PROFILE_BALANCED;
  if (profileName === 'latency') return BOOSTER_PROFILE_LATENCY;
  if (profileName === 'speed') return BOOSTER_PROFILE_SPEED;
  if (profileName === 'stable') return BOOSTER_PROFILE_STABLE;
  return BOOSTER_PROFILE_BALANCED;
}

function getDestinationKey(host, port) {
  const h = String(host || '').trim().toLowerCase();
  return `${h}:${Number(port || 0)}`;
}

function getDestinationMemory(host, port, create = true) {
  const key = getDestinationKey(host, port);
  let mem = boosterDestMemory.get(key);
  if (!mem && create) {
    mem = {
      key,
      host: String(host || '').trim().toLowerCase(),
      port: Number(port || 0),
      success: 0,
      errors: 0,
      connectAvgMs: 0,
      preferredFamily: 0,
      category: 'general',
      lastProfile: 'balanced',
      badAddresses: new Map(),
      lastSeen: Date.now()
    };
    boosterDestMemory.set(key, mem);
    trimDestinationMemory();
  }
  if (mem) mem.lastSeen = Date.now();
  return mem || null;
}

function trimDestinationMemory() {
  const now = Date.now();
  for (const [key, mem] of Array.from(boosterDestMemory.entries())) {
    if (!mem || now - Number(mem.lastSeen || 0) > 6 * 60 * 60 * 1000) boosterDestMemory.delete(key);
  }
  while (boosterDestMemory.size > BOOSTER_DEST_MEMORY_MAX) {
    let oldestKey = '';
    let oldestSeen = Infinity;
    for (const [key, mem] of boosterDestMemory.entries()) {
      const seen = Number(mem.lastSeen || 0);
      if (seen < oldestSeen) { oldestSeen = seen; oldestKey = key; }
    }
    if (!oldestKey) break;
    boosterDestMemory.delete(oldestKey);
  }
}

function cleanBadAddresses(mem) {
  if (!mem || !mem.badAddresses) return;
  const now = Date.now();
  for (const [address, until] of Array.from(mem.badAddresses.entries())) {
    if (Number(until || 0) <= now) mem.badAddresses.delete(address);
  }
}

function isAddressTemporarilyBad(mem, address) {
  if (!mem || !address) return false;
  cleanBadAddresses(mem);
  return Number(mem.badAddresses?.get(address) || 0) > Date.now();
}

function markBoosterConnectSuccess(host, port, address, elapsedMs) {
  if (!SMART_BOOSTER_ENABLED) return;
  const mem = getDestinationMemory(host, port, true);
  if (!mem) return;
  mem.success += 1;
  mem.lastSeen = Date.now();
  mem.errors = Math.max(0, Number(mem.errors || 0) - 1);
  const elapsed = Math.max(1, Number(elapsedMs || 0));
  mem.connectAvgMs = mem.connectAvgMs ? Math.round((mem.connectAvgMs * 0.75) + (elapsed * 0.25)) : elapsed;
  const family = net.isIP(address);
  if (family === 4 || family === 6) mem.preferredFamily = family;
  if (address && mem.badAddresses) mem.badAddresses.delete(address);
}

function markBoosterConnectFailure(host, port, address = '', err = null) {
  if (!SMART_BOOSTER_ENABLED) return;
  const mem = getDestinationMemory(host, port, true);
  if (!mem) return;
  mem.errors += 1;
  mem.lastSeen = Date.now();
  if (address && mem.badAddresses) mem.badAddresses.set(address, Date.now() + BOOSTER_BAD_ADDRESS_TTL_MS);
  if (mem.errors >= 3) {
    // Smart failure recovery: force a fresh DNS answer after repeated failures.
    boosterDnsCache.delete(String(host || '').trim().toLowerCase());
  }
}

function detectDestinationCategory(requestOrTarget) {
  const command = Number(requestOrTarget?.command || 0);
  const port = Number(requestOrTarget?.port || 0);
  const host = String(requestOrTarget?.host || '').toLowerCase();

  if (command === 0x02) return 'game';
  if (command === 0x03) return 'mux';
  if ([53, 123, 500, 4500, 3478, 3479, 3480, 3074, 27015, 27031, 27036, 3659, 5222, 5223].includes(port)) return 'game';
  if (/(game|steam|xbox|playstation|psn|epicgames|riot|valorant|pubg|callofduty|activision|ea\.com|easports|fortnite|garena|roblox|ubisoft|battle\.net)/i.test(host)) return 'game';
  if (/(googlevideo|youtube|ytimg|netflix|nflxvideo|cloudfront|akamai|fastly|cdn|video|media|download|telegram|whatsapp|instagram|tiktok)/i.test(host)) return 'download';
  if (port === 80 || port === 443 || port === 8080 || port === 8443) return 'web';
  return 'general';
}

function chooseBoosterProfile(request, transport = 'ws') {
  if (!SMART_BOOSTER_ENABLED || !request) return BOOSTER_PROFILE_BALANCED;
  const category = detectDestinationCategory(request);
  const mem = getDestinationMemory(request.host, request.port, true);
  if (mem) {
    mem.category = category;
  }

  let profile = BOOSTER_PROFILE_BALANCED;
  if (category === 'game') profile = BOOSTER_PROFILE_LATENCY;
  else if (category === 'download' || category === 'web') profile = BOOSTER_PROFILE_SPEED;
  else if (category === 'mux') profile = transport === 'xhttp' ? BOOSTER_PROFILE_STABLE : BOOSTER_PROFILE_BALANCED;

  // Per-destination memory: repeated failures prefer stability over raw speed.
  if (mem && Number(mem.errors || 0) >= 2 && profile.name === 'speed') profile = BOOSTER_PROFILE_STABLE;
  if (mem && Number(mem.errors || 0) >= 4) profile = BOOSTER_PROFILE_STABLE;
  if (mem) mem.lastProfile = profile.name;
  return profile;
}

function describeBoosterProfile(profile) {
  return SMART_BOOSTER_ENABLED ? `booster=${profile?.name || 'balanced'}` : 'booster=off';
}

function trimBoosterDnsCache() {
  if (boosterDnsCache.size <= BOOSTER_DNS_CACHE_MAX) return;
  const now = Date.now();
  for (const [key, entry] of Array.from(boosterDnsCache.entries())) {
    if (!entry || entry.expiresAt <= now) boosterDnsCache.delete(key);
  }
  while (boosterDnsCache.size > BOOSTER_DNS_CACHE_MAX) {
    const first = boosterDnsCache.keys().next().value;
    if (!first) break;
    boosterDnsCache.delete(first);
  }
}

function sortBoosterAddresses(addresses, profile, family = 0, host = '', port = 0) {
  const mem = getDestinationMemory(host, port, false);
  cleanBadAddresses(mem);
  const wantedFamily = Number(family || 0);
  const source = (Array.isArray(addresses) ? addresses.slice() : []).filter((a) =>
    a && a.address && (!(wantedFamily === 4 || wantedFamily === 6) || Number(a.family || net.isIP(a.address)) === wantedFamily));
  let list = source.filter((a) => !isAddressTemporarilyBad(mem, a.address));
  if (!list.length) list = source;
  // A requested address family is a constraint, not a preference. In
  // particular, udp4 cannot send an IPv6 answer selected by round-robin.
  const preferredFamily = wantedFamily || Number(mem?.preferredFamily || 0);

  if (preferredFamily === 4 || preferredFamily === 6) {
    list.sort((a, b) => (a.family === preferredFamily ? 0 : 1) - (b.family === preferredFamily ? 0 : 1));
  } else if (profile?.name === 'latency') {
    // Latency mode prefers IPv4 first on most PaaS networks; speed/stable keep resolver order.
    list.sort((a, b) => (a.family === 4 ? 0 : 1) - (b.family === 4 ? 0 : 1));
  }

  // Warm memory: if a family has a good average connect time, keep it first.
  if (mem?.connectAvgMs && mem.preferredFamily) {
    list.sort((a, b) => (a.family === mem.preferredFamily ? 0 : 1) - (b.family === mem.preferredFamily ? 0 : 1));
  }
  return list;
}

function getCachedBoosterAddresses(hostname) {
  const key = String(hostname || '').toLowerCase();
  const entry = boosterDnsCache.get(key);
  if (!entry || entry.expiresAt <= Date.now() || !Array.isArray(entry.addresses) || !entry.addresses.length) {
    boosterDnsCache.delete(key);
    return null;
  }
  return entry;
}

function setCachedBoosterAddresses(hostname, addresses) {
  const key = String(hostname || '').toLowerCase();
  boosterDnsCache.set(key, { hostname: key, expiresAt: Date.now() + BOOSTER_DNS_TTL_MS, addresses, next: 0 });
  trimBoosterDnsCache();
  return boosterDnsCache.get(key);
}

function selectBoosterAddress(entry, profile, family = 0, port = 0) {
  const sorted = sortBoosterAddresses(entry.addresses, profile, family, entry.hostname, port);
  if (!sorted.length) return null;
  const idx = Math.abs(Number(entry.next || 0)) % sorted.length;
  entry.next = idx + 1;
  return sorted[idx];
}

function safeBoosterAddresses(records, port) {
  return (Array.isArray(records) ? records : []).map((record) => {
    const address = normalizeIpAddress(record?.address);
    // Normalization can turn an IPv4-mapped IPv6 answer into IPv4, so trust
    // the resulting address rather than the original DNS family field.
    return { address, family: net.isIP(address) };
  }).filter((record) => record.family && !isForbiddenTarget(record.address, port) && !isPrivateOrProxyIp(record.address));
}

function makeSmartDnsLookup(port, profile) {
  return (hostname, options, callback) => {
    const cb = typeof callback === 'function' ? callback : options;
    const opts = typeof options === 'object' && options ? options : {};
    const host = String(hostname || '').trim();
    const family = Number(opts.family || 0);
    const directFamily = net.isIP(host);

    if (directFamily) {
      if (isForbiddenTarget(host, port) || isPrivateOrProxyIp(host)) return cb(new Error(`forbidden resolved target: ${host}:${port}`));
      if (opts.all) return cb(null, [{ address: host, family: directFamily }]);
      return cb(null, host, directFamily);
    }

    const cached = getCachedBoosterAddresses(host);
    if (cached) {
      const addresses = sortBoosterAddresses(cached.addresses, profile, family, host, port);
      if (opts.all && addresses.length) return cb(null, addresses);
      const selected = selectBoosterAddress(cached, profile, family, port);
      if (selected) return cb(null, selected.address, selected.family);
    }

    dns.lookup(host, { all: true, verbatim: false }).then((records) => {
      const safe = safeBoosterAddresses(records, port);

      if (!safe.length) throw new Error(`no public address for ${host}`);
      const entry = setCachedBoosterAddresses(host, safe);
      const addresses = sortBoosterAddresses(entry.addresses, profile, family, host, port);
      if (!addresses.length) throw new Error(`no public address for requested family ${family}: ${host}`);
      if (opts.all) return cb(null, addresses);
      const selected = selectBoosterAddress(entry, profile, family, port) || addresses[0];
      return cb(null, selected.address, selected.family);
    }).catch((err) => cb(err));
  };
}

function resolveBoostedAddress(hostname, port, profile = BOOSTER_PROFILE_BALANCED, family = 0) {
  const host = String(hostname || '').trim();
  const directFamily = net.isIP(host);
  if (directFamily) {
    if (isForbiddenTarget(host, port) || isPrivateOrProxyIp(host)) {
      return Promise.reject(new Error(`forbidden resolved target: ${host}:${port}`));
    }
    if ((family === 4 || family === 6) && family !== directFamily) {
      return Promise.reject(new Error(`address family mismatch for ${host}`));
    }
    return Promise.resolve(host);
  }

  const cached = getCachedBoosterAddresses(host);
  if (cached) {
    const selected = selectBoosterAddress(cached, profile, family, port);
    if (selected) return Promise.resolve(selected.address);
  }

  return dns.lookup(host, { all: true, verbatim: false }).then((records) => {
    const safe = safeBoosterAddresses(records, port);
    if (!safe.length) throw new Error(`no public address for ${host}`);
    const entry = setCachedBoosterAddresses(host, safe);
    const selected = selectBoosterAddress(entry, profile, family, port);
    if (!selected) throw new Error(`no address for ${host}`);
    return selected.address;
  });
}

function createBoostedUdpTransport(host, port, profile, { onMessage, onError, onClose } = {}) {
  let socket = null;
  let ready = null;
  let closed = false;
  let pendingBytes = 0;
  let pendingPackets = 0;
  const maxPendingBytes = LOW_MEMORY_MODE ? 128 * 1024 : 1024 * 1024;
  const maxPendingPackets = LOW_MEMORY_MODE ? 256 : 512;

  function ensureSocket() {
    if (ready) return ready;
    const literalFamily = net.isIP(host);
    // Prefer IPv4 for dual-stack names on typical PaaS networks, but an
    // IPv6-only name must get an actual udp6 socket rather than a mismatched
    // udp4 send. Both resolutions retain the same public-address checks.
    const firstFamily = literalFamily === 6 ? 6 : 4;
    let address = resolveBoostedAddress(host, port, profile, firstFamily);
    if (!literalFamily) address = address.catch(() => closed ? null : resolveBoostedAddress(host, port, profile, 6));
    ready = address.then((resolved) => {
      if (closed) return null;
      const family = net.isIP(resolved);
      socket = dgram.createSocket(family === 6 ? 'udp6' : 'udp4');
      socket.on('message', (message) => { if (!closed) onMessage?.(message); });
      socket.on('error', (err) => { if (!closed) onError?.(err); });
      socket.on('close', () => { if (!closed) onClose?.(); });
      // Pin the validated DNS answer for the lifetime of this UDP flow.
      // Rotating addresses per datagram breaks stateful UDP protocols.
      return { socket, address: resolved };
    });
    return ready;
  }

  return {
    send(packet) {
      // DNS and OS sends are asynchronous. Bound retained datagrams while a
      // lookup/socket is slow; dropping UDP is preferable to unbounded memory.
      if (closed) return Promise.resolve(false);
      if (pendingPackets >= maxPendingPackets || pendingBytes + packet.length > maxPendingBytes) {
        udpDrops.uplink_queue_full += 1;
        return Promise.resolve(false);
      }
      // The parser may pass a view into a much larger WS/HTTP buffer. Copy the
      // datagram so a small pending packet cannot retain the whole frame.
      const payload = Buffer.from(packet);
      pendingPackets += 1;
      pendingBytes += payload.length;
      return ensureSocket().then((target) => {
        if (!target || closed) return false;
        return new Promise((resolve, reject) => {
          try {
            target.socket.send(payload, port, target.address, (err) => {
              if (err) {
                err.udpAddress = target.address;
                reject(err);
              } else resolve(true);
            });
          } catch (err) {
            err.udpAddress = target.address;
            reject(err);
          }
        });
      }).finally(() => {
        pendingPackets -= 1;
        pendingBytes -= payload.length;
      });
    },
    close() {
      if (closed) return;
      closed = true;
      closeUdpSocket(socket);
    }
  };
}

function adaptXhttpDownlinkProfile(session, pressureBytes = 0) {
  if (!SMART_BOOSTER_ENABLED || !session || !session.boosterProfile) return;
  const profile = session.boosterProfile;
  const limit = profile.xhttpDownlinkBufferLimit || MAX_XHTTP_DOWNLINK_BUFFER;
  if (pressureBytes > limit * 0.7 && profile.name === 'speed') {
    session.boosterProfile = BOOSTER_PROFILE_STABLE;
    if (session.kind === 'xhttp') logSensitive('[BOOSTER] Stream adapted:', `sid=${session.sessionId} speed->stable pressure=${formatBytes(pressureBytes)}`);
  } else if (pressureBytes > limit * 0.9 && profile.name === 'stable') {
    session.boosterProfile = BOOSTER_PROFILE_BALANCED;
    if (session.kind === 'xhttp') logSensitive('[BOOSTER] Stream adapted:', `sid=${session.sessionId} stable->balanced pressure=${formatBytes(pressureBytes)}`);
  }
}

function createBoostedTcpConnection(host, port, profile = BOOSTER_PROFILE_BALANCED) {
  const p = profile || BOOSTER_PROFILE_BALANCED;
  const mem = getDestinationMemory(host, port, true);
  const attemptTimeout = mem?.connectAvgMs
    ? Math.max(75, Math.min(p.autoSelectFamilyAttemptTimeout || 250, Math.round(mem.connectAvgMs * 0.65)))
    : (p.autoSelectFamilyAttemptTimeout || 250);
  const options = {
    host,
    port,
    allowHalfOpen: false,
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: attemptTimeout,
    highWaterMark: p.socketHighWaterMark || 64 * 1024,
    lookup: makeSmartDnsLookup(port, p)
  };
  const startedAt = Date.now();
  const socket = net.createConnection(options);
  let connected = false;
  socket.once('connect', () => {
    connected = true;
    markBoosterConnectSuccess(host, port, socket.remoteAddress || '', Date.now() - startedAt);
  });
  socket.once('error', (err) => {
    if (!connected) markBoosterConnectFailure(host, port, socket.remoteAddress || '', err);
  });
  return socket;
}

function incompleteVlessRequest(message) {
  const err = new Error(message);
  err.code = 'REQUEST_INCOMPLETE';
  return err;
}

function parseVlessRequest(buffer, options = {}) {
  const allowUdp = options.allowUdp === true;
  const allowMux = options.allowMux === true;
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  if (buffer.length < 18) throw incompleteVlessRequest(`request too short: ${buffer.length}`);

  let offset = 0;
  const version = buffer[offset++];
  const uuidBytes = buffer.subarray(offset, offset + 16);
  const user = getActiveUserByUuid(uuidBytes);
  if (!user) throw new Error('invalid, inactive, or expired uuid');
  offset += 16;

  const optLen = buffer[offset++];
  if (buffer.length < offset + optLen + 1) throw incompleteVlessRequest('incomplete options or command');
  offset += optLen;

  const command = buffer[offset++];
  if (command !== 0x01 && command !== 0x02 && command !== 0x03) {
    throw new Error(`unsupported command: ${command}`);
  }
  if (command === 0x02 && !allowUdp) {
    throw new Error('UDP is not supported on this transport yet; use WebSocket UDP or disable UDP/xudp in client');
  }
  // A MUX request has no port or address. Its complete header can be 19 bytes.
  if (command === 0x03) {
    if (!allowMux) throw new Error('MUX is not supported on this transport yet; disable MUX in client');
    return { version, user, command, host: 'v1.mux.cool', port: 0, payload: buffer.subarray(offset) };
  }

  if (buffer.length < offset + 3) throw incompleteVlessRequest('incomplete port or address type');
  const port = buffer.readUInt16BE(offset);
  offset += 2;
  const addressType = buffer[offset++];
  let host;

  if (addressType === 0x01) {
    if (buffer.length < offset + 4) throw incompleteVlessRequest('incomplete ipv4 address');
    host = `${buffer[offset]}.${buffer[offset + 1]}.${buffer[offset + 2]}.${buffer[offset + 3]}`;
    offset += 4;
  } else if (addressType === 0x02) {
    if (buffer.length < offset + 1) throw incompleteVlessRequest('incomplete domain length');
    const len = buffer[offset++];
    if (len === 0) throw new Error('invalid domain');
    if (buffer.length < offset + len) throw incompleteVlessRequest('incomplete domain');
    host = buffer.subarray(offset, offset + len).toString('utf8');
    offset += len;
  } else if (addressType === 0x03) {
    if (buffer.length < offset + 16) throw incompleteVlessRequest('incomplete ipv6 address');
    const parts = [];
    for (let i = 0; i < 8; i++) parts.push(buffer.readUInt16BE(offset + i * 2).toString(16));
    host = parts.join(':');
    offset += 16;
  } else {
    throw new Error(`unsupported address type: ${addressType}`);
  }

  if (isForbiddenTarget(host, port)) throw new Error(`forbidden target: ${host}:${port}`);

  return { version, user, command, host, port, payload: buffer.subarray(offset) };
}

const MUX_STATUS_NEW = 0x01;
const MUX_STATUS_KEEP = 0x02;
const MUX_STATUS_END = 0x03;
const MUX_STATUS_KEEPALIVE = 0x04;
const MUX_OPTION_DATA = 0x01;
const MUX_OPTION_ERROR = 0x02;
const MUX_NETWORK_TCP = 0x01;
const MUX_NETWORK_UDP = 0x02;
const MUX_CHUNK_SIZE = 16 * 1024;

function encodeMuxAddress(host) {
  const h = String(host || '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    return Buffer.from([0x01, ...h.split('.').map((x) => Number(x) & 0xff)]);
  }
  if (h.includes(':')) {
    const net = require('net');
    if (net.isIP(h) === 6) {
      // Basic IPv6 expansion.
      const sections = h.split('::');
      const left = sections[0] ? sections[0].split(':').filter(Boolean) : [];
      const right = sections[1] ? sections[1].split(':').filter(Boolean) : [];
      const missing = 8 - left.length - right.length;
      const parts = left.concat(Array(Math.max(0, missing)).fill('0')).concat(right).map((x) => parseInt(x || '0', 16));
      const out = Buffer.alloc(17);
      out[0] = 0x03;
      for (let i = 0; i < 8; i++) out.writeUInt16BE(parts[i] || 0, 1 + i * 2);
      return out;
    }
  }
  const domain = Buffer.from(h, 'utf8');
  if (domain.length > 255) throw new Error('mux domain too long');
  return Buffer.concat([Buffer.from([0x02, domain.length]), domain]);
}

function parseMuxAddressPort(buffer, offset) {
  if (buffer.length < offset + 3) throw new Error('mux address too short');
  const port = buffer.readUInt16BE(offset);
  offset += 2;
  const type = buffer[offset++];
  let host;
  if (type === 0x01) {
    if (buffer.length < offset + 4) throw new Error('mux ipv4 too short');
    host = `${buffer[offset]}.${buffer[offset + 1]}.${buffer[offset + 2]}.${buffer[offset + 3]}`;
    offset += 4;
  } else if (type === 0x02) {
    if (buffer.length < offset + 1) throw new Error('mux domain length missing');
    const len = buffer[offset++];
    if (!len || buffer.length < offset + len) throw new Error('mux domain invalid');
    host = buffer.subarray(offset, offset + len).toString('utf8');
    offset += len;
  } else if (type === 0x03) {
    if (buffer.length < offset + 16) throw new Error('mux ipv6 too short');
    const parts = [];
    for (let i = 0; i < 8; i++) parts.push(buffer.readUInt16BE(offset + i * 2).toString(16));
    host = parts.join(':');
    offset += 16;
  } else {
    throw new Error('mux unsupported address type');
  }
  return { host, port, offset };
}

function encodeMuxFrame(sessionId, status, option = 0, target = null, data = null) {
  const metaParts = [];
  const base = Buffer.alloc(4);
  base.writeUInt16BE(sessionId & 0xffff, 0);
  base[2] = status;
  base[3] = option;
  metaParts.push(base);
  if (status === MUX_STATUS_NEW && target) {
    const netByte = target.network === 'udp' ? MUX_NETWORK_UDP : MUX_NETWORK_TCP;
    const port = Buffer.alloc(2);
    port.writeUInt16BE(target.port & 0xffff, 0);
    metaParts.push(Buffer.from([netByte]), port, encodeMuxAddress(target.host));
  }
  const meta = Buffer.concat(metaParts);
  const metaLen = Buffer.alloc(2);
  metaLen.writeUInt16BE(meta.length, 0);
  if (option & MUX_OPTION_DATA) {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
    const dataLen = Buffer.alloc(2);
    dataLen.writeUInt16BE(payload.length, 0);
    return Buffer.concat([metaLen, meta, dataLen, payload]);
  }
  return Buffer.concat([metaLen, meta]);
}

function splitMuxData(data) {
  const chunks = [];
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
  for (let i = 0; i < buf.length; i += MUX_CHUNK_SIZE) chunks.push(buf.subarray(i, i + MUX_CHUNK_SIZE));
  return chunks;
}

function encodeUdpPacket(packet) {
  if (!Buffer.isBuffer(packet)) packet = Buffer.from(packet);
  if (packet.length > 0xffff) throw new Error('udp packet too large');
  const len = Buffer.allocUnsafe(2);
  len.writeUInt16BE(packet.length, 0);
  return Buffer.concat([len, packet]);
}

function drainUdpPackets(state, chunk, onPacket) {
  if (!chunk || chunk.length === 0) return;
  state.buffer = state.buffer && state.buffer.length ? Buffer.concat([state.buffer, chunk]) : Buffer.from(chunk);

  while (state.buffer.length >= 2) {
    const packetLen = state.buffer.readUInt16BE(0);
    if (packetLen <= 0 || packetLen > MAX_UDP_PACKET_SIZE) throw new Error('invalid udp packet size');
    if (state.buffer.length < 2 + packetLen) break;
    const packet = state.buffer.subarray(2, 2 + packetLen);
    state.buffer = state.buffer.subarray(2 + packetLen);
    onPacket(packet);
  }
  // Even an incomplete datagram may be a small view into a large input frame.
  // Keep only the bounded remainder rather than retaining the whole frame.
  state.buffer = state.buffer.length ? Buffer.from(state.buffer) : Buffer.alloc(0);
}

function decodeEarlyDataFromProtocolHeader(header) {
  if (!header || typeof header !== 'string') return null;
  const token = header.split(',').map((x) => x.trim()).find(Boolean);
  if (!token) return null;
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(token) || token.length < 16) return null;
  try {
    const normalized = token.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const buf = Buffer.from(padded, 'base64');
    return buf.length ? buf : null;
  } catch (_) {
    return null;
  }
}

function getPublicEndpoint(req) {
  const rawHost = String(req.get('host') || '').trim();
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = forwardedProto || req.protocol || 'https';
  const isTls = proto === 'https';

  // Railway/custom domains are usually domain.com. Local tests may be 127.0.0.1:3000.
  const host = rawHost.includes(':') && !rawHost.startsWith('[')
    ? rawHost.split(':')[0]
    : rawHost.replace(/^\[/, '').replace(/\](:\d+)?$/, '');
  const explicitPort = rawHost.includes(':') && !rawHost.startsWith('[') ? rawHost.split(':').pop() : '';
  const port = isTls ? '443' : (explicitPort || '80');
  const security = isTls ? 'tls' : 'none';

  return { host, port, security, isTls };
}

function buildWsVlessLink(req, user) {
  const { host, port, security, isTls } = getPublicEndpoint(req);
  const tag = encodeURIComponent((user.remark || 'user') + '-WS');
  let link = `vless://${user.uuid}@${host}:${port}?encryption=none&security=${security}&type=ws&host=${encodeURIComponent(host)}&path=${encodeURIComponent(WS_PATH)}`;
  if (isTls) link += `&sni=${encodeURIComponent(host)}`;
  link += `#${tag}`;
  return link;
}

function buildXhttpVlessLink(req, user, deviceToken = '') {
  const { host, port, security, isTls } = getPublicEndpoint(req);
  const tag = encodeURIComponent((user.remark || 'user') + '-HTTP');
  // Match the sidecar's normal HTTP/2 idle PING interval. A two-second interval can
  // trigger proxy ping-rate enforcement, and HTTP/2 PINGs terminate at the edge
  // anyway: they do not update dashboard activity or keep an HTTP response alive.
  // Keep this nonzero so other XMUX limits retain the existing configuration.
  const xhttpExtra = encodeURIComponent(JSON.stringify({ xmux: { hKeepAlivePeriod: 45 } }));
  const xhttpPath = deviceToken ? `${XHTTP_PATH}/t/${encodeURIComponent(deviceToken)}` : XHTTP_PATH;
  let link = `vless://${user.uuid}@${host}:${port}?encryption=none&security=${security}&type=xhttp&host=${encodeURIComponent(host)}&path=${encodeURIComponent(xhttpPath)}&mode=packet-up&extra=${xhttpExtra}`;
  if (isTls) link += `&sni=${encodeURIComponent(host)}&alpn=h2%2Chttp%2F1.1&fp=chrome`;
  link += `#${tag}`;
  return link;
}

function buildVlessLink(req, user) {
  return buildWsVlessLink(req, user);
}

function buildSubscriptionLinks(req, user) {
  const links = [buildWsVlessLink(req, user), buildXhttpVlessLink(req, user)];
  const realityLink = realityBridge.link(user);
  if (realityLink) links.push(realityLink);
  return links;
}

function getPublicBaseUrl(req) {
  const rawHost = String(req.get('host') || '').trim();
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = forwardedProto || req.protocol || 'https';
  return `${proto}://${rawHost}`;
}

function buildSubUrl(req, user) {
  return `${getPublicBaseUrl(req)}/sub/${user.sub_id}`;
}

function getQrPayload(req, user, type) {
  if (type === 'ws') return buildWsVlessLink(req, user);
  if (type === 'xhttp') return buildXhttpVlessLink(req, user);
  if (type === 'reality') return realityBridge.link(user);
  if (type === 'sub') return buildSubUrl(req, user);
  return '';
}

async function sendQrSvg(res, payload) {
  if (!payload) {
    res.status(400).type('text/plain').send('bad qr type');
    return;
  }
  const svg = await QRCode.toString(payload, {
    type: 'svg',
    errorCorrectionLevel: 'M',
    margin: 1,
    color: { dark: '#111111', light: '#ffffff' },
    width: 320
  });
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(svg);
}

// Bound simultaneous packet-up bodies globally and per session. Waiters keep
// their HTTP request paused, letting TCP backpressure the client instead of
// allocating a full body for every POST. This does not limit the streaming endpoint.
const MAX_PACKET_READERS = LOW_MEMORY_MODE ? 4 : 32;
const MAX_PACKET_READERS_PER_SESSION = LOW_MEMORY_MODE ? 2 : 8;
const MAX_PACKET_WAITERS = LOW_MEMORY_MODE ? 64 : 512;
const MAX_XHTTP_ADMISSION_WAITERS = LOW_MEMORY_MODE ? 64 : 512;
let activePacketReaders = 0;
let pendingXhttpAdmissionRequests = 0;
const packetReaderWaiters = [];
const activePacketReadersBySession = new Map();

function decrementSessionCount(map, sessionId) {
  const count = map.get(sessionId) || 0;
  if (count <= 1) map.delete(sessionId);
  else map.set(sessionId, count - 1);
}

function drainPacketReaderWaiters() {
  while (activePacketReaders < MAX_PACKET_READERS && packetReaderWaiters.length) {
    // Do not let a queue of requests from one slow uploader block other
    // sessions which can use the remaining reader slots.
    const index = packetReaderWaiters.findIndex((entry) =>
      (activePacketReadersBySession.get(entry.sessionId) || 0) < MAX_PACKET_READERS_PER_SESSION);
    if (index < 0) return;
    packetReaderWaiters.splice(index, 1)[0].grant();
  }
}

function acquirePacketReader(req, sessionId) {
  return new Promise((resolve, reject) => {
    if (req.destroyed || req.aborted) return reject(new Error('request aborted'));
    let waiting = false;
    let entry;
    const cancel = () => {
      if (!waiting) return;
      waiting = false;
      const index = packetReaderWaiters.indexOf(entry);
      if (index >= 0) packetReaderWaiters.splice(index, 1);
      req.removeListener('aborted', cancel);
      reject(new Error('request aborted'));
      drainPacketReaderWaiters();
    };
    const grant = () => {
      waiting = false;
      req.removeListener('aborted', cancel);
      if (req.destroyed) return reject(new Error('request aborted'));
      activePacketReaders += 1;
      activePacketReadersBySession.set(sessionId, (activePacketReadersBySession.get(sessionId) || 0) + 1);
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        activePacketReaders -= 1;
        decrementSessionCount(activePacketReadersBySession, sessionId);
        drainPacketReaderWaiters();
      });
    };
    // First service eligible existing waiters. If their sessions are at their
    // per-session cap, a new session can still use a free reader immediately.
    drainPacketReaderWaiters();
    if (activePacketReaders < MAX_PACKET_READERS &&
        (activePacketReadersBySession.get(sessionId) || 0) < MAX_PACKET_READERS_PER_SESSION) return grant();
    if (packetReaderWaiters.length >= MAX_PACKET_WAITERS) {
      const err = new Error('xhttp packet readers busy');
      err.statusCode = 503;
      return reject(err);
    }
    waiting = true;
    entry = { sessionId, grant };
    packetReaderWaiters.push(entry);
    req.once('aborted', cancel);
  });
}

function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    if (req.destroyed || req.aborted) return reject(new Error('request aborted'));
    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > limit) {
      req.resume();
      return reject(new Error('request body too large'));
    }
    const chunks = [];
    let size = 0;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };
    const onError = (err) => { cleanup(); reject(err); };
    const onAborted = () => onError(new Error('request aborted'));
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks, size)); };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        cleanup();
        chunks.length = 0;
        req.resume(); // drain without retaining data so a 413 can be returned
        reject(new Error('request body too large'));
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
  });
}

const xhttpSessions = new Map();
const pendingXhttpAdmissions = new Map();
let pendingMuxAdmissions = 0;
let xhttpQueuedPacketBytes = 0;
let xhttpQueuedPacketCount = 0;

class XHttpSession {
  constructor(sessionId, kind = 'xhttp') {
    this.kind = kind === 'reality' ? 'reality' : 'xhttp';
    transportCounters[this.kind].opened += 1;
    this.sessionId = sessionId;
    this.user = null;
    this.remote = null;
    this.udpSocket = null;
    this.unregisterConnection = null;
    this.closed = false;
    this.established = false;
    this.responseHeaderSent = false;
    this.udpMode = false;
    this.muxMode = false;
    this.muxHandler = null;
    this.udpTargetHost = '';
    this.udpTargetPort = 0;
    this.udpState = { buffer: Buffer.alloc(0) };
    this.udpIdleTimer = null;
    this.clientIp = 'unknown';
    this.clientKey = '';
    this.userAgent = '';
    this.version = 0;
    this.boosterProfile = BOOSTER_PROFILE_BALANCED;
    this.downlinkRes = null;
    this.nextSeq = 0;
    this.pendingPackets = new Map();
    this.packetDrain = null;
    this.pendingDownlinkChunks = [];
    this.pendingDownlinkBytes = 0;
    this.streamInitBuffer = Buffer.alloc(0);
    this.streamQueue = Promise.resolve();
    this.aliveTimer = null;
    this.lastActivity = Date.now();
    this.connectTimer = null;
    this.pressureRetryTimer = null;
    this.remotePausedByPressure = false;
    this.hardPaceBytes = 0;
    this.hardPauseUntil = 0;
    this.unregisterPressure = memoryGuard.register(() => this.pumpDownlink());
    this.cleanupTimer = setTimeout(() => {
      // The timeout still cleans up incomplete or detached sessions. An
      // established session with an open downlink is not dead just because no
      // application bytes have moved for a while.
      if (!this.closed && this.established && this.downlinkRes &&
          !this.downlinkRes.writableEnded && !this.downlinkRes.destroyed) {
        this.cleanupTimer.refresh();
        return;
      }
      this.close('session timeout');
    }, XHTTP_SESSION_TIMEOUT_MS);
  }

  xhttpPressureLimit() {
    const base = this.boosterProfile.xhttpDownlinkBufferLimit || MAX_XHTTP_DOWNLINK_BUFFER;
    return memoryGuard.limitFor(Math.min(base, LOW_MEMORY_MODE ? LOW_XHTTP_LIMIT : base), 32 * 1024);
  }

  setRemotePaused(paused) {
    if (this.remotePausedByPressure === paused) return;
    this.remotePausedByPressure = paused;
    const r = this.remote;
    if (r && !r.destroyed) {
      try { if (paused) r.pause(); else r.resume(); } catch (_) {}
    }
    if (this.muxHandler && typeof this.muxHandler.setPaused === 'function') this.muxHandler.setPaused(paused);
  }

  schedulePressureRetry() {
    const paceRemaining = Math.max(0, this.hardPauseUntil - Date.now());
    if (this.closed || this.pressureRetryTimer || (!this.pendingDownlinkChunks.length && !paceRemaining)) return;
    this.pressureRetryTimer = setTimeout(() => {
      this.pressureRetryTimer = null;
      this.pumpDownlink();
    }, paceRemaining ? Math.min(100, paceRemaining) : 100);
  }

  downlinkBufferedBytes() {
    const res = this.downlinkRes;
    if (!res || res.writableEnded || res.destroyed) return 0;
    return Number(res.writableLength || 0);
  }

  refresh() {
    this.lastActivity = Date.now();
    this.unregisterConnection?.touch?.();
    if (this.cleanupTimer && this.cleanupTimer.refresh) this.cleanupTimer.refresh();
  }

  touchData() {
    this.lastActivity = Date.now();
    this.unregisterConnection?.touchData?.();
    if (this.cleanupTimer && this.cleanupTimer.refresh) this.cleanupTimer.refresh();
  }

  attachDownlink(req, res) {
    if (this.closed) {
      if (!res.headersSent) res.writeHead(410, XHTTP_RESPONSE_HEADERS);
      res.end();
      return;
    }

    // Only one active downlink response per HTTP session.
    if (this.downlinkRes && !this.downlinkRes.writableEnded) {
      try { this.downlinkRes.end(); } catch (_) {}
    }

    this.refresh();
    this.clientIp = getClientIp(req);
    this.userAgent = String(req.headers['user-agent'] || this.userAgent || '');
    this.downlinkRes = res;
    req.setTimeout(0);
    res.setTimeout(0);
    try { req.socket.setKeepAlive(true, 30000); req.socket.setNoDelay(true); } catch (_) {}

    if (!res.headersSent) {
      res.writeHead(200, XHTTP_RESPONSE_HEADERS);
    }

    clearInterval(this.aliveTimer);
    this.aliveTimer = setInterval(() => {
      if (this.closed || !this.downlinkRes || this.downlinkRes.writableEnded || this.downlinkRes.destroyed) {
        clearInterval(this.aliveTimer);
        this.aliveTimer = null;
        return;
      }
      // Refresh only this session's transport liveness, not dashboard traffic.
      // Touching an entire cohort from every session scales quadratically when
      // a client opens many simultaneous HTTP streams.
      this.unregisterConnection?.touchLiveness?.();
    }, 1000);

    res.on('close', () => {
      // Ignore an older response that was just replaced by a new downlink.
      if (!this.closed && this.downlinkRes === res) this.close('downlink closed');
    });
    res.on('error', () => { if (this.downlinkRes === res) this.close('downlink error'); });
    // Node's writableLength is the real HTTP backpressure signal. Without this
    // drain hook the pump would only retry on the guard tick.
    res.on('drain', () => this.pumpDownlink());

    this.pumpDownlink();
  }

  async processPacket(seq, data) {
    if (this.closed) throw new Error('session closed');
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('invalid sequence');
    // A retry of an already processed/queued packet is not a new packet.
    if (seq < this.nextSeq || this.pendingPackets.has(seq)) return;
    // Always allow the next expected packet: otherwise a full out-of-order
    // queue could prevent the one packet capable of draining it from arriving.
    if (seq !== this.nextSeq && this.pendingPackets.size >= MAX_XHTTP_BUFFERED_POSTS) {
      const err = new Error('too many buffered posts');
      err.statusCode = 503;
      throw err;
    }

    const packet = Buffer.isBuffer(data) ? data : Buffer.from(data);
    // Reserve one extra POST for the expected sequence so out-of-order packets
    // cannot fill the entire budget and deadlock the packet that drains them.
    const ceiling = MAX_XHTTP_QUEUED_BYTES + (seq === this.nextSeq ? MAX_XHTTP_POST_SIZE : 0);
    const packetCeiling = MAX_XHTTP_QUEUED_PACKETS + (seq === this.nextSeq ? 1 : 0);
    if (xhttpQueuedPacketBytes + packet.length > ceiling || xhttpQueuedPacketCount + 1 > packetCeiling) {
      const err = new Error('xhttp packet backlog full');
      err.statusCode = 503;
      throw err;
    }
    xhttpQueuedPacketBytes += packet.length;
    xhttpQueuedPacketCount += 1;
    this.refresh();
    this.touchData();
    debugActive('stream-packet', { sid: this.sessionId, seq, bytes: packet.length, endpointKey: this.unregisterConnection?.clientKey || this.clientKey || '' });
    this.pendingPackets.set(seq, packet);
    await this.drainPackets();
  }

  async drainPackets() {
    // Multiple POSTs can arrive concurrently. Only one writer may drain this
    // map, or later packets could overtake initialization or a slow write.
    while (!this.closed && (this.packetDrain || this.pendingPackets.has(this.nextSeq))) {
      if (!this.packetDrain) {
        this.packetDrain = (async () => {
          while (!this.closed && this.pendingPackets.has(this.nextSeq)) {
            const seq = this.nextSeq;
            const packet = this.pendingPackets.get(seq);
            this.pendingPackets.delete(seq);
            this.nextSeq += 1;
            try {
              // Packet boundaries need not coincide with the client header.
              // Reassemble it in sequence before forwarding later payloads.
              await this._processStreamChunk(packet);
            } finally {
              xhttpQueuedPacketBytes = Math.max(0, xhttpQueuedPacketBytes - packet.length);
              xhttpQueuedPacketCount = Math.max(0, xhttpQueuedPacketCount - 1);
            }
          }
        })().finally(() => { this.packetDrain = null; });
      }
      await this.packetDrain;
    }
  }

  processStreamChunk(chunk) {
    this.streamQueue = this.streamQueue.then(() => this._processStreamChunk(chunk));
    return this.streamQueue;
  }

  async _processStreamChunk(chunk) {
    if (this.closed || !chunk || chunk.length === 0) return;
    this.refresh();
    this.touchData();
    debugActive('stream-chunk', { sid: this.sessionId, bytes: chunk.length, endpointKey: this.unregisterConnection?.clientKey || this.clientKey || '' });

    if (this.established || this.remote || this.udpMode || this.muxMode) {
      await this.writeToRemote(chunk);
      return;
    }

    const initial = this.streamInitBuffer.length ? Buffer.concat([this.streamInitBuffer, chunk]) : chunk;
    try {
      await this.initialize(initial, { allowIncomplete: true });
      this.streamInitBuffer = Buffer.alloc(0);
    } catch (err) {
      if (err.code === 'REQUEST_INCOMPLETE' && !this.closed && initial.length < MAX_VLESS_HEADER_BYTES) {
        // Retain only a bounded incomplete header, never an unbounded upload.
        this.streamInitBuffer = Buffer.from(initial);
        return;
      }
      throw err;
    }
  }

  initialize(firstPacket, options = {}) {
    if (this.remote || this.udpMode || this.muxMode) return Promise.resolve();

    let request;
    try {
      // The internal engine does not implement flow/addon framing. Do not
      // silently treat such an optional direct request as ordinary raw traffic.
      if (this.kind === 'reality' && firstPacket.length >= 18 && firstPacket[17] !== 0) {
        throw new Error('Addon framing is not supported on the direct channel');
      }
      request = parseVlessRequest(firstPacket, { allowUdp: true, allowMux: true });
    } catch (err) {
      if (!(options.allowIncomplete && err.code === 'REQUEST_INCOMPLETE')) this.close('bad client request');
      throw err;
    }

    this.user = request.user;
    this.version = request.version;
    this.boosterProfile = chooseBoosterProfile(request, 'xhttp');
    const deviceMeta = getConnectionDeviceMeta({ headers: { 'user-agent': this.userAgent } }, this.clientIp, this.kind, request);
    const candidate = findBestDeviceCandidate(this.user.id, deviceMeta);
    this.clientKey = deviceMeta.endpointKey || candidate?.device?.id || '';
    if (!canAcceptUserSession(this.user, this.clientKey)) {
      this.close('client limit exceeded');
      throw new Error('client limit exceeded');
    }
    this.unregisterConnection = registerConnection(this.user.id, (reason) => this.close(reason), {
      ip: this.clientIp, clientKey: this.clientKey, kind: this.kind, deviceMeta,
      isOpen: () => !this.closed
    });
    this.clientKey = this.unregisterConnection.clientKey || this.clientKey;
    // Do not add per-user or destination logs for the optional raw transport.
    // This does not conceal destinations from the host or existing admin APIs.
    if (this.kind === 'xhttp' && LOG_SENSITIVE_DETAILS) {
      log('[HTTP] Connect:', `${this.user.remark} -> ${request.host}:${request.port} sid=${this.sessionId} ${describeBoosterProfile(this.boosterProfile)} device=${this.clientKey}`);
    }

    if (request.command === 0x03) {
      this.muxMode = true;
      this.established = true;
      this.flushDownlink();
      this.muxHandler = new MuxHandler({
        user: this.user,
        label: this.kind === 'reality' ? 'Direct MUX' : 'HTTP MUX',
        quietDetails: this.kind === 'reality',
        profile: this.boosterProfile,
        touch: () => this.touchData(),
        send: (chunk, meta) => this.sendDownlink(chunk, meta),
        close: (reason) => this.close(reason || 'mux closed')
      });
      if (this.remotePausedByPressure) this.muxHandler.setPaused(true);
      return request.payload.length ? this.writeToRemote(request.payload) : Promise.resolve();
    }

    if (request.command === 0x02) {
      this.udpMode = true;
      this.udpTargetHost = request.host;
      this.udpTargetPort = request.port;
      this.established = true;
      this.flushDownlink();

      this.udpSocket = createBoostedUdpTransport(request.host, request.port, this.boosterProfile, {
        onMessage: (msg) => {
          this.touchData();
          if (this.udpIdleTimer?.refresh) this.udpIdleTimer.refresh();
          try {
            this.sendDownlink(encodeUdpPacket(msg), { udp: true, accountDownlink: true, bytes: msg.length });
          } catch (err) {
            if (this.kind === 'xhttp') logTransportError('[HTTP UDP] Encode failed:', err);
            this.close('udp encode failed');
          }
        },
        onError: (err) => {
          if (this.kind === 'xhttp') logTransportError('[HTTP UDP] Error:', err);
          this.close('udp error');
        },
        onClose: () => this.close('udp closed')
      });
      this.udpIdleTimer = setTimeout(() => this.close('udp idle timeout'), this.boosterProfile.udpIdleTimeoutMs || UDP_IDLE_TIMEOUT_MS);

      return request.payload.length ? this.writeToRemote(request.payload) : Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(this.connectTimer);
        reject(err);
      };
      this.connectTimer = setTimeout(() => {
        fail(new Error('connect timeout'));
        this.close('connect timeout');
      }, this.boosterProfile.connectTimeoutMs || CONNECT_TIMEOUT_MS);

      this.remote = createBoostedTcpConnection(request.host, request.port, this.boosterProfile);
      if (this.remotePausedByPressure) this.remote.pause();
      this.remote.setNoDelay(true);
      this.remote.setKeepAlive(true, 30000);
      this.remote.setTimeout(this.boosterProfile.idleTimeoutMs || IDLE_TIMEOUT_MS);

      this.remote.once('connect', () => {
        if (this.closed || settled) return;
        clearTimeout(this.connectTimer);
        // Keepalive/close events detect dead peers. A connected TCP socket can
        // legitimately be quiet longer than a destination profile's idle time.
        this.remote.setTimeout(0);
        this.established = true;
        this.flushDownlink();
        const firstWrite = request.payload.length ? this.writeToRemote(request.payload) : Promise.resolve();
        firstWrite.then(() => {
          if (!settled) { settled = true; resolve(); }
        }, fail);
      });

      this.remote.once('error', (err) => {
        if (this.kind === 'xhttp') logTransportError('[HTTP Remote] Error:', err, `${request.host}:${request.port} ${err && err.message ? err.message : ''}`);
        fail(err);
        this.close('remote error');
      });

      this.remote.on('data', (chunk) => {
        this.touchData();
        this.sendDownlink(chunk, { accountDownlink: true, bytes: chunk.length });
      });
      this.remote.on('timeout', () => {
        if (!this.closed && (this.remotePausedByPressure || this.pendingDownlinkChunks.length > 0 || this.remote?.writableNeedDrain)) {
          this.refresh();
          return;
        }
        this.close('remote timeout');
      });
      this.remote.on('close', () => {
        fail(new Error('remote closed'));
        this.close('remote closed');
      });
    });
  }

  async writeToRemote(chunk) {
    if (this.closed) throw new Error('session closed');
    if (!chunk || chunk.length === 0) return;

    if (this.muxMode) {
      try {
        await this.muxHandler?.feed(chunk);
        if (this.closed) throw new Error('session closed');
      } catch (err) {
        if (this.kind === 'xhttp') logTransportError('[HTTP MUX] Bad frame:', err);
        this.close('bad mux frame');
        throw err;
      }
      return;
    }

    if (this.udpMode) {
      try {
        drainUdpPackets(this.udpState, chunk, (packet) => this.sendUdpPacket(packet));
      } catch (err) {
        if (this.kind === 'xhttp') logTransportError('[HTTP UDP] Bad packet:', err);
        this.close('bad udp packet');
        throw err;
      }
      return;
    }

    const remote = this.remote;
    if (!remote || remote.destroyed) throw new Error('remote socket closed');
    if (!this.established) await waitForSocketEvent(remote, 'connect');
    if (this.closed || remote.destroyed) throw new Error('remote socket closed');
    updateTraffic(this.user, chunk.length, 'uplink', () => this.touchData());
    await writeSocketWithBackpressure(remote, chunk);
  }

  sendUdpPacket(packet) {
    if (this.closed || !this.udpSocket || !this.udpTargetHost || !this.udpTargetPort) return;
    if (this.udpIdleTimer && this.udpIdleTimer.refresh) this.udpIdleTimer.refresh();
    updateTraffic(this.user, packet.length, 'uplink', () => this.touchData());
    this.udpSocket.send(packet).catch((err) => {
      if (this.closed) return;
      if (this.kind === 'xhttp') logTransportError('[HTTP UDP] Send/resolve failed:', err);
      markBoosterConnectFailure(this.udpTargetHost, this.udpTargetPort, err?.udpAddress || '', err);
      this.close('udp send or resolve failed');
    });
  }

  sendDownlink(chunk, meta = {}) {
    if (this.closed) return;
    if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
    // UDP may be discarded only under real downstream pressure; TCP bytes
    // are always backpressured rather than dropped.
    if (meta.udp && (this.pendingDownlinkChunks.length > 0 || this.downlinkBufferedBytes() >= this.xhttpPressureLimit())) {
      udpDrops.downlink_pressure += 1;
      return;
    }
    if (LOW_MEMORY_MODE && memoryGuard.isHard() && !meta.udp) {
      this.hardPaceBytes += chunk.length;
      if (this.hardPaceBytes >= HARD_PACE_BYTES) {
        this.hardPaceBytes = 0;
        this.hardPauseUntil = Date.now() + HARD_PACE_MS;
      }
    }
    adaptXhttpDownlinkProfile(this, this.pendingDownlinkBytes);
    this.pendingDownlinkChunks.push({
      chunk,
      accountBytes: meta.accountDownlink ? Number(meta.bytes || chunk.length || 0) : 0
    });
    this.pendingDownlinkBytes += chunk.length;
    this.pumpDownlink();
  }

  sendVlessResponseHeader() {
    if (this.responseHeaderSent || !this.downlinkRes || this.downlinkRes.writableEnded) return;
    this.responseHeaderSent = true;
    this.downlinkRes.write(Buffer.from([this.version, 0x00]));
  }

  // Single writer for the HTTP downlink. Previously res.write() was called on
  // every remote 'data' event even when it returned false, so Node buffers grew
  // without bound and the OOM killer won. Now the queue is bounded, the remote
  // socket is paused (TCP window shrinks) and the session is never closed just
  // because the client is slow.
  pumpDownlink() {
    if (this.closed) return;
    const res = this.downlinkRes;
    const canWrite = Boolean(res && !res.writableEnded && !res.destroyed);
    if (canWrite && this.established) this.sendVlessResponseHeader();

    const limit = this.xhttpPressureLimit();
    const resumeAt = Math.max(16 * 1024, Math.floor(limit / 2));

    if (canWrite) {
      while (this.pendingDownlinkChunks.length) {
        const item = this.pendingDownlinkChunks[0];
        const chunk = item.chunk || item;
        const buffered = this.downlinkBufferedBytes();
        const allowance = Math.max(limit, chunk.length);
        if (buffered + chunk.length > allowance) break;
        this.pendingDownlinkChunks.shift();
        this.pendingDownlinkBytes = Math.max(0, this.pendingDownlinkBytes - chunk.length);
        const accountBytes = Number(item.accountBytes || 0);
        const ok = res.write(chunk, () => {
          if (accountBytes > 0 && !this.closed) {
            updateTraffic(this.user, accountBytes, 'downlink', () => this.touchData());
          }
          this.pumpDownlink();
        });
        if (!ok) adaptXhttpDownlinkProfile(this, Math.max(this.pendingDownlinkBytes, this.downlinkBufferedBytes()));
      }
    }

    const waiting = this.pendingDownlinkChunks.length > 0;
    if (!memoryGuard.isHard()) { this.hardPaceBytes = 0; this.hardPauseUntil = 0; }
    const pacing = this.hardPauseUntil > Date.now();
    const pauseThreshold = memoryGuard.isHard() ? 0 : resumeAt;
    const mustPause = pacing || waiting || (!canWrite && this.pendingDownlinkBytes > 0) || this.downlinkBufferedBytes() > pauseThreshold;
    if (mustPause) {
      this.setRemotePaused(true);
      this.refresh(); // stay "alive" in the panel while deliberately stalled
      this.schedulePressureRetry();
    } else {
      this.setRemotePaused(false);
    }
  }

  flushDownlink() {
    // Kept for the initialize/connect call sites; the pump is now the only writer.
    this.pumpDownlink();
  }

  close(reason = 'closed') {
    if (this.closed) return;
    this.closed = true;
    countTransportClose(this.kind, reason);
    clearTimeout(this.cleanupTimer);
    clearTimeout(this.connectTimer);
    clearTimeout(this.udpIdleTimer);
    clearTimeout(this.pressureRetryTimer);
    clearInterval(this.aliveTimer);
    if (this.unregisterPressure) { this.unregisterPressure(); this.unregisterPressure = null; }
    if (this.unregisterConnection) this.unregisterConnection();
    destroySocket(this.remote);
    closeUdpSocket(this.udpSocket);
    this.muxHandler?.close();
    if (this.downlinkRes && !this.downlinkRes.writableEnded) {
      try { this.downlinkRes.end(); } catch (_) {}
    }
    for (const packet of this.pendingPackets.values()) {
      xhttpQueuedPacketBytes = Math.max(0, xhttpQueuedPacketBytes - packet.length);
      xhttpQueuedPacketCount = Math.max(0, xhttpQueuedPacketCount - 1);
    }
    this.pendingPackets.clear();
    this.streamInitBuffer = Buffer.alloc(0);
    this.pendingDownlinkChunks = [];
    this.pendingDownlinkBytes = 0;
    if (this.kind === 'xhttp') xhttpSessions.delete(this.sessionId);
    if (this.kind === 'xhttp' && reason && reason !== 'remote closed' && reason !== 'downlink closed') {
      logSensitive('[HTTP] Session closed:', `${this.sessionId} ${reason}`);
    }
  }
}

// The optional direct sidecar terminates only the outer security layer. Its
// raw traffic bytes go through the same authenticated, quota- and device-aware
// engine as HTTP; no direct sidecar exit to user destinations is configured.
function attachRealityTunnel(socket, clientIp, initial) {
  const session = new XHttpSession(crypto.randomBytes(8).toString('hex'), 'reality');
  session.clientIp = clientIp;
  session.downlinkRes = socket;
  try { socket.setKeepAlive(true, 30000); socket.setNoDelay(true); } catch (_) {}
  const initTimer = setTimeout(() => {
    if (!session.closed && !session.user) session.close('request timeout');
  }, CONNECT_TIMEOUT_MS);
  initTimer.unref?.();
  socket.on('drain', () => session.pumpDownlink());
  socket.once('close', () => { clearTimeout(initTimer); session.close('underlying socket closed'); });
  socket.once('error', () => session.close('underlying socket error'));

  const receive = (chunk) => {
    if (session.closed) return;
    socket.pause();
    session.processStreamChunk(chunk).then(() => {
      if (session.user) clearTimeout(initTimer);
      if (!session.closed && !socket.destroyed) socket.resume();
    }, () => session.close('bad client request'));
  };
  socket.on('data', receive);
  if (initial && initial.length) receive(initial);
  else socket.resume();
}

function xhttpAdmissionBusy() {
  memoryGuard.recordAdmissionRejection();
  const err = new Error('memory pressure: retry new session');
  err.statusCode = 503;
  return err;
}

function waitForXhttpAdmission(admission) {
  // A pending session is shared by GET and POST. Bound the number of HTTP
  // requests waiting on that shared promise too: otherwise one session ID can
  // bypass the cap on distinct pending sessions and retain unlimited requests.
  if (pendingXhttpAdmissionRequests >= MAX_XHTTP_ADMISSION_WAITERS) {
    return Promise.reject(xhttpAdmissionBusy());
  }
  pendingXhttpAdmissionRequests += 1;
  return admission.finally(() => { pendingXhttpAdmissionRequests -= 1; });
}

function getXHttpSession(sessionId) {
  const existing = xhttpSessions.get(sessionId);
  if (existing && !existing.closed) return Promise.resolve(existing);
  const pending = pendingXhttpAdmissions.get(sessionId);
  if (pending) return waitForXhttpAdmission(pending);
  const create = () => {
    let session = xhttpSessions.get(sessionId);
    if (!session || session.closed) {
      session = new XHttpSession(sessionId);
      xhttpSessions.set(sessionId, session);
    }
    return session;
  };
  if (memoryGuard.admit(ADMISSION_RESERVE_BYTES, false)) return Promise.resolve(create());
  if (!ADMISSION_WAIT_MS || pendingXhttpAdmissions.size >= MAX_PENDING_ADMISSIONS ||
      pendingXhttpAdmissionRequests >= MAX_XHTTP_ADMISSION_WAITERS) return Promise.reject(xhttpAdmissionBusy());
  // GET and POST for the same HTTP session share one pending admission, so a
  // transient burst waits instead of failing both halves of the connection.
  const deadline = Date.now() + ADMISSION_WAIT_MS;
  const admission = new Promise((resolve, reject) => {
    const retry = () => {
      if (memoryGuard.admit(ADMISSION_RESERVE_BYTES, false)) return resolve(create());
      if (Date.now() >= deadline) return reject(xhttpAdmissionBusy());
      setTimeout(retry, 100).unref();
    };
    setTimeout(retry, 100).unref();
  });
  pendingXhttpAdmissions.set(sessionId, admission);
  const forget = () => {
    if (pendingXhttpAdmissions.get(sessionId) === admission) pendingXhttpAdmissions.delete(sessionId);
  };
  admission.then(forget, forget);
  return waitForXhttpAdmission(admission);
}

class MuxHandler {
  constructor({ user, send, close, touch = null, label = 'MUX', profile = BOOSTER_PROFILE_BALANCED,
    onInputPause = null, onInputResume = null, quietDetails = false }) {
    this.user = user;
    this.profile = profile || BOOSTER_PROFILE_BALANCED;
    this.send = send;
    this.closeTransport = close;
    this.touch = touch;
    this.label = label;
    this.quietDetails = quietDetails;
    this.onInputPause = onInputPause;
    this.onInputResume = onInputResume;
    this.buffer = Buffer.alloc(0);
    this.sessions = new Map();
    this.closed = false;
    this.paused = false;
    this.blockedInputSocket = null;
    this.pendingAdmissionFrame = null;
    this.admissionTimer = null;
    this.inputWaiters = [];
    this.inputUnblock = null;
  }

  // Backpressure for mux sub-streams. Pausing reads here (rather than dropping
  // frames) keeps the outer WebSocket connected and the TCP streams intact.
  setPaused(paused) {
    this.paused = Boolean(paused);
    for (const session of this.sessions.values()) {
      const r = session && session.remote;
      if (!r || r.destroyed) continue;
      try { if (this.paused) r.pause(); else r.resume(); } catch (_) {}
    }
  }

  inputIsBlocked() {
    return Boolean(this.blockedInputSocket || this.pendingAdmissionFrame);
  }

  continueInput() {
    if (this.closed) return;
    try {
      this.parseInput();
    } catch (err) {
      if (!this.quietDetails) logTransportError(`[${this.label}] Bad frame:`, err);
      this.closeTransport('bad mux frame');
      this.close();
      return;
    }
    if (!this.inputIsBlocked() && !this.closed) {
      this.onInputResume?.();
      for (const resolve of this.inputWaiters.splice(0)) resolve();
    }
  }

  blockInput(socket) {
    if (this.closed || this.inputIsBlocked()) return;
    this.blockedInputSocket = socket;
    this.onInputPause?.();
    const resume = () => {
      socket.removeListener('drain', resume);
      socket.removeListener('close', resume);
      if (this.closed || this.blockedInputSocket !== socket) return;
      this.blockedInputSocket = null;
      this.inputUnblock = null;
      this.continueInput();
    };
    this.inputUnblock = () => {
      socket.removeListener('drain', resume);
      socket.removeListener('close', resume);
    };
    socket.once('drain', resume);
    socket.once('close', resume);
  }

  feed(chunk) {
    if (this.closed || !chunk || chunk.length === 0) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    this.parseInput();
    if (this.inputIsBlocked()) return new Promise((resolve) => this.inputWaiters.push(resolve));
  }

  parseInput() {
    while (!this.closed && !this.inputIsBlocked() && this.buffer.length >= 2) {
      const metaLen = this.buffer.readUInt16BE(0);
      if (metaLen > 512) throw new Error('mux invalid metadata length');
      if (this.buffer.length < 2 + metaLen) break;

      const meta = this.buffer.subarray(2, 2 + metaLen);
      if (meta.length < 4) throw new Error('mux metadata too short');
      const sessionId = meta.readUInt16BE(0);
      const status = meta[2];
      const option = meta[3];
      let offset = 4;
      let target = null;

      if (status === MUX_STATUS_NEW) {
        if (meta.length < 5) throw new Error('mux new missing network');
        const networkByte = meta[offset++];
        const parsed = parseMuxAddressPort(meta, offset);
        offset = parsed.offset;
        target = { network: networkByte === MUX_NETWORK_UDP ? 'udp' : 'tcp', host: parsed.host, port: parsed.port };
        if (isForbiddenTarget(target.host, target.port)) throw new Error(`mux forbidden target: ${target.host}:${target.port}`);
      }

      let frameLen = 2 + metaLen;
      let data = Buffer.alloc(0);
      if (option & MUX_OPTION_DATA) {
        if (this.buffer.length < frameLen + 2) break;
        const dataLen = this.buffer.readUInt16BE(frameLen);
        if (dataLen > MAX_WS_PAYLOAD) throw new Error('mux data too large');
        if (this.buffer.length < frameLen + 2 + dataLen) break;
        data = this.buffer.subarray(frameLen + 2, frameLen + 2 + dataLen);
        frameLen += 2 + dataLen;
      }

      const remaining = this.buffer.subarray(frameLen);
      this.buffer = remaining.length ? remaining : Buffer.alloc(0);
      this.handleFrame({ sessionId, status, option, target, data });
    }
  }

  waitForAdmission(frame) {
    if (!ADMISSION_WAIT_MS || pendingMuxAdmissions >= MAX_PENDING_ADMISSIONS) {
      memoryGuard.recordAdmissionRejection();
      this.sendEnd(frame.sessionId, true);
      return;
    }
    this.pendingAdmissionFrame = frame;
    pendingMuxAdmissions += 1;
    this.onInputPause?.();
    const deadline = Date.now() + ADMISSION_WAIT_MS;
    const retry = () => {
      if (this.closed || !this.pendingAdmissionFrame) return;
      const allowed = memoryGuard.admit(ADMISSION_RESERVE_BYTES, false);
      if (!allowed && Date.now() < deadline) {
        this.admissionTimer = setTimeout(retry, 100);
        return;
      }
      const waiting = this.pendingAdmissionFrame;
      this.pendingAdmissionFrame = null;
      this.admissionTimer = null;
      pendingMuxAdmissions -= 1;
      try {
        if (!allowed) {
          memoryGuard.recordAdmissionRejection();
          this.sendEnd(waiting.sessionId, true);
        } else {
          this.openSession(waiting.sessionId, waiting.target);
          if (waiting.option & MUX_OPTION_DATA) this.writeSession(waiting.sessionId, waiting.data);
        }
        this.continueInput();
      } catch (err) {
        if (!this.quietDetails) logTransportError(`[${this.label}] Admission failed:`, err);
        this.closeTransport('mux admission failed');
        this.close();
      }
    };
    this.admissionTimer = setTimeout(retry, 100);
  }

  handleFrame(frame) {
    if (frame.status === MUX_STATUS_KEEPALIVE) return;
    if (frame.status === MUX_STATUS_NEW) {
      if (!this.sessions.has(frame.sessionId)) {
        if (MAX_MUX_SESSIONS && this.sessions.size >= MAX_MUX_SESSIONS) {
          this.sendEnd(frame.sessionId, true);
          return;
        }
        if (!memoryGuard.admit(ADMISSION_RESERVE_BYTES, false)) {
          this.waitForAdmission(frame);
          return;
        }
      }
      this.openSession(frame.sessionId, frame.target);
      if (frame.option & MUX_OPTION_DATA) this.writeSession(frame.sessionId, frame.data);
      return;
    }
    if (frame.status === MUX_STATUS_KEEP) {
      if (frame.option & MUX_OPTION_DATA) this.writeSession(frame.sessionId, frame.data);
      return;
    }
    if (frame.status === MUX_STATUS_END) {
      this.closeSession(frame.sessionId, Boolean(frame.option & MUX_OPTION_ERROR));
    }
  }

  openSession(sessionId, target) {
    this.closeSession(sessionId, false, true);
    const session = { id: sessionId, target, remote: null, udp: null, connected: false, closed: false };
    this.sessions.set(sessionId, session);
    const isCurrentSession = () => !this.closed && !session.closed && this.sessions.get(sessionId) === session;

    if (target.network === 'udp') {
      session.udp = createBoostedUdpTransport(target.host, target.port, this.profile, {
        onMessage: (msg) => {
          if (!isCurrentSession()) return;
          updateTraffic(this.user, msg.length, 'downlink', this.touch);
          this.sendData(sessionId, msg, true);
        },
        onError: (err) => {
          if (!isCurrentSession()) return;
          if (!this.quietDetails) logTransportError(`[${this.label}] UDP error:`, err);
          this.sendEnd(sessionId, true);
          this.closeSession(sessionId, true);
        },
        onClose: () => {
          if (!isCurrentSession()) return;
          this.sendEnd(sessionId, false);
          this.closeSession(sessionId, false, true);
        }
      });
      session.connected = true;
      return;
    }

    session.remote = createBoostedTcpConnection(target.host, target.port, this.profile);
    if (this.paused) {
      try { session.remote.pause(); } catch (_) {}
    }
    session.remote.setNoDelay(true);
    session.remote.setKeepAlive(true, 30000);
    // Bound connection attempts, but do not expire an established quiet TCP
    // substream; the peer/socket lifecycle determines when it ends.
    session.remote.setTimeout(this.profile.connectTimeoutMs || CONNECT_TIMEOUT_MS);
    session.remote.once('connect', () => {
      if (!isCurrentSession()) return;
      session.connected = true;
      session.remote.setTimeout(0);
    });
    session.remote.on('data', (data) => {
      if (!isCurrentSession()) return;
      updateTraffic(this.user, data.length, 'downlink', this.touch);
      this.sendData(sessionId, data);
    });
    session.remote.once('error', (err) => {
      if (!isCurrentSession()) return;
      if (!this.quietDetails) logTransportError(`[${this.label}] TCP error:`, err, `${target.host}:${target.port} ${err && err.message ? err.message : ''}`);
      this.sendEnd(sessionId, true);
      this.closeSession(sessionId, true);
    });
    session.remote.on('timeout', () => {
      if (!isCurrentSession() || session.connected) return;
      this.sendEnd(sessionId, true);
      this.closeSession(sessionId, true);
    });
    session.remote.on('close', () => {
      // A late close from an old socket must not close a newly opened stream
      // that reused the same MUX session ID.
      if (!isCurrentSession()) return;
      this.sendEnd(sessionId, false);
      this.closeSession(sessionId, false, true);
    });
  }

  writeSession(sessionId, data) {
    if (!data || data.length === 0) return;
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) return;

    if (session.target.network === 'udp') {
      updateTraffic(this.user, data.length, 'uplink', this.touch);
      session.udp.send(data).catch((err) => {
        if (session.closed) return;
        if (!this.quietDetails) logTransportError(`[${this.label}] UDP send/resolve failed:`, err);
        markBoosterConnectFailure(session.target.host, session.target.port, err?.udpAddress || '', err);
        this.sendEnd(sessionId, true);
        this.closeSession(sessionId, true);
      });
      return;
    }

    if (!session.remote || session.remote.destroyed) return;
    updateTraffic(this.user, data.length, 'uplink', this.touch);
    // net.Socket accepts writes while connecting. Stop parsing further mux
    // frames when its write buffer is full, and resume only on drain/close.
    try {
      if (!session.remote.write(data)) this.blockInput(session.remote);
    } catch (err) {
      this.sendEnd(sessionId, true);
      this.closeSession(sessionId, true);
    }
  }

  sendData(sessionId, data, udp = false) {
    // Preserve a UDP datagram as one mux frame, so overload cannot drop half of
    // it. TCP data is always delivered in order and can be backpressured.
    if (udp && data.length <= 65535) {
      this.send(encodeMuxFrame(sessionId, MUX_STATUS_KEEP, MUX_OPTION_DATA, null, data), { udp: true });
      return;
    }
    for (const chunk of splitMuxData(data)) {
      this.send(encodeMuxFrame(sessionId, MUX_STATUS_KEEP, MUX_OPTION_DATA, null, chunk));
    }
  }

  sendEnd(sessionId, hasError = false) {
    this.send(encodeMuxFrame(sessionId, MUX_STATUS_END, hasError ? MUX_OPTION_ERROR : 0));
  }

  closeSession(sessionId, hasError = false, silent = false) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.closed = true;
    destroySocket(session.remote);
    closeUdpSocket(session.udp);
    this.sessions.delete(sessionId);
    if (hasError && !silent && !this.quietDetails) logSensitive(`[${this.label}] Session closed with error:`, String(sessionId));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.inputUnblock?.();
    this.inputUnblock = null;
    this.blockedInputSocket = null;
    if (this.pendingAdmissionFrame) {
      pendingMuxAdmissions -= 1;
      this.pendingAdmissionFrame = null;
    }
    clearTimeout(this.admissionTimer);
    this.admissionTimer = null;
    for (const resolve of this.inputWaiters.splice(0)) resolve();
    for (const id of Array.from(this.sessions.keys())) this.closeSession(id, false, true);
    this.buffer = Buffer.alloc(0);
  }
}

function normalizeIpAddress(ip) {
  let value = String(ip || '').trim();
  if (!value) return '';
  value = value.replace(/^::ffff:/i, '');
  value = value.replace(/^\[/, '').replace(/\]$/, '');
  const zoneIndex = value.indexOf('%');
  if (zoneIndex >= 0) value = value.slice(0, zoneIndex);
  return value;
}

function isPrivateOrProxyIp(ip) {
  const h = normalizeIpAddress(ip).toLowerCase();
  if (!h) return true;
  if (h === 'unknown' || h === 'localhost' || h === '::1') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  if (h === '0.0.0.0' || h === '::') return true;
  if (/^(fc|fd)[0-9a-f]{2}:/i.test(h) || /^fe80:/i.test(h)) return true;
  return false;
}

function getClientIp(req) {
  const cfIp = normalizeIpAddress(req.headers['cf-connecting-ip']);
  if (cfIp && !isPrivateOrProxyIp(cfIp)) return cfIp;

  const realIp = normalizeIpAddress(req.headers['x-real-ip']);
  if (realIp && !isPrivateOrProxyIp(realIp)) return realIp;

  const xff = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map((x) => normalizeIpAddress(x))
    .filter(Boolean);
  const publicForwarded = xff.find((ip) => !isPrivateOrProxyIp(ip));
  if (publicForwarded) return publicForwarded;
  if (xff[0]) return xff[0];

  return normalizeIpAddress(req.ip || req.socket.remoteAddress || 'unknown') || 'unknown';
}

function getLoginState(ip) {
  const now = Date.now();
  let state = loginAttempts.get(ip);
  if (!state || now - state.firstAt > LOGIN_WINDOW_MS) {
    state = { count: 0, firstAt: now, lockedUntil: 0 };
    loginAttempts.set(ip, state);
  }
  return state;
}

function isLoginLocked(ip) {
  const state = getLoginState(ip);
  if (state.lockedUntil && Date.now() < state.lockedUntil) return state.lockedUntil;
  if (state.lockedUntil && Date.now() >= state.lockedUntil) {
    loginAttempts.delete(ip);
  }
  return 0;
}

function recordLoginFailure(ip) {
  const state = getLoginState(ip);
  state.count += 1;
  if (state.count >= LOGIN_MAX_ATTEMPTS) {
    state.lockedUntil = Date.now() + LOGIN_LOCK_MS;
  }
  loginAttempts.set(ip, state);
  return state;
}

function recordLoginSuccess(ip) {
  loginAttempts.delete(ip);
}

function requireAuth(req, res, next) {
  const token = req.cookies.admin_session;
  if (token && activeSessions.has(token)) return next();
  return res.status(401).json({ error: 'Unauthorized' });
}

function buildUsersSnapshot() {
  return DB.users.map((user) => {
    pruneStaleConnections(user.id, ACTIVE_CONNECTION_STALE_MS);
    pruneClientSlots(user.id);
    return {
      ...user,
      used_bytes: getEffectiveUsedBytes(user),
      uplink_bytes: getEffectiveUplinkBytes(user),
      downlink_bytes: getEffectiveDownlinkBytes(user),
      last_seen: getEffectiveLastSeen(user),
      connections: activeConnections.get(user.id)?.size || 0,
      active_clients: getClientSlotCount(user.id)
    };
  });
}

function readNumberFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = String(fs.readFileSync(filePath, 'utf8')).trim();
    if (!raw || raw === 'max') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch (_) {
    return null;
  }
}

function readMemoryStatValue(filePath, key) {
  try {
    if (!fs.existsSync(filePath)) return 0;
    const lines = fs.readFileSync(filePath, 'utf8').split(/\n+/);
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts[0] === key) {
        const n = Number(parts[1]);
        return Number.isFinite(n) && n > 0 ? n : 0;
      }
    }
  } catch (_) {}
  return 0;
}

function getSystemMemoryStats() {
  // On any container plan, /proc/meminfo may describe the host rather than the
  // memory budget that can OOM-kill this service. Report the same limit and
  // usage used by the guard, with the RSS fallback explicitly labelled.
  if (!memoryGuard.enabled) memoryGuard.sample();
  if (memoryGuard.limitResolvedBytes && memoryGuard.usedBytes) {
    const total = memoryGuard.limitResolvedBytes;
    const used = memoryGuard.usedBytes;
    return { total, used, percent: Math.round((used / total) * 100), source: memoryGuard.usageSource };
  }
  // Fallback to host statistics when no process/container limit is available.
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
    const totalKb = Number((meminfo.match(/^MemTotal:\s+(\d+)/m) || [])[1] || 0);
    const availableKb = Number((meminfo.match(/^MemAvailable:\s+(\d+)/m) || [])[1] || 0);
    if (totalKb > 0 && availableKb > 0) {
      const total = totalKb * 1024;
      const used = Math.max(0, (totalKb - availableKb) * 1024);
      return { total, used, percent: Math.round((used / Math.max(1, total)) * 100), source: 'proc-meminfo' };
    }
  } catch (_) {}

  // Fallback for minimal containers where /proc/meminfo is unavailable. Use raw
  // cgroup usage, not working-set subtraction, because subtracting inactive_file
  // made the dashboard show unrealistically low values (4-7%) on some platforms.
  const v2Current = readNumberFile('/sys/fs/cgroup/memory.current');
  const v2Max = readNumberFile('/sys/fs/cgroup/memory.max');
  if (v2Current !== null && v2Max && v2Max > 0 && v2Max < Number.MAX_SAFE_INTEGER) {
    return { total: v2Max, used: v2Current, percent: Math.round((v2Current / Math.max(1, v2Max)) * 100), source: 'cgroup-v2-raw' };
  }

  const v1Current = readNumberFile('/sys/fs/cgroup/memory/memory.usage_in_bytes');
  const v1Max = readNumberFile('/sys/fs/cgroup/memory/memory.limit_in_bytes');
  if (v1Current !== null && v1Max && v1Max > 0 && v1Max < 9e15) {
    return { total: v1Max, used: v1Current, percent: Math.round((v1Current / Math.max(1, v1Max)) * 100), source: 'cgroup-v1-raw' };
  }

  const total = os.totalmem();
  const used = Math.max(0, total - os.freemem());
  return { total, used, percent: Math.round((used / Math.max(1, total)) * 100), source: 'os' };
}

function buildStatsSnapshot() {
  const memory = process.memoryUsage();
  const systemMemory = getSystemMemoryStats();
  const totalTraffic = DB.users.reduce((sum, u) => sum + getEffectiveUsedBytes(u), 0);
  let activeClientCount = 0;
  for (const user of DB.users) activeClientCount += getClientSlotCount(user.id);
  return {
    ram_usage: Math.max(0, Math.min(100, systemMemory.percent)),
    ram_used: systemMemory.used,
    ram_total: systemMemory.total,
    ram_source: systemMemory.source,
    node_heap_usage: Math.round((memory.heapUsed / Math.max(1, memory.heapTotal)) * 100),
    cpu_usage: getCpuUsagePercent(),
    uptime: Math.round(process.uptime()),
    total_traffic: totalTraffic,
    users_count: DB.users.length,
    active_count: DB.users.filter((u) => u.is_active === 1 && !isUserExpiredEffective(u)).length,
    active_clients: activeClientCount,
    online_users: activeClientCount,
    ws_connections: Array.from(activeConnections.values()).reduce((sum, map) => sum + map.size, 0),
    xhttp_sessions: xhttpSessions.size,
    ws_path: WS_PATH,
    xhttp_path: XHTTP_PATH,
    traffic_chart: getTrafficChart()
  };
}

function buildSubSnapshot(user) {
  const used = getEffectiveUsedBytes(user);
  const unlimited = Number(user.traffic_limit || 0) === 0;
  const remaining = unlimited ? null : Math.max(0, user.traffic_limit - used);
  const percent = unlimited ? null : Number(calcPercent(used, user.traffic_limit).toFixed(1));
  const progressWidth = unlimited ? 100 : Number(calcPercent(used, user.traffic_limit).toFixed(2));
  const rawStatus = getUserStatus(user);
  const unavailable = rawStatus !== 'Active';
  const status = unavailable ? 'INACTIVE' : 'ACTIVE';
  return {
    used_bytes: used,
    used_formatted: formatBytes(used),
    uplink_bytes: getEffectiveUplinkBytes(user),
    uplink_formatted: formatBytes(getEffectiveUplinkBytes(user)),
    downlink_bytes: getEffectiveDownlinkBytes(user),
    downlink_formatted: formatBytes(getEffectiveDownlinkBytes(user)),
    remaining_bytes: remaining,
    remaining_formatted: remaining === null ? 'Unlimited' : formatBytes(remaining),
    unlimited,
    percent,
    percent_label: unlimited ? '∞' : `${percent}%`,
    progress_width: progressWidth,
    is_danger: unavailable || (!unlimited && user.traffic_limit > 0 && (used / user.traffic_limit) > 0.9),
    expired: rawStatus === 'Expired',
    inactive: rawStatus === 'Inactive',
    status,
    status_class: unavailable ? 'expired' : 'active',
    ring_theme: unavailable ? 'red' : (unlimited ? 'green' : 'gold'),
    expiry: user.expiry_time === 0 ? 'Never' : formatTehranDate(user.expiry_time),
    last_seen: getEffectiveLastSeen(user) === 0 ? 'Never' : formatTehranDate(getEffectiveLastSeen(user))
  };
}

function writeSse(res, event, data) {
  try {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  } catch (_) {}
}

function setupSse(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    'connection': 'keep-alive',
    'x-accel-buffering': 'no'
  });
  try { res.flushHeaders?.(); } catch (_) {}
}

function broadcastRealtimeNow() {
  if (adminEventClients.size) {
    const snapshot = { stats: buildStatsSnapshot(), users: buildUsersSnapshot() };
    for (const res of Array.from(adminEventClients)) writeSse(res, 'snapshot', snapshot);
  }

  for (const [subId, clients] of Array.from(subEventClients.entries())) {
    const user = DB.users.find((u) => u.sub_id === subId);
    if (!user) {
      for (const res of Array.from(clients)) writeSse(res, 'deleted', { deleted: true });
      continue;
    }
    const snapshot = buildSubSnapshot(user);
    for (const res of Array.from(clients)) writeSse(res, 'snapshot', snapshot);
  }
}

function scheduleRealtimeBroadcast() {
  if (realtimeBroadcastTimer) return;
  realtimeBroadcastTimer = setTimeout(() => {
    realtimeBroadcastTimer = null;
    broadcastRealtimeNow();
  }, 100);
}

// Deplexo's startup/health probe accepts both /health and /healthz on starters.
// Keep them unauthenticated, cheap and uncached; never touch the database here.
function healthResponse(req, res) {
  res.set('cache-control', 'no-store').type('text/plain')
    .send(PUBLIC_HEALTH_MINIMAL ? 'ok\n' : `ok - ${BUILD_ID}\n`);
}
app.get('/health', healthResponse);
app.get('/healthz', healthResponse);

app.get('/api/health', (req, res) => {
  if (PUBLIC_HEALTH_MINIMAL) {
    res.vary('Cookie').set('cache-control', 'no-store');
    const token = req.cookies.admin_session;
    if (!token || !activeSessions.has(token)) return res.json({ ok: true });
  }
  const heapUsed = process.memoryUsage().heapUsed;
  const heapLimit = v8.getHeapStatistics().heap_size_limit;
  res.set('cache-control', 'no-store').json({
    ok: true,
    build: BUILD_ID,
    node: process.version,
    port: PORT,
    db_path: DB_PATH,
    storage: storageMode(DB_PATH),
    memory_limit_mb: EFFECTIVE_MEMORY_LIMIT_MB || null,
    detected_memory_limit_mb: CONSTRAINED_MEMORY_MB || null,
    low_memory_mode: LOW_MEMORY_MODE,
    node_heap: { used_mb: Math.round(heapUsed / (1024 * 1024)), limit_mb: Math.round(heapLimit / (1024 * 1024)) },
    event_loop_delay: {
      resolution_ms: 20,
      window_ms: 10000,
      current: eventLoopDelaySnapshot(),
      previous: previousEventLoopWindow
    },
    udp_drops: { ...udpDrops },
    transports: {
      websocket: {
        ...transportCounters.websocket,
        active: transportCounters.websocket.opened - transportCounters.websocket.closed
      },
      xhttp: {
        ...transportCounters.xhttp,
        active: transportCounters.xhttp.opened - transportCounters.xhttp.closed,
        packet_readers_active: activePacketReaders,
        packet_readers_limit: MAX_PACKET_READERS,
        packet_readers_waiting: packetReaderWaiters.length,
        packet_reader_waiters_limit: MAX_PACKET_WAITERS,
        packet_readers_per_session_limit: MAX_PACKET_READERS_PER_SESSION,
        packet_posts_503: transportCounters.xhttp_packet_503,
        packet_posts_413: transportCounters.xhttp_packet_413
      },
      reality: {
        ...transportCounters.reality,
        active: transportCounters.reality.opened - transportCounters.reality.closed,
        ...realityBridge.health()
      }
    },
    memory_guard: {
      ...memoryGuard.stats(),
      pending_ws_upgrades: pendingWsUpgrades,
      pending_xhttp_sessions: pendingXhttpAdmissions.size,
      pending_xhttp_requests: pendingXhttpAdmissionRequests,
      pending_xhttp_requests_limit: MAX_XHTTP_ADMISSION_WAITERS,
      pending_mux_streams: pendingMuxAdmissions,
      xhttp_packet_buffer_bytes: xhttpQueuedPacketBytes,
      xhttp_packet_buffer_limit_bytes: MAX_XHTTP_QUEUED_BYTES,
      xhttp_packet_buffer_count: xhttpQueuedPacketCount,
      xhttp_packet_buffer_limit_count: MAX_XHTTP_QUEUED_PACKETS
    }
  });
});

function keepaliveSnapshot() {
  return {
    enabled: keepaliveEnabled,
    configured_enabled: KEEPALIVE_INITIAL_ENABLED,
    auto_detect: KEEPALIVE_AUTO_DETECT,
    url: KEEPALIVE_URL || selfPingHealthUrl || '(not set)',
    source: KEEPALIVE_URL ? 'KEEPALIVE_URL env' : (selfPingHealthUrl ? 'auto-detected' : 'none'),
    interval_ms: KEEPALIVE_INTERVAL_MS,
    interval_sec: Math.round(KEEPALIVE_INTERVAL_MS / 1000),
    total_pings: keepalivePingCount,
    in_flight: keepaliveRequests.size,
    last_success_at: keepaliveLastSuccessAt ? new Date(keepaliveLastSuccessAt).toISOString() : 'never',
    last_error: keepaliveLastError || null
  };
}

app.get('/api/keepalive', requireAuth, (req, res) => {
  res.set('cache-control', 'no-store').json(keepaliveSnapshot());
});

// This changes only this process's optional self-ping, never client sockets.
// The environment default is restored on restart; other replicas are unchanged.
// A host may suspend a quiet service when pings are paused; the admin decides.
app.post('/api/keepalive', requireAuth, (req, res) => {
  if (typeof req.body?.enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled must be a boolean' });
  }
  const next = req.body.enabled;
  if (next !== keepaliveEnabled) {
    keepaliveEnabled = next;
    if (next) {
      rememberPublicSelfUrl(req);
    } else {
      for (const controller of keepaliveRequests) controller.abort();
    }
    log('[KEEPALIVE] Temporarily ' + (next ? 'resumed' : 'paused') + ' by admin');
  }
  return res.set('cache-control', 'no-store').json({ ...keepaliveSnapshot(), temporary: true });
});

app.options(`${XHTTP_PATH}/*`, (req, res) => {
  res.writeHead(204, XHTTP_RESPONSE_HEADERS);
  res.end();
});

app.get([`${XHTTP_PATH}/:sessionId`, `${XHTTP_PATH}/:sessionId/`], async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  if (sessionId.length < 1 || sessionId.length > 256) {
    res.writeHead(400, XHTTP_RESPONSE_HEADERS);
    res.end();
    return;
  }
  try {
    const session = await getXHttpSession(sessionId);
    if (req.destroyed || res.destroyed) return;
    session.attachDownlink(req, res);
  } catch (err) {
    if (err.statusCode === 503) res.setHeader('Retry-After', '1');
    res.writeHead(err.statusCode || 500, XHTTP_RESPONSE_HEADERS);
    res.end();
  }
});

// HTTP stream-up upload channel: one long-lived POST carrying ordered traffic bytes.
app.post([`${XHTTP_PATH}/:sessionId`, `${XHTTP_PATH}/:sessionId/`], async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  if (sessionId.length < 1 || sessionId.length > 256) {
    res.writeHead(400, XHTTP_RESPONSE_HEADERS);
    res.end();
    return;
  }

  let session;
  try { session = await getXHttpSession(sessionId); }
  catch (err) {
    if (err.statusCode === 503) res.setHeader('Retry-After', '1');
    res.writeHead(err.statusCode || 500, XHTTP_RESPONSE_HEADERS);
    res.end();
    req.resume();
    return;
  }
  if (req.destroyed || res.destroyed) return;
  if (!session.clientIp || session.clientIp === 'unknown') {
    session.clientIp = getClientIp(req);
    session.userAgent = String(req.headers['user-agent'] || session.userAgent || '');
  }
  let failed = false;
  req.setTimeout(0);
  res.setTimeout(0);
  res.writeHead(200, XHTTP_RESPONSE_HEADERS);

  req.on('data', (chunk) => {
    if (failed) return;
    req.pause();
    session.processStreamChunk(chunk).then(() => {
      if (!failed) req.resume();
    }).catch((err) => {
      failed = true;
      logTransportError('[HTTP stream-up] failed:', err);
      session.close('stream-up failed');
      try { res.end(); } catch (_) {}
    });
  });

  req.on('end', () => {
    const finish = () => { if (!res.writableEnded) res.end(); };
    session.streamQueue.then(finish, finish);
  });
  req.on('error', () => {
    failed = true;
    session.close('stream-up request error');
    try { res.end(); } catch (_) {}
  });
  req.on('aborted', () => {
    failed = true;
    session.close('stream-up aborted');
  });
});

app.post([`${XHTTP_PATH}/:sessionId/:seq`, `${XHTTP_PATH}/:sessionId/:seq/`], async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const seq = Number(req.params.seq);
  if (sessionId.length < 1 || sessionId.length > 256 || !Number.isSafeInteger(seq) || seq < 0) {
    res.writeHead(400, XHTTP_RESPONSE_HEADERS);
    res.end();
    return;
  }

  let releaseReader;
  try {
    const session = await getXHttpSession(sessionId);
    releaseReader = await acquirePacketReader(req, sessionId);
    const body = await readRequestBody(req, MAX_XHTTP_POST_SIZE);
    // This permit bounds simultaneous request-body reads, not how long an
    // upstream DNS lookup/connect/write takes. Holding it until processPacket
    // drains lets one slow destination monopolize every reader and stall
    // unrelated HTTP sessions. processPacket immediately reserves the body in
    // the separately bounded global/session packet queues before it can await.
    releaseReader();
    releaseReader = null;
    if (!session.clientIp || session.clientIp === 'unknown') {
      session.clientIp = getClientIp(req);
      session.userAgent = String(req.headers['user-agent'] || session.userAgent || '');
    }
    await session.processPacket(seq, body);
    res.writeHead(200, XHTTP_RESPONSE_HEADERS);
    res.end();
  } catch (err) {
    logTransportError('[HTTP] POST failed:', err);
    const status = err?.statusCode || (err?.message === 'request body too large' ? 413 : 500);
    if (status === 503) transportCounters.xhttp_packet_503 += 1;
    else if (status === 413) transportCounters.xhttp_packet_413 += 1;
    if (!res.headersSent) {
      if (status === 503) res.setHeader('Retry-After', '1');
      res.writeHead(status, XHTTP_RESPONSE_HEADERS);
    }
    try { res.end(); } catch (_) {}
    if (!req.destroyed) req.resume();
  } finally {
    releaseReader?.();
  }
});

app.post('/api/login', (req, res) => {
  const ip = getClientIp(req);
  const lockedUntil = isLoginLocked(ip);
  if (lockedUntil) {
    const retryAfter = Math.ceil((lockedUntil - Date.now()) / 1000);
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).json({ success: false, error: 'Too many login attempts. Try again later.', retry_after: retryAfter });
  }

  const { username, password } = req.body || {};
  if (DB.admin && DB.admin.username === username && verifyPassword(password || '', DB.admin.password_hash)) {
    // Auto-upgrade legacy SHA-256 hashes to scrypt after a successful login.
    if (needsRehash(DB.admin.password_hash)) {
      DB.admin.password_hash = hashPassword(password || '');
      scheduleSaveDB(false);
    }
    recordLoginSuccess(ip);
    const token = crypto.randomBytes(32).toString('hex');
    activeSessions.add(token);
    res.cookie('admin_session', token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
      maxAge: 24 * 60 * 60 * 1000
    });
    return res.json({ success: true });
  }

  const state = recordLoginFailure(ip);
  return res.status(401).json({ success: false, error: 'Invalid credentials', attempts_left: Math.max(0, LOGIN_MAX_ATTEMPTS - state.count) });
});

app.post('/api/logout', requireAuth, (req, res) => {
  activeSessions.delete(req.cookies.admin_session);
  res.clearCookie('admin_session');
  res.json({ success: true });
});

app.post('/api/admin/change-password', requireAuth, (req, res) => {
  const { current_password, new_password } = req.body || {};
  const nextPassword = String(new_password || '');

  if (!DB.admin || !verifyPassword(current_password || '', DB.admin.password_hash)) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }
  if (nextPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters' });
  }

  DB.admin.password_hash = hashPassword(nextPassword);
  scheduleSaveDB(false);
  activeSessions.clear();
  res.clearCookie('admin_session');
  log('[Admin] Password changed');
  res.json({ success: true, relogin: true });
});

app.post('/api/backup/restore', requireAuth, (req, res) => {
  const incomingUsers = Array.isArray(req.body?.users) ? req.body.users : null;
  const overwrite = req.body?.overwrite === true;
  if (!incomingUsers) return res.status(400).json({ error: 'Invalid backup: users array is required' });
  if (incomingUsers.length > 10000) return res.status(400).json({ error: 'Invalid backup: too many users' });

  const restoredUsers = incomingUsers.map(normalizeUser).filter(Boolean);
  if (restoredUsers.length !== incomingUsers.length) {
    return res.status(400).json({ error: 'Invalid backup: one or more users are malformed' });
  }

  const duplicateKeys = (a, b) => {
    return (a.id && b.id && a.id === b.id) ||
      (a.uuid && b.uuid && String(a.uuid).toLowerCase() === String(b.uuid).toLowerCase()) ||
      (a.sub_id && b.sub_id && a.sub_id === b.sub_id) ||
      (a.remark && b.remark && a.remark === b.remark);
  };

  let added = 0;
  let overwritten = 0;
  let skipped = 0;

  for (const restored of restoredUsers) {
    const idx = DB.users.findIndex((existing) => duplicateKeys(existing, restored));
    if (idx >= 0) {
      if (overwrite) {
        forceClearUserConnections(DB.users[idx].id, 'backup overwrite');
        DB.users[idx] = restored;
        overwritten += 1;
      } else {
        skipped += 1;
      }
    } else {
      DB.users.unshift(restored);
      added += 1;
    }
  }

  pendingTrafficBytes.clear();
  pendingUplinkBytes.clear();
  pendingDownlinkBytes.clear();
  pendingLastSeen.clear();
  for (const deviceMap of activeDevices.values()) {
    for (const device of deviceMap.values()) clearTimeout(device.closeTimer);
  }
  activeDevices.clear();
  for (const activityMap of activeClientActivity.values()) {
    for (const item of activityMap.values()) clearTimeout(item.closeTimer);
  }
  activeClientActivity.clear();

  scheduleRealtimeBroadcast();
  scheduleSaveDB(false);
  log('[Backup] Merge restored:', `added=${added} overwritten=${overwritten} skipped=${skipped}`);
  res.json({ success: true, added, overwritten, skipped, users_count: DB.users.length });
});

app.get('/api/stats', requireAuth, (req, res) => {
  res.json(buildStatsSnapshot());
});

app.get('/api/users', requireAuth, (req, res) => {
  res.json({ users: buildUsersSnapshot() });
});

app.get('/api/debug/active', requireAuth, (req, res) => {
  const now = Date.now();
  const users = DB.users.map((user) => {
    pruneActiveClientActivity(user.id);
    pruneStaleConnections(user.id, ACTIVE_CONNECTION_STALE_MS);
    const activityMap = getActivityMap(user.id, false) || new Map();
    const connMap = activeConnections.get(user.id) || new Map();
    const deviceMap = getDeviceMap(user.id, false) || new Map();
    return {
      id: user.id,
      remark: user.remark,
      active_clients: getActiveClientActivityCount(user.id),
      connected_endpoints: getConnectedEndpointCount(user.id),
      raw_connections: connMap.size,
      activity: Array.from(activityMap.entries()).map(([key, item]) => ({
        key,
        ip: item.ip,
        ipGroup: item.ipGroup,
        uaFamily: item.uaFamily,
        transports: Array.from(item.transports || []),
        firstActivityAgoMs: now - Number(item.firstActivity || now),
        lastActivityAgoMs: now - Number(item.lastActivity || now),
        activityCount: Number(item.activityCount || 0),
        hasCloseTimer: Boolean(item.closeTimer),
        exactEndpoints: Array.from((item.exactEndpoints || new Map()).values()).map((exact) => ({
          ip: exact.ip,
          uaFamily: exact.uaFamily,
          transports: Array.from(exact.transports || []),
          firstActivityAgoMs: now - Number(exact.firstActivity || now),
          lastActivityAgoMs: now - Number(exact.lastActivity || now),
          activityCount: Number(exact.activityCount || 0),
          stableForSplit: (now - Number(exact.firstActivity || now) >= ACTIVE_CLIENT_SPLIT_STABLE_MS) && Number(exact.activityCount || 0) >= 2
        })),
        connectedExactIps: Array.from(new Set(Array.from(connMap.values()).filter((conn) => conn.clientKey === key).map((conn) => conn.ip))).map((ip) => {
          const related = Array.from(connMap.values()).filter((conn) => conn.clientKey === key && conn.ip === ip);
          const firstSeen = Math.min(...related.map((conn) => Number(conn.createdAt || now)));
          const lastSeen = Math.max(...related.map((conn) => Math.max(Number(conn.lastDataAt || 0), Number(conn.lastPongAt || 0), Number(conn.lastSeen || 0), Number(conn.createdAt || 0))));
          return { ip, firstSeenAgoMs: now - firstSeen, lastSeenAgoMs: now - lastSeen, stableForSplit: now - firstSeen >= ACTIVE_CLIENT_SPLIT_STABLE_MS, connections: related.length };
        })
      })),
      connections: Array.from(connMap.values()).map((conn) => ({
        id: conn.id,
        kind: conn.kind,
        ip: conn.ip,
        clientKey: conn.clientKey,
        createdAgoMs: now - Number(conn.createdAt || now),
        lastSeenAgoMs: now - Number(conn.lastSeen || now),
        lastDataAgoMs: conn.lastDataAt ? now - Number(conn.lastDataAt) : null,
        lastPongAgoMs: conn.lastPongAt ? now - Number(conn.lastPongAt) : null,
        wsDashboardOffline: Boolean(conn.wsDashboardOffline)
      })),
      devices: Array.from(deviceMap.values()).map((device) => ({
        id: device.id,
        state: device.state,
        connections: device.connections?.size || 0,
        anchors: device.anchorConnections?.size || 0,
        passives: device.passiveConnections?.size || 0,
        lastSeenAgoMs: now - Number(device.lastSeen || now),
        lastTrafficAgoMs: device.lastTrafficAt ? now - Number(device.lastTrafficAt) : null,
        ipSet: Array.from(device.ipSet || []),
        ipGroupSet: Array.from(device.ipGroupSet || []),
        uaFamily: device.uaFamily
      }))
    };
  });
  res.json({
    now,
    debug_enabled: DEBUG_ACTIVE_CLIENTS,
    settings: {
      ACTIVE_CLIENT_TTL_MS,
      ACTIVE_CLIENT_STABILIZE_MS,
      ACTIVE_CLIENT_SPLIT_STABLE_MS,
      WS_PING_INTERVAL_MS,
      WS_DASHBOARD_OFFLINE_MS,
      WS_TERMINATE_MS,
      XHTTP_MAX_CONNECTIONS_PER_COHORT,
      XHTTP_MIN_IDLE_BEFORE_TRIM_MS,
      XHTTP_CLOSES_LIVE_COHORT_STREAMS: false
    },
    users
  });
});

app.get('/api/events', requireAuth, (req, res) => {
  setupSse(req, res);
  adminEventClients.add(res);
  writeSse(res, 'snapshot', { stats: buildStatsSnapshot(), users: buildUsersSnapshot() });
  const heartbeat = setInterval(() => writeSse(res, 'ping', { now: Date.now() }), 25000);
  req.on('close', () => {
    clearInterval(heartbeat);
    adminEventClients.delete(res);
  });
});

app.post('/api/users', requireAuth, (req, res) => {
  const { remark, traffic_limit_gb, expiry_days, ip_limit, connection_limit } = req.body || {};
  const cleanRemark = String(remark || '').trim();
  if (!cleanRemark) return res.status(400).json({ error: 'Remark is required' });
  if (DB.users.some((u) => u.remark === cleanRemark)) return res.status(400).json({ error: 'Username must be unique' });

  const limitGB = parseUserNumber(traffic_limit_gb, 0);
  const expiryDays = parseUserNumber(expiry_days, 0);
  const connectionLimit = Math.max(0, Math.floor(parseUserNumber(connection_limit ?? ip_limit, 0)));
  const host = req.get('host') || '';
  let createdOn = 'other';
  if (host.includes('railway.app')) createdOn = 'railway';
  else if (host.includes('koyeb.app')) createdOn = 'koyeb';

  const user = {
    id: crypto.randomUUID(),
    remark: cleanRemark,
    uuid: crypto.randomUUID(),
    sub_id: crypto.randomBytes(8).toString('hex'),
    traffic_limit: limitGB > 0 ? Math.floor(limitGB * 1024 * 1024 * 1024) : 0,
    connection_limit: connectionLimit,
    used_bytes: 0,
    uplink_bytes: 0,
    downlink_bytes: 0,
    expiry_time: expiryDays > 0 ? Date.now() + Math.floor(expiryDays * 24 * 60 * 60 * 1000) : 0,
    last_seen: 0,
    is_active: 1,
    protocol: 'ws+http',
    created_on: createdOn,
    created_at: new Date().toISOString()
  };

  DB.users.unshift(user);
  scheduleRealtimeBroadcast();
  scheduleSaveDB(false);
  logSensitive('[User] Created:', user.remark);
  res.json({ success: true, user });
});

app.delete('/api/users/:id', requireAuth, (req, res) => {
  const before = DB.users.length;
  const user = DB.users.find((u) => u.id === req.params.id);
  pendingTrafficBytes.delete(req.params.id);
  pendingUplinkBytes.delete(req.params.id);
  pendingDownlinkBytes.delete(req.params.id);
  pendingLastSeen.delete(req.params.id);
  DB.users = DB.users.filter((u) => u.id !== req.params.id);
  if (DB.users.length < before) {
    closeUserConnections(req.params.id, 'user deleted');
    scheduleRealtimeBroadcast();
    scheduleSaveDB(false);
    logSensitive('[User] Deleted:', user ? user.remark : req.params.id);
    return res.json({ success: true });
  }
  return res.status(404).json({ error: 'User not found' });
});

app.post('/api/users/:id/toggle', requireAuth, (req, res) => {
  flushTrafficBuffers();
  const user = DB.users.find((u) => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  user.is_active = user.is_active === 1 ? 0 : 1;
  if (user.is_active === 0) closeUserConnections(user.id, 'user disabled');
  scheduleRealtimeBroadcast();
  scheduleSaveDB(false);
  res.json({ success: true, is_active: user.is_active });
});

app.post('/api/users/:id/reset', requireAuth, (req, res) => {
  const user = DB.users.find((u) => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  pendingTrafficBytes.delete(user.id);
  pendingUplinkBytes.delete(user.id);
  pendingDownlinkBytes.delete(user.id);
  pendingLastSeen.delete(user.id);
  user.used_bytes = 0;
  user.uplink_bytes = 0;
  user.downlink_bytes = 0;
  user.is_active = 1;
  user.last_seen = 0;
  scheduleRealtimeBroadcast();
  scheduleSaveDB(false);
  res.json({ success: true });
});

// Return the server-generated link rather than rebuilding direct parameters
// in the dashboard. A link is available only while the optional ingress is
// ready; this endpoint never returns the private key.
app.get('/api/users/:id/config/reality', requireAuth, (req, res) => {
  res.set('cache-control', 'no-store');
  const user = DB.users.find((u) => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const link = realityBridge.link(user);
  if (!link) return res.status(503).json({ error: 'Direct channel unavailable' });
  return res.json({ link });
});

app.get('/api/users/:id/qr/:type', requireAuth, async (req, res) => {
  try {
    const user = DB.users.find((u) => u.id === req.params.id);
    if (!user) return res.status(404).type('text/plain').send('User not found');
    await sendQrSvg(res, getQrPayload(req, user, req.params.type));
  } catch (err) {
    log('[QR] Generate failed:', err && err.message ? err.message : 'unknown');
    res.status(500).type('text/plain').send('QR generation failed');
  }
});

app.put('/api/users/:id', requireAuth, (req, res) => {
  flushTrafficBuffers();
  const user = DB.users.find((u) => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const { remark, traffic_limit_gb, expiry_days, ip_limit, connection_limit } = req.body || {};
  const cleanRemark = String(remark || '').trim();
  if (!cleanRemark) return res.status(400).json({ error: 'Remark is required' });
  if (DB.users.some((u) => u.id !== user.id && u.remark === cleanRemark)) {
    return res.status(400).json({ error: 'Username must be unique' });
  }

  const limitGB = parseUserNumber(traffic_limit_gb, 0);
  const expiryDays = parseUserNumber(expiry_days, 0);
  const connectionLimit = Math.max(0, Math.floor(parseUserNumber(connection_limit ?? ip_limit, 0)));
  const oldConnectionLimit = Number(user.connection_limit || user.ip_limit || 0);

  user.remark = cleanRemark;
  user.traffic_limit = limitGB > 0 ? Math.floor(limitGB * 1024 * 1024 * 1024) : 0;
  user.connection_limit = connectionLimit;
  user.expiry_time = expiryDays > 0 ? Date.now() + Math.floor(expiryDays * 24 * 60 * 60 * 1000) : 0;

  if (oldConnectionLimit !== connectionLimit) {
    // Changing the connection limit invalidates the old session accounting.
    // Force-clear existing sessions so a previously unlimited connection cannot
    // reserve capacity and block the user's next connection.
    forceClearUserConnections(user.id, 'connection limit changed');
  }

  if (isUserExpired(user)) {
    user.is_active = 0;
    forceClearUserConnections(user.id, 'user edited and expired');
  } else {
    user.is_active = 1;
  }

  scheduleRealtimeBroadcast();
  scheduleSaveDB(false);
  logSensitive('[User] Edited:', user.remark);
  res.json({ success: true, user });
});

app.get('/qr/:sub_id/:type', async (req, res) => {
  try {
    const user = DB.users.find((u) => u.sub_id === req.params.sub_id);
    if (!user) return res.status(404).type('text/plain').send('Subscription not found');
    await sendQrSvg(res, getQrPayload(req, user, req.params.type));
  } catch (err) {
    log('[QR] Public generate failed:', err && err.message ? err.message : 'unknown');
    res.status(500).type('text/plain').send('QR generation failed');
  }
});

app.get('/sub/:sub_id/events', (req, res) => {
  const user = DB.users.find((u) => u.sub_id === req.params.sub_id);
  if (!user) return res.status(404).end();
  setupSse(req, res);
  if (!subEventClients.has(req.params.sub_id)) subEventClients.set(req.params.sub_id, new Set());
  const clients = subEventClients.get(req.params.sub_id);
  clients.add(res);
  writeSse(res, 'snapshot', buildSubSnapshot(user));
  const heartbeat = setInterval(() => writeSse(res, 'ping', { now: Date.now() }), 25000);
  req.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(res);
    if (clients.size === 0) subEventClients.delete(req.params.sub_id);
  });
});

app.get('/sub/:sub_id', (req, res) => {
  const user = DB.users.find((u) => u.sub_id === req.params.sub_id);
  if (!user) return res.status(404).type('text/plain').send('Not Found');

  const subscriptionLinks = buildSubscriptionLinks(req, user);
  const wsLink = subscriptionLinks[0];
  const xhttpLink = subscriptionLinks[1];
  const ua = String(req.headers['user-agent'] || '').toLowerCase();
  const accept = String(req.headers.accept || '').toLowerCase();

  // Smart subscription routing:
  // - Human browsers get the visual subscription page with separate copy buttons.
  // - clients/subscription updaters get base64 WS and HTTP configs plus
  //   the optional direct link only while that listener is ready.
  // - ?raw=1 always returns base64 subscription.
  // - ?html=1 always returns the visual page.
  const clientKeywords = [
    'v2ray', 'v2rayn', 'v2rayng', 'nekobox', 'nekoray', 'hiddify', 'sing-box', 'singbox',
    'shadowrocket', 'streisand', 'foxray', 'clash', 'mihomo', 'surge', 'quantumult',
    'loon', 'sager', 'sagernet', 'surfboard', 'sub-store', 'subconverter', 'go-http-client',
    'curl', 'wget', 'python-requests', 'okhttp'
  ];
  const browserKeywords = ['mozilla', 'chrome', 'chromium', 'safari', 'firefox', 'edg/', 'opr/', 'brave'];
  const isClient = clientKeywords.some((k) => ua.includes(k));
  const isBrowser = browserKeywords.some((k) => ua.includes(k)) && accept.includes('text/html') && !isClient;
  const wantsHtml = req.query.html === '1' || (isBrowser && req.query.raw !== '1');

  if (!wantsHtml) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Profile-Update-Interval', '24');
    res.setHeader('Subscription-Userinfo', `upload=${user.uplink_bytes || 0}; download=${user.downlink_bytes || 0}; total=${user.traffic_limit || 0}; expire=${user.expiry_time ? Math.floor(user.expiry_time / 1000) : 0}`);
    return res.send(Buffer.from(subscriptionLinks.join('\n')).toString('base64'));
  }

  const effectiveUsed = getEffectiveUsedBytes(user);
  const effectiveLastSeen = getEffectiveLastSeen(user);
  const usedFormatted = formatBytes(effectiveUsed);
  const uplinkFormatted = formatBytes(getEffectiveUplinkBytes(user));
  const downlinkFormatted = formatBytes(getEffectiveDownlinkBytes(user));
  const unlimitedTraffic = Number(user.traffic_limit || 0) === 0;
  const remainingFormatted = unlimitedTraffic ? 'Unlimited' : formatBytes(Math.max(0, user.traffic_limit - effectiveUsed));
  const numericPercent = unlimitedTraffic ? null : Number(calcPercent(effectiveUsed, user.traffic_limit).toFixed(1));
  const percent = unlimitedTraffic ? '∞' : numericPercent.toFixed(1);
  const progressWidth = unlimitedTraffic ? '100.00' : calcPercent(effectiveUsed, user.traffic_limit).toFixed(2);
  const rawStatusText = getUserStatus(user);
  const expired = rawStatusText !== 'Active';
  const statusText = expired ? 'INACTIVE' : 'ACTIVE';
  const isDanger = expired || (!unlimitedTraffic && user.traffic_limit > 0 && (effectiveUsed / user.traffic_limit) > 0.9);
  const expiryStr = user.expiry_time === 0 ? 'Never' : formatTehranDate(user.expiry_time);
  const lastSeenStr = effectiveLastSeen === 0 ? 'Never' : formatTehranDate(effectiveLastSeen);
  const remarkSafe = safeName(user.remark);
  const wsLinkJSON = JSON.stringify(wsLink);
  const xhttpLinkJSON = JSON.stringify(xhttpLink);
  const realityLink = subscriptionLinks[2] || '';
  const realityLinkJSON = JSON.stringify(realityLink);
  const allLinksJSON = JSON.stringify(subscriptionLinks.join('\n'));

  const subUrlJSON = JSON.stringify(buildSubUrl(req, user));
  const qrBase = `/qr/${user.sub_id}`;

  const ringColor = expired ? '#ef4444' : (unlimitedTraffic ? '#22c55e' : 'var(--gold)');
  const ringDeg = expired ? 360 : (unlimitedTraffic ? 360 : Math.max(0, Math.min(100, Number(numericPercent))) * 3.6);

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${remarkSafe} - Subscription</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }
    :root { --gold:#d4af37; --gold2:#f3e5ab; --bg:#07070a; --line:rgba(255,255,255,.085); --muted:#8a8a94; --success:#22c55e; --danger:#ef4444; }
    body { min-height:100vh; color:#fff; background: radial-gradient(circle at 12% 8%, rgba(212,175,55,.13), transparent 28%), radial-gradient(circle at 88% 12%, rgba(99,102,241,.13), transparent 24%), radial-gradient(circle at 50% 110%, rgba(34,197,94,.08), transparent 28%), #07070a; display:flex; align-items:center; justify-content:center; padding:22px; overflow-x:hidden; }
    body:before { content:''; position:fixed; inset:0; background-image: linear-gradient(rgba(255,255,255,.025) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.02) 1px, transparent 1px); background-size:42px 42px; mask-image:radial-gradient(circle at center, #000, transparent 75%); pointer-events:none; z-index:-2; }
    .orb { position:fixed; filter:blur(80px); opacity:.45; z-index:-1; animation:float 9s ease-in-out infinite alternate; }
    .orb.one { width:320px; height:320px; background:#d4af37; top:-120px; right:-90px; }
    .orb.two { width:260px; height:260px; background:#6366f1; bottom:-110px; left:-80px; animation-delay:-4s; }
    @keyframes float { from { transform:translate3d(0,0,0) scale(1); } to { transform:translate3d(24px,28px,0) scale(1.08); } }
    .shell { width:100%; max-width:1280px; }
    .card { position:relative; overflow:hidden; background:linear-gradient(135deg, rgba(255,255,255,.06), rgba(255,255,255,.025)); border:1px solid var(--line); border-radius:32px; padding:30px; box-shadow:0 30px 90px rgba(0,0,0,.58); backdrop-filter:blur(18px); }
    .card:after { content:''; position:absolute; width:320px; height:320px; border-radius:50%; background:radial-gradient(circle, rgba(212,175,55,.16), transparent 68%); top:-150px; right:-120px; pointer-events:none; }
    .hero { position:relative; z-index:1; display:flex; flex-direction:column; justify-content:center; align-items:center; text-align:center; gap:14px; margin-bottom:26px; }
    .brand-title { color:var(--gold); font-size:14px; font-weight:1000; letter-spacing:6px; text-transform:uppercase; margin-bottom:12px; opacity:.95; text-shadow:0 0 18px rgba(212,175,55,.22),0 0 34px rgba(212,175,55,.12); animation:brandPulse 4.2s ease-in-out infinite; }
    h1 { font-size:38px; line-height:1.1; letter-spacing:.6px; text-align:center; background:linear-gradient(90deg,#fff,var(--gold2),#fff); background-size:220% auto; -webkit-background-clip:text; -webkit-text-fill-color:transparent; animation:titleShine 4.5s ease-in-out infinite alternate; filter:drop-shadow(0 0 18px rgba(212,175,55,.10)); }@keyframes titleShine{from{background-position:0% center;filter:drop-shadow(0 0 12px rgba(212,175,55,.08))}to{background-position:100% center;filter:drop-shadow(0 0 24px rgba(212,175,55,.18))}}@keyframes brandPulse{0%,100%{opacity:.72;text-shadow:0 0 14px rgba(212,175,55,.16),0 0 26px rgba(212,175,55,.08)}50%{opacity:1;text-shadow:0 0 24px rgba(212,175,55,.42),0 0 48px rgba(212,175,55,.20)}}
    .desc { display:none; }
    .chips { display:flex; flex-wrap:nowrap; justify-content:center; max-width:100%; gap:8px; margin-top:18px; overflow-x:auto; padding-bottom:4px; scrollbar-width:none; }
    .chip { display:inline-flex; flex:0 0 auto; align-items:center; gap:7px; padding:8px 12px; border-radius:999px; background:rgba(0,0,0,.25); border:1px solid rgba(255,255,255,.08); color:#bbb; font-size:11px; font-weight:900; letter-spacing:.7px; text-transform:uppercase; white-space:nowrap; }
    .chips::-webkit-scrollbar{display:none}.chip.ok { color:#4ade80; background:rgba(34,197,94,.09); border-color:rgba(34,197,94,.26); }
    .chip.gold { color:var(--gold); background:rgba(212,175,55,.08); border-color:rgba(212,175,55,.28); }
    .status-box { min-width:160px; text-align:center; color:#aaa; font-size:12px; }
    .status-pill { display:inline-flex; align-items:center; gap:7px; padding:9px 13px; border-radius:999px; border:1px solid rgba(34,197,94,.28); background:rgba(34,197,94,.09); color:#4ade80; font-weight:900; letter-spacing:.8px; text-transform:uppercase; }
    .status-pill.expired { border-color:rgba(239,68,68,.35); background:rgba(239,68,68,.10); color:#f87171; }
    .status-pill:before { content:''; width:8px; height:8px; border-radius:50%; background:#22c55e; box-shadow:0 0 14px #22c55e; }
    .status-pill.expired:before { background:#ef4444; box-shadow:0 0 14px #ef4444; }
    .main-grid { display:grid; grid-template-columns:minmax(0,1.12fr) minmax(360px,.88fr); gap:18px; align-items:stretch; position:relative; z-index:1; }
    .panel { background:rgba(0,0,0,.24); border:1px solid rgba(255,255,255,.075); border-radius:24px; padding:20px; }
    .usage-head { display:flex; justify-content:space-between; align-items:center; gap:14px; margin-bottom:18px; }
    .ring { width:132px; height:132px; border-radius:50%; display:grid; place-items:center; background: conic-gradient(${ringColor} 0 ${ringDeg}deg, rgba(255,255,255,.09) ${ringDeg}deg 360deg); box-shadow:0 0 34px rgba(212,175,55,.10); position:relative; flex:0 0 auto; }
    .ring:before { content:''; position:absolute; inset:11px; border-radius:50%; background:#111119; border:1px solid rgba(255,255,255,.06); }
    .ring span { position:relative; z-index:1; font-size:28px; font-weight:900; color:#fff; }
    .usage-title h2 { font-size:22px; margin-bottom:6px; }
    .usage-title p { color:#888; font-size:13px; line-height:1.6; }
    .progress { height:10px; background:rgba(255,255,255,.08); border-radius:999px; overflow:hidden; margin:14px 0 18px; }
    .fill { height:100%; width:${progressWidth}%; background:linear-gradient(90deg,var(--gold),#eab308); border-radius:999px; box-shadow:0 0 18px rgba(212,175,55,.25); }
    .danger { background:linear-gradient(90deg,#ef4444,#f87171)!important; }.greenfill{background:linear-gradient(90deg,#22c55e,#86efac)!important;box-shadow:0 0 18px rgba(34,197,94,.24)!important;}
    .stat-grid { display:grid; grid-template-columns:repeat(2,1fr); gap:12px; }
    .stat { background:rgba(255,255,255,.035); border:1px solid rgba(255,255,255,.065); border-radius:18px; padding:15px; }
    .label { color:#888; font-size:10px; text-transform:uppercase; letter-spacing:1.2px; font-weight:900; }
    .value { margin-top:6px; font-size:20px; font-weight:900; color:#fff; }
    .value.gold { color:var(--gold); }
    .info { display:grid; gap:10px; margin-top:14px; }
    .row { display:flex; justify-content:space-between; gap:14px; color:#ddd; padding:10px 0; border-bottom:1px solid rgba(255,255,255,.055); }
    .row:last-child { border-bottom:0; }
    .row span:first-child { color:#888; }
    .badge { white-space:nowrap; padding:5px 12px; border-radius:999px; font-size:11px; font-weight:900; }
    .active { background:rgba(34,197,94,.13); color:#4ade80; border:1px solid rgba(34,197,94,.22); }
    .expired { background:rgba(239,68,68,.13); color:#f87171; border:1px solid rgba(239,68,68,.22); }
    .qr-tabs { display:flex; gap:8px; padding:6px; border-radius:17px; background:rgba(0,0,0,.28); border:1px solid rgba(255,255,255,.075); margin-bottom:16px; }
    .qr-tab { flex:1; border:0; border-radius:12px; padding:12px 8px; cursor:pointer; color:#aaa; background:transparent; font-weight:900; letter-spacing:.7px; transition:.22s; }
    .qr-tab.active { background:linear-gradient(135deg,var(--gold),var(--gold2)); color:#000; }
    .qr-stage { text-align:center; padding:20px; border-radius:22px; background:rgba(255,255,255,.03); border:1px solid rgba(255,255,255,.06); }
    .qr { width:224px; height:224px; background:#fff; border-radius:20px; display:inline-flex; align-items:center; justify-content:center; padding:12px; margin-bottom:14px; }
    .qr img { width:100%; height:100%; display:block; }
    .transport-info { color:#aaa; font-size:12px; line-height:1.7; margin-bottom:12px; }
    .btn { width:100%; border:0; cursor:pointer; border-radius:14px; padding:14px 16px; font-weight:900; letter-spacing:.3px; margin-top:9px; transition:.22s; }
    .btn:hover { transform:translateY(-1px); filter:brightness(1.05); }
    .btn.primary { background:linear-gradient(135deg,var(--gold),#b2891d); color:#000; box-shadow:0 12px 26px rgba(212,175,55,.16); }
    .btn.dark { background:rgba(0,0,0,.32); color:#ddd; border:1px solid rgba(255,255,255,.095); }
    .guide { color:#777; text-align:center; font-size:12px; line-height:1.7; margin-top:16px; }
    .show-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:12px 0}.show-btn{border:1px solid rgba(212,175,55,.22);background:rgba(212,175,55,.07);color:#d4af37;border-radius:12px;padding:10px;font-weight:900;cursor:pointer}.qr-full{display:none;position:fixed;inset:0;background:rgba(0,0,0,.78);backdrop-filter:blur(8px);z-index:900;align-items:center;justify-content:center;padding:20px}.qr-full-card{background:#111119;border:1px solid rgba(255,255,255,.1);border-radius:26px;padding:24px;width:min(420px,100%);text-align:center;box-shadow:0 30px 80px rgba(0,0,0,.6)}.qr-full-card .qr{width:300px;height:300px}.qr-full-card .qr img{width:276px;height:276px}.toast { position:fixed; right:20px; bottom:20px; background:#15151d; color:#fff; border:1px solid rgba(212,175,55,.35); padding:12px 16px; border-radius:14px; z-index:999; box-shadow:0 15px 35px rgba(0,0,0,.42); animation:toastIn .22s ease; }
    @keyframes toastIn { from { opacity:0; transform:translateY(10px); } to { opacity:1; transform:translateY(0); } }
    @media(max-width:850px){ body{padding:14px}.card{padding:20px;border-radius:24px}.hero{flex-direction:column}.status-box{text-align:center}.main-grid{grid-template-columns:1fr}.usage-head{flex-direction:column;text-align:center}.stat-grid{grid-template-columns:1fr}.qr{width:190px;height:190px}.qr-tabs{flex-direction:column}h1{font-size:30px}.brand-title{font-size:12px;letter-spacing:4px} }
  </style>
</head>
<body>
  <div class="orb one"></div><div class="orb two"></div>
  <main class="shell">
    <section class="card">
      <div class="hero">
        <div>
          <div class="brand-title">${PAGE_BRAND}</div>
          <h1>${remarkSafe}</h1>
          <div class="chips"><span class="chip gold">HTTP</span><span class="chip gold">WebSocket</span>${realityLink ? '<span class="chip gold">Direct</span>' : ''}<span class="chip">UDP</span><span class="chip">MUX</span></div>
        </div>
        <div class="status-box"><div id="statusPill" class="status-pill ${expired ? 'expired' : ''}">${statusText}</div></div>
      </div>
      <div class="main-grid">
        <section class="panel">
          <div class="usage-head"><div class="usage-title"><h2>Traffic Usage</h2></div><div class="ring" id="usageRing"><span id="ringValue">${percent}%</span></div></div>
          <div class="progress"><div id="trafficFill" class="fill ${isDanger ? 'danger' : (unlimitedTraffic ? 'greenfill' : '')}"></div></div>
          <div class="stat-grid">
            <div class="stat"><div class="label">Used</div><div class="value" id="usedValue">${usedFormatted}</div></div>
            <div class="stat"><div class="label">Remaining</div><div class="value gold" id="remainingValue">${remainingFormatted}</div></div>
            <div class="stat"><div class="label">Upload</div><div class="value" id="uploadValue">${uplinkFormatted}</div></div>
            <div class="stat"><div class="label">Download</div><div class="value" id="downloadValue">${downlinkFormatted}</div></div>
          </div>
          <div class="info"><div class="row"><span>Status</span><b id="statusBadge" class="badge ${expired ? 'expired' : 'active'}">${expired ? 'Expired' : 'Active'}</b></div><div class="row"><span>Protocol</span><b>HTTP + WebSocket${realityLink ? ' + Direct' : ''}</b></div><div class="row"><span>Expiration</span><b id="expiryValue">${expiryStr}</b></div><div class="row"><span>Last Seen</span><b id="lastSeenValue">${lastSeenStr}</b></div></div>
        </section>
        <section class="panel">
          <div class="qr-tabs"><button class="qr-tab active" id="tab-xhttp" onclick="setQrTab('xhttp')">HTTP</button><button class="qr-tab" id="tab-ws" onclick="setQrTab('ws')">WebSocket</button>${realityLink ? `<button class="qr-tab" id="tab-reality" onclick="setQrTab('reality')">Direct</button>` : ''}<button class="qr-tab" id="tab-sub" onclick="setQrTab('sub')">Subscription</button></div>
          <div class="qr-stage"><div class="transport-info" id="transportInfo">Transport: HTTP · Path: ${XHTTP_PATH} · UDP/MUX supported</div><button class="btn primary" id="copyActiveBtn" onclick="copyActiveConfig()">Copy HTTP Config</button><button class="btn dark" id="showQrBtn" onclick="showFullQr(ACTIVE_QR)">Show QR</button></div>
          <button class="btn primary" onclick="copyAll()">Copy All Configs</button>
          <p class="guide">Client apps receive the available configs automatically. Browser users see this page.</p>
        </section>
      </div>
    </section>
  </main><div class="qr-full" id="qrFull" onclick="hideFullQr(event)"><div class="qr-full-card"><h2 id="qrFullTitle" style="margin-bottom:16px;color:#d4af37">QR Code</h2><div class="qr"><img id="qrFullImg" alt="Full QR"></div><button class="btn primary" onclick="downloadQr()">Download QR</button><button class="btn dark" onclick="document.getElementById('qrFull').style.display='none'">Close</button></div></div>
  <script>var WS_PATH=${JSON.stringify(WS_PATH)};var XHTTP_PATH=${JSON.stringify(XHTTP_PATH)};var WS_LINK=${wsLinkJSON};var XHTTP_LINK=${xhttpLinkJSON};var REALITY_LINK=${realityLinkJSON};var ALL_LINKS=${allLinksJSON};var SUB_URL=${subUrlJSON};var QR_BASE='${qrBase}';var ACTIVE_QR='xhttp';function copyText(t){navigator.clipboard.writeText(t).then(function(){showToast('Copied')}).catch(function(){prompt('Copy:',t)})}function showToast(t){var e=document.createElement('div');e.className='toast';e.textContent=t;document.body.appendChild(e);setTimeout(function(){e.remove()},2200)}function activePayload(){return ACTIVE_QR==='xhttp'?XHTTP_LINK:(ACTIVE_QR==='ws'?WS_LINK:(ACTIVE_QR==='reality'?REALITY_LINK:SUB_URL))}function copyActiveConfig(){copyText(activePayload())}function copyAll(){copyText(ALL_LINKS)}function setQrTab(t){ACTIVE_QR=t;['xhttp','ws','sub'].concat(REALITY_LINK?['reality']:[]).forEach(function(x){document.getElementById('tab-'+x).classList.toggle('active',x===t)});var label=t==='xhttp'?'HTTP Config':(t==='ws'?'WebSocket Config':(t==='reality'?'Direct Config':'Subscription URL'));document.getElementById('copyActiveBtn').textContent='Copy '+label;document.getElementById('transportInfo').textContent=t==='xhttp'?'Transport: HTTP · Path: ${XHTTP_PATH} · UDP/MUX supported':(t==='ws'?'Transport: WebSocket · Path: ${WS_PATH} · UDP/MUX supported':(t==='reality'?'Transport: Direct TCP · no flow':'Smart subscription URL · Includes available transports'))}function showFullQr(t){setQrTab(t);document.getElementById('qrFullTitle').textContent=(t==='xhttp'?'HTTP':(t==='ws'?'WebSocket':(t==='reality'?'Direct':'Subscription'))) + ' QR';document.getElementById('qrFullImg').src=QR_BASE+'/'+t+'?ts='+Date.now();document.getElementById('qrFull').style.display='flex'}function hideFullQr(e){if(e.target.id==='qrFull')e.currentTarget.style.display='none'}function downloadQr(){var src=(document.getElementById('qrFull').style.display==='flex'?document.getElementById('qrFullImg').src:(QR_BASE+'/'+ACTIVE_QR));var c=document.createElement('canvas');c.width=900;c.height=900;var x=c.getContext('2d');x.fillStyle='#fff';x.fillRect(0,0,c.width,c.height);var i=new Image();i.onload=function(){x.drawImage(i,40,40,820,820);var a=document.createElement('a');a.href=c.toDataURL('image/jpeg',0.92);a.download='qr-'+ACTIVE_QR+'.jpg';a.click()};i.src=src}function applySubSnapshot(d){if(!d)return;document.getElementById('usedValue').textContent=d.used_formatted;document.getElementById('remainingValue').textContent=d.remaining_formatted;document.getElementById('uploadValue').textContent=d.uplink_formatted;document.getElementById('downloadValue').textContent=d.downlink_formatted;document.getElementById('ringValue').textContent=d.percent_label||((d.percent||0)+'%');var deg=d.unlimited&&!d.is_danger?360:(Number(d.percent)||0)*3.6;if(d.is_danger)deg=360;var color=d.is_danger?'#ef4444':(d.unlimited?'#22c55e':'var(--gold)');document.getElementById('usageRing').style.background='conic-gradient('+color+' 0 '+deg+'deg, rgba(255,255,255,.09) '+deg+'deg 360deg)';var f=document.getElementById('trafficFill');f.style.width=d.progress_width+'%';f.className='fill '+(d.is_danger?'danger':(d.unlimited?'greenfill':''));var b=document.getElementById('statusBadge');b.textContent=d.status;b.className='badge '+d.status_class;var p=document.getElementById('statusPill');p.textContent=d.status;p.className='status-pill '+(d.status==='ACTIVE'?'':'expired');document.getElementById('expiryValue').textContent=d.expiry;document.getElementById('lastSeenValue').textContent=d.last_seen}try{var es=new EventSource(location.pathname.replace(/\\/$/,'')+'/events');es.addEventListener('snapshot',function(e){applySubSnapshot(JSON.parse(e.data))});es.addEventListener('deleted',function(){document.body.innerHTML='<div style="color:white;text-align:center;padding:40px">Subscription deleted</div>'})}catch(e){}</script></body></html>`);
});

const STATIC_HTML_OPTIONS = { etag: false, lastModified: false };
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html'), STATIC_HTML_OPTIONS));
app.get('/panel', (req, res) => {
  if (!activeSessions.has(req.cookies.admin_session)) return res.redirect('/login');
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'), STATIC_HTML_OPTIONS);
});
// Deplexo's startup probe requests `/`. Serve the login page with HTTP 200
// instead of a redirect so any health-check implementation accepts it.
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html'), STATIC_HTML_OPTIONS));

// Minimal, non-identifying 404s instead of Express' default HTML error page.
app.use((req, res) => {
  res.status(404).type('text/plain').send('Not Found');
});

// Errors (bad JSON, oversized bodies, unexpected failures) must not leak a
// framework HTML error page or stack trace to remote scanners.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = Number(err && (err.status || err.statusCode)) || 500;
  const code = status >= 400 && status <= 599 ? status : 500;
  if (code >= 500) logTransportError('[HTTP] Request failed:', err);
  res.status(code).set('cache-control', 'no-store').json({ error: code === 413 ? 'Payload too large' : (code < 500 ? 'Bad request' : 'Internal error') });
});

const server = http.createServer(app);
// Keep-alive and header timeouts were left at Node's short defaults, which is a
// server fingerprint and can drop tunnels behind slow links. Align them with
// common reverse-proxy defaults while staying configurable.
const HTTP_KEEPALIVE_TIMEOUT_MS = envNumber('HTTP_KEEPALIVE_TIMEOUT_MS', 65000, 1000, 600000);
const HTTP_HEADERS_TIMEOUT_MS = envNumber('HTTP_HEADERS_TIMEOUT_MS', 66000, 1000, 600000);
server.keepAliveTimeout = HTTP_KEEPALIVE_TIMEOUT_MS;
server.headersTimeout = Math.max(HTTP_HEADERS_TIMEOUT_MS, HTTP_KEEPALIVE_TIMEOUT_MS + 1000);
server.requestTimeout = 0;

// Fail loudly and immediately if the port cannot be opened. Without this
// handler the global uncaughtException listener only logs the error, the
// process stays alive with NO listening socket, and platforms such as
// Abasthan wait ~120s before reporting `no_live_port`.
server.on('error', (err) => {
  log('[FATAL] HTTP server cannot listen on 0.0.0.0:' + String(PORT) + ':',
    err && err.stack ? err.stack : String(err));
  process.exit(1);
});

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_WS_PAYLOAD });
let pendingWsUpgrades = 0;

function rejectWsUpgrade(socket) {
  memoryGuard.recordAdmissionRejection();
  socket.once('error', () => {});
  socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 1\r\nContent-Length: 0\r\n\r\n');
}

function admitWsUpgrade(req, socket, head) {
  const upgrade = (wasPaused) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
      if (wasPaused && !socket.destroyed) socket.resume();
    });
  };
  if (memoryGuard.admit(ADMISSION_RESERVE_BYTES, false)) return upgrade(false);
  // A brief burst need not look like a disconnect: hold a small, bounded number
  // of handshakes while the previous burst settles, then try again. When the
  // service remains full, return 503 instead of killing existing connections.
  if (!ADMISSION_WAIT_MS || pendingWsUpgrades >= MAX_PENDING_ADMISSIONS) return rejectWsUpgrade(socket);
  pendingWsUpgrades += 1;
  socket.pause();
  const deadline = Date.now() + ADMISSION_WAIT_MS;
  let timer;
  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    socket.removeListener('close', onClose);
    socket.removeListener('error', onError);
    pendingWsUpgrades -= 1;
  };
  const onClose = () => cleanup();
  const onError = () => { cleanup(); socket.destroy(); };
  socket.once('close', onClose);
  socket.once('error', onError);
  const retry = () => {
    if (done || socket.destroyed) return cleanup();
    if (memoryGuard.admit(ADMISSION_RESERVE_BYTES, false)) {
      cleanup();
      return upgrade(true);
    }
    if (Date.now() >= deadline) {
      cleanup();
      return rejectWsUpgrade(socket);
    }
    timer = setTimeout(retry, 100);
  };
  timer = setTimeout(retry, 100);
}

server.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url || '/', 'http://127.0.0.1'); } catch (_) { socket.destroy(); return; }
  const isWsPath = url.pathname === WS_PATH || url.pathname.startsWith(`${WS_PATH}/t/`);
  if (!isWsPath) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  admitWsUpgrade(req, socket, head);
});

wss.on('connection', (ws, req) => {
  transportCounters.websocket.opened += 1;
  ws.binaryType = 'nodebuffer';
  // Kernel keepalive can detect a dead peer without WebSocket protocol pings or
  // artificially marking dashboard traffic as active.
  try { req.socket.setKeepAlive(true, 30000); req.socket.setNoDelay(true); } catch (_) {}
  ws.isAlive = true;
  ws._session = null;

  let remote = null;
  let udpSocket = null;
  let user = null;
  let unregisterConnection = null;
  let established = false;
  let closed = false;
  let firstPacketHandled = false;
  let firstPacketBuffer = Buffer.alloc(0);
  let responseHeaderSent = false;
  let udpMode = false;
  let muxMode = false;
  let muxHandler = null;
  let udpTargetHost = '';
  let udpTargetPort = 0;
  let udpIdleTimer = null;
  const udpState = { buffer: Buffer.alloc(0) };
  const pendingClientChunks = [];
  let remoteWriteBlocked = false;
  let clientInputPaused = false;
  let wsAlive = true;
  let lastPongAt = Date.now();
  let lastPingAt = 0;
  let wsDashboardMarkedOffline = false;
  let boosterProfile = BOOSTER_PROFILE_BALANCED;

  // Bounded downlink queue + adaptive backpressure. All WS writes go through
  // pumpDownlink(), so a slow client can no longer make ws.bufferedAmount grow
  // into the OOM killer (and no connection is closed to shed load).
  const downlinkQueue = [];
  let downlinkQueueBytes = 0;
  let downlinkRetryTimer = null;
  let remotePausedByPressure = false;
  let hardPaceBytes = 0;
  let hardPauseUntil = 0;
  const unregisterPressure = memoryGuard.register(() => pumpDownlink());

  let wsPingTimer = null;
  function markWsDashboardOffline() {
    if (wsDashboardMarkedOffline || !user || !unregisterConnection?.clientKey) return;
    wsDashboardMarkedOffline = true;
    unregisterConnection?.markWsDashboardOffline?.();
    debugActive('ws-dashboard-offline', { userId: user.id, endpointKey: unregisterConnection.clientKey, silentFor: Date.now() - lastPongAt });
    if (!hasConnectedEndpointExcept(user.id, unregisterConnection.clientKey, unregisterConnection.id)) {
      scheduleActiveClientOffline(user.id, unregisterConnection.clientKey, 1, true);
    }
  }

  function scheduleWsPing() {
    // Authoritative WS heartbeat is global (wss.clients loop). Keeping this no-op
    // avoids per-connection timer races and zombie sockets that kept dashboard online.
  }
  scheduleWsPing();

  let idleTimer = setTimeout(handleIdleTimeout, boosterProfile.idleTimeoutMs || IDLE_TIMEOUT_MS);
  let connectTimer = setTimeout(() => closeAll(1013, 'connect timeout'), boosterProfile.connectTimeoutMs || CONNECT_TIMEOUT_MS);

  function handleIdleTimeout() {
    // A healthy established tunnel can be silent for minutes or hours. Do not
    // evict it based on silence; TCP keepalive and close/error events handle
    // dead peers. UDP retains its separate bounded idle timeout.
    if (!closed && ((established && ws.readyState === ws.OPEN && !req.socket.destroyed) ||
        clientInputPaused || remotePausedByPressure)) {
      unregisterConnection?.touchLiveness?.();
      idleTimer = setTimeout(handleIdleTimeout, boosterProfile.idleTimeoutMs || IDLE_TIMEOUT_MS);
      return;
    }
    closeAll(1000, 'idle timeout');
  }

  function resetIdleTimer() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(handleIdleTimeout, boosterProfile.idleTimeoutMs || IDLE_TIMEOUT_MS);
  }

  function resetConnectTimer() {
    clearTimeout(connectTimer);
    connectTimer = setTimeout(() => closeAll(1013, 'connect timeout'), boosterProfile.connectTimeoutMs || CONNECT_TIMEOUT_MS);
  }

  function refreshIdleTimer() {
    unregisterConnection?.touch?.();
    if (idleTimer.refresh) idleTimer.refresh();
    else resetIdleTimer();
  }

  function closeAll(code = 1000, reason = '') {
    if (closed) return;
    debugActive('ws-closeAll', { code, reason, endpointKey: unregisterConnection?.clientKey || '', userId: user?.id || '' });
    closed = true;
    countTransportClose('websocket', reason);
    if (user && unregisterConnection?.clientKey && !hasConnectedEndpointExcept(user.id, unregisterConnection.clientKey, unregisterConnection.id)) {
      scheduleActiveClientOffline(user.id, unregisterConnection.clientKey, 1, true);
    }
    clearTimeout(idleTimer);
    clearTimeout(connectTimer);
    clearTimeout(wsPingTimer);
    clearTimeout(udpIdleTimer);
    clearTimeout(downlinkRetryTimer);
    unregisterPressure();
    if (unregisterConnection) unregisterConnection();
    downlinkQueue.length = 0;
    downlinkQueueBytes = 0;
    pendingClientChunks.length = 0;
    destroySocket(remote);
    closeUdpSocket(udpSocket);
    muxHandler?.close();
    safeCloseWebSocket(ws, code, reason);
  }

  function wsPressureLimit() {
    const base = boosterProfile.wsBackpressureLimit || WS_BACKPRESSURE_LIMIT;
    return memoryGuard.limitFor(Math.min(base, LOW_MEMORY_MODE ? LOW_WS_LIMIT : base), 32 * 1024);
  }

  function wsPressureResume() {
    const profileResume = boosterProfile.wsBackpressureResume || WS_BACKPRESSURE_RESUME;
    return Math.max(16 * 1024, Math.min(Math.floor(wsPressureLimit() / 2), Math.floor(profileResume * memoryGuard.scale())));
  }

  function setRemotePaused(paused) {
    if (paused === remotePausedByPressure) return;
    remotePausedByPressure = paused;
    if (remote && !remote.destroyed) {
      try { if (paused) remote.pause(); else remote.resume(); } catch (_) {}
    }
    if (muxHandler && typeof muxHandler.setPaused === 'function') muxHandler.setPaused(paused);
  }

  function scheduleDownlinkRetry() {
    const paceRemaining = Math.max(0, hardPauseUntil - Date.now());
    if (closed || downlinkRetryTimer || (!downlinkQueue.length && !paceRemaining)) return;
    downlinkRetryTimer = setTimeout(() => {
      downlinkRetryTimer = null;
      pumpDownlink();
    }, paceRemaining ? Math.min(100, paceRemaining) : 100);
  }

  function writeWsChunk(item) {
    ws.send(item.chunk, { binary: true }, (err) => {
      if (err) {
        logTransportError('[WS] Send failed:', err);
        closeAll(1011, 'websocket send failed');
        return;
      }
      if (item.accountDownlink && user) {
        const bytes = Number(item.bytes || item.chunk.length || 0);
        if (bytes > 0) {
          updateTraffic(user, bytes, 'downlink', () => unregisterConnection?.touchData?.());
        }
      }
      pumpDownlink();
    });
  }

  // The only place that writes to the WebSocket. Bounded queue + upstream
  // pause means RAM stops growing; resume happens as soon as the client drains
  // or the memory guard recovers, so the connection is never dropped.
  function pumpDownlink() {
    if (closed || ws.readyState !== ws.OPEN) return;
    const limit = wsPressureLimit();
    const resumeAt = wsPressureResume();
    while (downlinkQueue.length) {
      const item = downlinkQueue[0];
      const allowance = Math.max(limit, item.chunk.length);
      if (ws.bufferedAmount + item.chunk.length > allowance) break;
      downlinkQueue.shift();
      downlinkQueueBytes -= item.chunk.length;
      writeWsChunk(item);
    }
    if (!memoryGuard.isHard()) { hardPaceBytes = 0; hardPauseUntil = 0; }
    const pacing = hardPauseUntil > Date.now();
    const pauseThreshold = memoryGuard.isHard() ? 0 : resumeAt;
    const mustPause = pacing || downlinkQueue.length > 0 || ws.bufferedAmount > pauseThreshold;
    if (mustPause) {
      setRemotePaused(true);
      refreshIdleTimer();
      scheduleDownlinkRetry();
    } else {
      setRemotePaused(false);
    }
  }

  function sendToWs(chunk, meta = {}) {
    if (closed || ws.readyState !== ws.OPEN) return false;
    // UDP datagrams may be discarded under real pressure; TCP bytes may not.
    if (meta.udp && (downlinkQueue.length > 0 || ws.bufferedAmount >= wsPressureLimit())) {
      udpDrops.downlink_pressure += 1;
      return false;
    }
    if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
    if (LOW_MEMORY_MODE && memoryGuard.isHard() && !meta.udp) {
      hardPaceBytes += chunk.length;
      if (hardPaceBytes >= HARD_PACE_BYTES) {
        hardPaceBytes = 0;
        hardPauseUntil = Date.now() + HARD_PACE_MS;
      }
    }
    downlinkQueue.push({
      chunk,
      accountDownlink: Boolean(meta.accountDownlink),
      bytes: Number(meta.bytes || chunk.length || 0)
    });
    downlinkQueueBytes += chunk.length;
    pumpDownlink();
    return true;
  }

  function sendVlessResponseHeader(version) {
    if (responseHeaderSent) return;
    responseHeaderSent = true;
    sendToWs(Buffer.from([version, 0x00]));
  }

  function pauseClientInput() {
    if (clientInputPaused || closed) return;
    clientInputPaused = true;
    // Stop reading WS messages while the destination cannot keep up. Merely
    // checking socket.write(false) without pausing leaves an unbounded queue.
    ws.pause();
  }

  function resumeClientInput() {
    if (!clientInputPaused || closed) return;
    clientInputPaused = false;
    ws.resume();
  }

  function flushPendingClientChunks() {
    if (!remote || remote.destroyed || !established) return;
    while (!remoteWriteBlocked && pendingClientChunks.length) {
      const chunk = pendingClientChunks.shift();
      updateTraffic(user, chunk.length, 'uplink', () => unregisterConnection?.touchData?.());
      if (!remote.write(chunk)) remoteWriteBlocked = true;
    }
    if (remoteWriteBlocked || pendingClientChunks.length) pauseClientInput();
    else resumeClientInput();
  }

  function sendUdpPacket(packet) {
    if (closed || !udpSocket || !udpTargetHost || !udpTargetPort) return;
    if (udpIdleTimer && udpIdleTimer.refresh) udpIdleTimer.refresh();
    updateTraffic(user, packet.length, 'uplink', () => unregisterConnection?.touchData?.());
    udpSocket.send(packet).catch((err) => {
      if (closed) return;
      logTransportError('[UDP] Send/resolve failed:', err);
      markBoosterConnectFailure(udpTargetHost, udpTargetPort, err?.udpAddress || '', err);
      closeAll(1011, 'udp send or resolve failed');
    });
  }

  function handleClientData(data) {
    refreshIdleTimer();
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);

    if (!firstPacketHandled) {
      const initial = firstPacketBuffer.length ? Buffer.concat([firstPacketBuffer, chunk]) : chunk;
      let request;
      try {
        request = parseVlessRequest(initial, { allowUdp: true, allowMux: true });
      } catch (err) {
        if (err.code === 'REQUEST_INCOMPLETE' && initial.length < MAX_VLESS_HEADER_BYTES) {
          firstPacketBuffer = Buffer.from(initial);
          return;
        }
        logTransportError('[NET] Bad request:', err);
        closeAll(1008, 'bad client request');
        return;
      }
      firstPacketHandled = true;
      firstPacketBuffer = Buffer.alloc(0);

      user = request.user;
      boosterProfile = chooseBoosterProfile(request, 'ws');
      resetIdleTimer();
      resetConnectTimer();
      scheduleWsPing();
      const clientIp = getClientIp(req);
      const deviceMeta = getConnectionDeviceMeta(req, clientIp, 'ws', request);
      const candidate = findBestDeviceCandidate(user.id, deviceMeta);
      const clientKey = deviceMeta.endpointKey || candidate?.device?.id || '';
      if (!canAcceptUserSession(user, clientKey)) {
        logSensitive('[LIMIT] Client limit exceeded:', `${user.remark} ip=${clientIp}`);
        closeAll(1008, 'client limit exceeded');
        return;
      }
      unregisterConnection = registerConnection(user.id, (reason) => closeAll(1000, reason), {
        ip: clientIp, clientKey, kind: 'ws', deviceMeta,
        isOpen: () => !closed && ws.readyState === ws.OPEN && !req.socket.destroyed
      });
      ws._session = { userId: user.id, clientKey: unregisterConnection.clientKey || clientKey, connectionId: unregisterConnection.id, closeAll, createdAt: Date.now(), lastPongAt: Date.now(), missedPongs: 0, dashboardOffline: false };
      if (LOG_SENSITIVE_DETAILS) log('[NET] Connect:', `${user.remark} -> ${request.host}:${request.port} ${describeBoosterProfile(boosterProfile)} device=${unregisterConnection.clientKey || clientKey}`);

      if (request.command === 0x03) {
        muxMode = true;
        clearTimeout(connectTimer);
        established = true;
        sendVlessResponseHeader(request.version);
        muxHandler = new MuxHandler({
          user,
          label: 'WS MUX',
          profile: boosterProfile,
          touch: () => {
            // MUX downlink traffic also keeps the outer WebSocket alive, even
            // when the client has not sent an uplink frame recently.
            refreshIdleTimer();
            unregisterConnection?.touchData?.();
          },
          send: (chunk, meta) => sendToWs(chunk, meta),
          close: (reason) => closeAll(1000, reason || 'mux closed'),
          onInputPause: pauseClientInput,
          onInputResume: resumeClientInput
        });
        if (remotePausedByPressure) muxHandler.setPaused(true);
        try {
          if (request.payload.length) muxHandler.feed(request.payload);
          while (pendingClientChunks.length) muxHandler.feed(pendingClientChunks.shift());
        } catch (err) {
          logTransportError('[MUX] Bad frame:', err);
          closeAll(1008, 'bad mux frame');
        }
        return;
      }

      if (request.command === 0x02) {
        udpMode = true;
        clearTimeout(connectTimer);
        established = true;
        sendVlessResponseHeader(request.version);

        udpTargetHost = request.host;
        udpTargetPort = request.port;
        udpSocket = createBoostedUdpTransport(request.host, request.port, boosterProfile, {
          onMessage: (msg) => {
            refreshIdleTimer();
            if (udpIdleTimer?.refresh) udpIdleTimer.refresh();
            try {
              sendToWs(encodeUdpPacket(msg), { udp: true, accountDownlink: true, bytes: msg.length });
            } catch (err) {
              logTransportError('[UDP] Encode failed:', err);
              closeAll(1011, 'udp encode failed');
            }
          },
          onError: (err) => {
            logTransportError('[UDP] Error:', err);
            closeAll(1011, 'udp error');
          },
          onClose: () => closeAll(1000, 'udp closed')
        });

        udpIdleTimer = setTimeout(() => closeAll(1000, 'udp idle timeout'), boosterProfile.udpIdleTimeoutMs || UDP_IDLE_TIMEOUT_MS);

        try {
          drainUdpPackets(udpState, request.payload, sendUdpPacket);
          while (pendingClientChunks.length) drainUdpPackets(udpState, pendingClientChunks.shift(), sendUdpPacket);
        } catch (err) {
          logTransportError('[UDP] Bad packet:', err);
          closeAll(1008, 'bad udp packet');
        }
        return;
      }

      // Hold subsequent WS messages until the target connects, instead of
      // accumulating an unlimited pendingClientChunks array during DNS/connect.
      pauseClientInput();
      remote = createBoostedTcpConnection(request.host, request.port, boosterProfile);
      remote.setNoDelay(true);
      remote.setKeepAlive(true, 30000);
      remote.setTimeout(boosterProfile.idleTimeoutMs || IDLE_TIMEOUT_MS);

      remote.once('connect', () => {
        if (closed) return;
        clearTimeout(connectTimer);
        remote.setTimeout(0);
        established = true;
        sendVlessResponseHeader(request.version);
        if (request.payload.length) {
          updateTraffic(user, request.payload.length, 'uplink', () => unregisterConnection?.touchData?.());
          if (!remote.write(request.payload)) remoteWriteBlocked = true;
        }
        flushPendingClientChunks();
      });

      remote.once('error', (err) => {
        logTransportError('[Remote] Error:', err, `${request.host}:${request.port} ${err && err.message ? err.message : ''}`);
        closeAll(1011, 'remote error');
      });

      remote.on('data', (remoteChunk) => {
        refreshIdleTimer();
        sendToWs(remoteChunk, { accountDownlink: true, bytes: remoteChunk.length });
      });

      remote.on('drain', () => {
        remoteWriteBlocked = false;
        flushPendingClientChunks();
      });

      remote.on('timeout', () => {
        // While throttled the socket is deliberately quiet. Keep it open.
        if (!closed && (remotePausedByPressure || clientInputPaused || downlinkQueue.length > 0 || ws.bufferedAmount > 0)) {
          refreshIdleTimer();
          return;
        }
        closeAll(1000, 'remote timeout');
      });
      remote.on('close', () => closeAll(1000, 'remote closed'));
      if (remotePausedByPressure) {
        try { remote.pause(); } catch (_) {}
      }
      return;
    }

    if (muxMode) {
      try {
        muxHandler?.feed(chunk);
      } catch (err) {
        logTransportError('[MUX] Bad frame:', err);
        closeAll(1008, 'bad mux frame');
      }
      return;
    }

    if (udpMode) {
      try {
        drainUdpPackets(udpState, chunk, sendUdpPacket);
      } catch (err) {
        logTransportError('[UDP] Bad packet:', err);
        closeAll(1008, 'bad udp packet');
      }
      return;
    }

    if (!remote || remote.destroyed) {
      closeAll(1011, 'remote not available');
      return;
    }

    if (!established || remoteWriteBlocked || pendingClientChunks.length) {
      pendingClientChunks.push(chunk);
      pauseClientInput();
      return;
    }

    updateTraffic(user, chunk.length, 'uplink', () => unregisterConnection?.touchData?.());
    if (!remote.write(chunk)) {
      remoteWriteBlocked = true;
      pauseClientInput();
    }
  }

  ws.on('pong', () => {
    // WebSocket keepalive is intentionally disabled. Pong frames are ignored for
    // dashboard/activity accounting; only real client data/traffic keeps a client online.
  });

  ws.on('message', (data, isBinary) => {
    if (!isBinary && typeof data === 'string') {
      closeAll(1003, 'binary frames required');
      return;
    }
    handleClientData(data);
  });
  ws.on('close', () => closeAll(1000, 'websocket closed'));
  ws.on('error', (err) => {
    logTransportError('[WS] Error:', err);
    closeAll(1011, 'websocket error');
  });
  try {
    req.socket.on('close', () => closeAll(1000, 'underlying socket closed'));
    req.socket.on('end', () => closeAll(1000, 'underlying socket ended'));
    req.socket.on('error', () => closeAll(1011, 'underlying socket error'));
  } catch (_) {}

  const earlyData = decodeEarlyDataFromProtocolHeader(req.headers['sec-websocket-protocol']);
  if (earlyData) {
    if (LOG_SENSITIVE_DETAILS) log('[WS] Early data:', `${earlyData.length} bytes`);
    // Early data precedes every WebSocket message, including messages already
    // buffered by the upgrade. Process it before returning to the event loop.
    handleClientData(earlyData);
  }
});

// WebSocket protocol keepalive disabled by request. We don't send server pings and
// don't use pong frames as activity. Offline state is driven by actual traffic and
// close/error events only.
const wsHeartbeatInterval = null;

wss.on('close', () => { if (wsHeartbeatInterval) clearInterval(wsHeartbeatInterval); });

setInterval(() => {
  for (const userId of Array.from(activeConnections.keys())) {
    // The same transport-aware check is used by admission and dashboard paths;
    // silence alone is not proof that a tunnel has disconnected.
    pruneStaleConnections(userId, ACTIVE_CONNECTION_STALE_MS);
    trimXhttpCohortConnections(userId);
    pruneClientSlots(userId);
  }
  for (const userId of Array.from(activeDevices.keys())) pruneClientSlots(userId);
  for (const userId of Array.from(activeClientActivity.keys())) pruneActiveClientActivity(userId);
}, CONNECTION_CLEANUP_INTERVAL_MS);

setInterval(() => {
  flushTrafficBuffers();
}, 1000);

setInterval(() => {
  sampleCpuUsage();
}, 1000);

setInterval(() => {
  if (adminEventClients.size || subEventClients.size) broadcastRealtimeNow();
}, 2000);

setInterval(() => {
  trafficHistory.push({ ts: Date.now(), bytes: trafficCurrentMinuteBytes });
  trafficCurrentMinuteBytes = 0;
  if (trafficHistory.length > 59) trafficHistory = trafficHistory.slice(-59);
  scheduleRealtimeBroadcast();
}, 60 * 1000);

setInterval(() => {
  for (const user of DB.users) {
    if (user.is_active === 1 && isUserExpired(user)) {
      user.is_active = 0;
      closeUserConnections(user.id, 'expired');
      scheduleRealtimeBroadcast();
      scheduleSaveDB(false);
      logSensitive('[User] Expired:', user.remark);
    }
  }
}, 30000);

setInterval(() => {
  if (!keepaliveEnabled) return;
  let controller;
  try {
    const url = KEEPALIVE_URL ? `${KEEPALIVE_URL.replace(/\/+$/, '')}/health` : selfPingHealthUrl;
    if (!url) {
      if (keepalivePingCount === 0) {
        log('[KEEPALIVE] Waiting for URL' + (KEEPALIVE_AUTO_DETECT ? ' (set KEEPALIVE_URL or send a request)' : ' (set KEEPALIVE_URL)'));
      }
      return;
    }

    if (lastSelfPingUrlLog !== url) {
      lastSelfPingUrlLog = url;
      logSensitive('[KEEPALIVE] Self-ping target:', url);
    }

    const pingNumber = ++keepalivePingCount;
    const startedAt = Date.now();
    controller = new AbortController();
    keepaliveRequests.add(controller);

    fetch(url, {
      method: 'GET',
      cache: 'no-store',
      headers: { 'user-agent': KEEPALIVE_USER_AGENT },
      signal: controller.signal
    }).then((res) => {
      // Do not retain an untrusted or unexpectedly large response body.
      try { res.body?.cancel().catch(() => {}); } catch (_) {}
      if (controller.signal.aborted) return;
      if (!res.ok) {
        keepaliveLastError = `HTTP ${res.status}`;
        log('[KEEPALIVE] Self-ping failed:', keepaliveLastError);
        return;
      }
      keepaliveLastSuccessAt = Date.now();
      keepaliveLastError = '';
      if (pingNumber <= 3 || pingNumber % 15 === 0) {
        log('[KEEPALIVE] Ping OK:', `${res.status} ${Math.round(Date.now() - startedAt)}ms (ping #${pingNumber})`);
      }
    }).catch((err) => {
      // A deliberate pause is not a network failure.
      if (controller.signal.aborted) return;
      keepaliveLastError = err && err.message ? err.message : 'unknown';
      logTransportError('[KEEPALIVE] Self-ping failed:', err);
    }).finally(() => keepaliveRequests.delete(controller));
  } catch (err) {
    if (controller) keepaliveRequests.delete(controller);
    logTransportError('[KEEPALIVE] Self-ping failed:', err);
  }
}, KEEPALIVE_INTERVAL_MS);

// Deplexo stops the previous container before starting its replacement, so a
// SIGTERM must flush state and release sockets quickly instead of exiting while
// requests are still in flight.
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  memoryGuard.stop();
  realityBridge.stop();
  for (const controller of keepaliveRequests) controller.abort();
  log('[INFO] Received', signal, '- draining connections');

  try { flushTrafficBuffers(); saveDBNow(); }
  catch (err) { log('[DB] Final save failed:', err && err.message ? err.message : String(err)); }

  try { server.close(); } catch (_) {}
  try { wss.close(); } catch (_) {}
  try { for (const ws of Array.from(wss.clients)) ws.terminate(); } catch (_) {}
  try { for (const res of Array.from(adminEventClients)) res.end(); } catch (_) {}
  try {
    for (const clients of Array.from(subEventClients.values())) {
      for (const res of Array.from(clients)) res.end();
    }
  } catch (_) {}
  try {
    for (const conns of Array.from(activeConnections.values())) {
      for (const conn of Array.from(conns.values())) {
        try { if (typeof conn.closeFn === 'function') conn.closeFn(); } catch (_) {}
      }
    }
  } catch (_) {}

  setTimeout(() => {
    try { server.closeAllConnections(); } catch (_) {}
  }, 750).unref();
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => log('[ERROR] Uncaught:', err && err.stack ? err.stack : String(err)));
process.on('unhandledRejection', (err) => log('[ERROR] Unhandled:', err && err.stack ? err.stack : String(err)));

loadDB();
memoryGuard.start();
server.listen(PORT, '0.0.0.0', () => {
  // Abasthan injects PORT; Deplexo injects it from `run.port`; local dev uses
  // the 3000 fallback. Printing it makes the port scan result unambiguous.
  log('[INFO] Boot: node ' + process.version +
      ' | PORT env = ' + (process.env.PORT || '(unset)') +
      ' | resolved = ' + String(PORT) + ' | host = 0.0.0.0');
  log('[INFO] Service listening on 0.0.0.0:' + String(PORT));
  if (LOG_SENSITIVE_DETAILS) {
    log('[INFO] Paths:', WS_PATH, XHTTP_PATH);
  }
  if (realityBridge.requested) void realityBridge.start();
  log('[INFO] Storage:', storageMode(DB_PATH), '-', DB_PATH);
  if (EFFECTIVE_MEMORY_LIMIT_MB) log('[INFO] Effective memory limit (MB):', String(EFFECTIVE_MEMORY_LIMIT_MB));
  log('[INFO] Memory guard:', JSON.stringify(memoryGuard.stats()));
  if (LOW_MEMORY_MODE) log('[INFO] Low-memory mode: lower per-connection buffers enabled');
  if (memoryGuard.usageSource === 'rss' && EFFECTIVE_MEMORY_LIMIT_MB > 0) {
    log('[WARN] cgroup usage unavailable; RSS excludes other processes and kernel memory');
  }
  // Keep-alive startup info
  if (!keepaliveEnabled) {
    log('[KEEPALIVE] Disabled via KEEPALIVE_ENABLED=0');
  } else if (KEEPALIVE_URL) {
    logSensitive('[KEEPALIVE] Explicit URL from env:', KEEPALIVE_URL);
    selfPingHealthUrl = `${KEEPALIVE_URL.replace(/\/+$/, '')}/health`;
  } else if (KEEPALIVE_AUTO_DETECT) {
    log('[KEEPALIVE] No KEEPALIVE_URL set; URL will auto-detect from requests');
  } else {
    log('[KEEPALIVE] Auto-detection disabled; set KEEPALIVE_URL for self-pings');
  }
});
