# Service Runtime

A self-hosted service console with a realtime traffic dashboard, client
management, usage limits, QR/link sharing and optional encrypted storage.

## Features

- **Realtime dashboard** — live traffic, per-client usage, online status and
  event log over Server-Sent Events.
- **Client management** — create, edit, disable and delete clients; per-client
  quotas, expiry and remarks.
- **Sharing** — QR codes and copyable links per client, plus a public
  subscription page (neutral branding via `PANEL_BRAND`).
- **Transports** — WebSocket and HTTP-based streams with optional UDP/MUX
  multiplexing; an optional direct TCP channel can be enabled for advanced
  setups (see `.env.example`).
- **Low-memory friendly** — memory guard, buffer caps and buffered-mode
  defaults that fit 128 MiB plans.
- **Backups** — export/import the client list as JSON from the dashboard.

## Quick start

```bash
npm ci
npm start          # or: npm run dev
```

The panel listens on `PORT` (default `3000`). Sign in at `/login` with the
seeded credentials (`admin` / `admin`) and change the password immediately
from the dashboard.

## Configuration

Copy `.env.example` and set the variables you need. Highlights:

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP listen port (default `3000`) |
| `DB_PATH` | Database file location (default `db.json`) |
| `DB_ENCRYPTION_KEY` | Encrypt the database at rest (AES-256-GCM) |
| `WS_PATH` / `XHTTP_PATH` | Transport endpoint paths |
| `PANEL_BRAND` | Neutral label on the subscription page |
| `KEEPALIVE_ENABLED` | Optional periodic self-ping |
| `MEMORY_LIMIT_MB` | Low-memory tuning for small plans |

Passwords are hashed with **scrypt** (random salt, timing-safe verification);
legacy SHA-256 hashes are upgraded automatically on the next successful login.
When `DB_ENCRYPTION_KEY` is set, `db.json` is written as an AES-256-GCM
envelope and the server fails closed if the key is missing or wrong.

## Scripts

```bash
npm run check      # syntax-check all entry points
npm test           # unit/integration test suite
npm run package:protected   # build the encrypted release bundle
```

Additional stress/integration suites (require external binaries or sudo):
`test:cgroup`, `test:cgroup:stream`, `test:cgroup:direct`,
`test:sidecar`, `test:sidecar:direct`.

## Storage & backups

The database is a single JSON file (optionally encrypted). Use the dashboard's
**Export Backup** / **Restore** actions to move data between hosts, or point
`DB_PATH` at a persistent volume.

## License

Private / unlicensed.
