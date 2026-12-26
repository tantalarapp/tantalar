# Tantalar — Technical Architecture

Companion docs: [ADRs](adrs/) · [MCP server](mcp-server.md) · [Deployment](deploy.md)

## 1. Overview

Tantalar is a single self-hosted web application: one Node process tree serving REST + WebSocket APIs, a web UI, an out-of-process plugin runtime, an append-only event log, and a media streaming layer. Core provides the generic machinery and also parts of the product: the acquisition pipeline, library scans, flows, watch-history sync and the APIs for Jellyfin and Emby apps. Series and movies automation, indexers, download clients, VPN, the importer, metadata lookup and transcoding are plugins that mount through the same public plugin contract used by third-party plugins.

## 2. Monorepo layout (pnpm workspace)

| Package | Purpose |
|---|---|
| `apps/server` | Core kernel: HTTP/WS server, supervisor, event bus, scheduler, auth, streaming |
| `apps/web` | React + Mantine SPA (admin + player) |
| `packages/contracts` | Protobuf IDL, generated types, event schemas, capability names |
| `packages/plugin-sdk` | Public SDK for plugin authors (TypeScript) |
| `packages/testkit` | Conformance harness, fixtures, in-memory plugin stub |
| `packages/config` | Layered YAML config loading, redaction, `--dump-config` |
| `packages/db` | Kysely schema types, migrations (SQLite + PostgreSQL) |
| `plugins/*` | First-party plugins (series, movies, library, serving, indexers, download clients, VPN, metadata, webhooks, MCP server), the `hello-world` example and three test fixtures |

Dependency rule: `plugins/*` and `apps/web` may depend on `packages/*` only. `packages/*` never depends on a plugin. `apps/server` depends on `packages/*` and mounts plugins at runtime — never their source.

## 3. Runtime topology

```
┌─────────────────────────── host ───────────────────────────┐
│  apps/server (Node LTS, single main process)               │
│   ├─ HTTP/WS (Fastify)                                     │
│   ├─ Scheduler                                             │
│   ├─ Event bus + append-only event log                     │
│   ├─ Service container                                     │
│   ├─ Auth (sessions, API keys)                             │
│   ├─ Plugin Supervisor                                     │
│   │    ├─ plugin process A (Node.js, JSON over stdio)      │
│   │    ├─ plugin process B …                               │
│   │    ├─ MCP server (dev.tantalar.plugin.mcp)             │
│   │    └─ serving plugin → ffmpeg HLS workers              │
│   └─ Kysely → SQLite (default) / PostgreSQL                │
│  apps/web (static assets served by Fastify in production)  │
└────────────────────────────────────────────────────────────┘
```

One server process owns all state. Plugin and ffmpeg workers are children; their loss never corrupts core state. v1 does not shard or cluster; the conservative default is a single writer process.

## 4. Component boundaries

- **Kernel** (`apps/server/src/kernel.ts`): boot sequence, config load, DB open + migrate, event log open, service container init, supervisor start, HTTP listen. Owns process lifecycle and graceful shutdown ordering.
- **Event bus**: in-process pub/sub over typed envelopes. Every publish is appended to the event log first, then delivered to each subscriber in turn. `publish` waits for each subscriber inside the server, so a slow one delays the producer; an event for a plugin is sent without a wait for its answer. An error in a subscriber is caught and does not stop the others.
- **Service container**: registry of capabilities. Plugins declare `provides`/`requires` capabilities in their manifest using reverse-DNS names (e.g. `dev.tantalar.capability.download-client`). Resolution is strict: a plugin that requires a capability with no provider, or with more than one, does not mount, and the server starts without it.
- **Supervisor**: spawns plugin processes, performs the handshake, health-checks on an interval, applies restart policy (exponential backoff, max-restart window), owns mount/unmount rollback (deregister capabilities, cancel subscriptions), and reports state on the WS feed.
- **Scheduler**: cron-like dispatch. Core declares the jobs; a plugin cannot declare one yet. The scheduler persists job state and claims each run in the database, so a job does not run twice at the same time.
- **Auth**: Argon2id password hashes, opaque server-side session tokens in HttpOnly SameSite=Lax cookies (without the `Secure` attribute), CSRF double-submit token for cookie-authenticated mutations, hashed scoped API keys (`tantalar_…`, stored as SHA-256) for machine access.
- Streaming: direct play streams the file bytes (HTTP range requests) with no ffmpeg involvement. Transcode sessions spawn one bounded ffmpeg HLS worker each; sessions are negotiated, capped (count, CPU threads, disk), and reaped on idle/exit.
- **MCP server** (`plugins/mcp-server`, `dev.tantalar.plugin.mcp`): out-of-process plugin exposing Tantalar to external AI clients over MCP. Public-contract access only; scoped API keys via the contract's auth-introspection capability; reads on / mutations off by default; immutable audit event per call. Full contract: [docs/mcp-server.md](mcp-server.md), decision: [ADR-0018](adrs/0018-mcp-server-plugin.md).

## 5. Trust boundaries

1. Web browsers ↔ server: cookie or API-key auth over TLS (TLS terminated by reverse proxy in the reference deployment; the server itself serves plain HTTP on loopback/LAN).
2. Server ↔ plugins: JSON lines over the standard input and output of the plugin process. A plugin can call only the capabilities that it declared. That is not a sandbox: a plugin is a Node.js process with the same access to the files, the database and the network as the server. Install only plugins that you trust ([Plugin packages](plugin-packages.md)).
3. Serving plugin ↔ ffmpeg workers: argv only; workers have no capability access.
4. Server ↔ internet (indexers, metadata providers, trackers): outbound via the VPN module when a download-client binding says so; metadata/indexer traffic is direct by default.
5. External AI clients ↔ MCP server (`dev.tantalar.plugin.mcp`): scoped API keys over MCP Streamable HTTP on loopback by default; non-loopback binds require explicit configuration plus TLS at a trusted reverse proxy. The MCP server is an untrusted out-of-process plugin: it reaches Tantalar only through the public contract and its declared capabilities ([ADR-0018](adrs/0018-mcp-server-plugin.md), [MCP contract](mcp-server.md)).

## 6. Plugin lifecycle

States: `registered → starting → healthy → degraded → restarting → stopped → failed → unmounted`.

- Mount = validate manifest → resolve capabilities → spawn → handshake (protocol version check) → register providers/subscriptions → publish `plugin.mounted`. Any failure rolls back all registration in reverse order.
- Unmount = revoke capabilities/subscriptions → remove the plugin's scheduler jobs → SIGTERM → SIGKILL after 3 seconds → publish `plugin.unmounted`. The server does not call the plugin's `unmount` function and does not wait for calls in flight.
- Crash = supervisor restarts with backoff; repeated failure within the window marks `failed` and emits an alert event. A crashed plugin cannot corrupt the event log: appends happen in core.
- Install, disable and update: the plugin set comes from the config at start (`plugins.set`) and from **Control → Plugins**, which saves its changes in the database.

## 7. Event bus and event log

Envelope (protobuf + TS type, canonical in `packages/contracts`):

```
schemaVersion, eventId (UUIDv7), type (reverse-DNS, e.g.
dev.tantalar.event.release.grabbed), occurredAt, producer,
subject, correlationId, causationId, payload, metadata
```

- Append-only. Events are immutable after write. No UPDATE/DELETE path exists in code or DB permissions.
- `correlationId` groups one logical operation (a search→grab→import chain); `causationId` points at the directly-causing event.
- Consumers must be idempotent: redelivery on crash/replay must not double-apply. The log read API supports replay by time, type, subject, and correlationId — this powers the **Trace** page in **Control → Audit**.
- Retention: events are kept indefinitely. There is no pruning job.

## 8. Configuration

Layered YAML: defaults (in `packages/config`) → a configuration imported in **Control → System → Configuration and backups** → host file (`TANTALAR_CONFIG_FILE`). Later layers override earlier ones by deep merge; lists replace unless the key ends in `+` (append). Environment variables supply secrets (`TANTALAR_SECRET_*`) and the host policy for flows (`TANTALAR_FLOWS_*`). The config package also accepts a profile file and CLI overrides, but the server gives it neither. `--dump-config` prints the effective tree with secrets redacted; dumped output is valid as an input layer. Config is validated against a schema at boot; unknown keys warn, never silently pass.

## 9. Persistence

- Kysely as the typed query layer. Dialects: `better-sqlite3` (default, WAL mode) and `pg`.
- Migrations are plain SQL-per-dialect pairs sharing one numbered sequence; CI runs both engines on every migration.
- Core tables include `users`, `sessions`, `api_keys`, `events`, `scheduler_jobs` and `plugin_state`. A plugin keeps its data as documents in `plugin_documents`, through `ctx.storage` of the SDK; no plugin uses `packages/db`.
- Data ownership: core owns all tables. An uninstall removes the installed files of a plugin and keeps its stored documents; it offers no choice.

## 10. HTTP / WebSocket APIs

- Fastify. REST under `/api/v1`. `/openapi.json` is a hand-written document that covers a small part of the API.
- Auth: cookie sessions for the web UI; `Authorization: Bearer tantalar_…` hashed API keys for machines. CSRF token required for cookie-based mutations.
- WebSocket `/api/v1/events/feed`: event feed for administrators and API keys with `events.read`, with filtered subscriptions (type prefix, subject). The web UI and third-party integrations use the same feed.
- Streaming endpoints: `/api/v1/stream/{fileId}` (direct play, HTTP range) and `/api/v1/transcode-session` negotiation returning an HLS manifest URL.

## 11. Failure modes

| Failure | Behaviour |
|---|---|
| Plugin crash | Supervisor restart with backoff; capabilities revoked during downtime; callers see capability-unavailable |
| DB unavailable at boot | Boot fails loudly; no degraded mode (conservative) |
| DB failure at runtime | The request fails with HTTP 500. An event that cannot be appended is not delivered |
| ffmpeg worker hang | Session watchdog kills worker, frees slot, emits event |
| Tunnel down with kill switch | Download-client bindings pause grabs and stop clients before any traffic leaks |
| Config invalid | The Docker entrypoint and the launcher of the packages stop the start when the config file cannot be read or parsed. A run from source skips the file with a warning in the log and starts without it. An invalid `remote` section stops the start |
| Disk full | Import and transcode pause; alert event |

## 12. Observability

- Structured logs (pino, JSON) with `correlationId` propagation; log level from config.
- The event log is the primary operational record; **Control → Audit** shows it, on the pages **Audit log** and **Trace**.
- Health endpoints: `/healthz` (liveness), `/readyz` (the server listens, and each required capability has a provider).

## 13. Deployment

- Single Docker image (Node LTS base, ffmpeg included). Volume for SQLite/config by default; `TANTALAR_DB_DIALECT=postgres` with `TANTALAR_SECRET_DATABASE_POSTGRES_URL` switches to Postgres. Each release also has packages without Docker for macOS, Windows and Linux ([ADR-0019](adrs/0019-packages-without-docker.md)). A run from source is documented but secondary.
- Process supervision inside the container is the kernel itself; the container runs one server process (workers are children). Restart policy belongs to the orchestrator.
- Public releases are published only after maintainer approval (see [release.md](release.md)).

## 14. Licensing guard

Core and distributed first-party artifacts accept MIT/BSD/Apache/ISC-class dependencies only. CI generates a dependency-license report and fails on GPL/AGPL entering core artifacts. Tracker/download-client integrations talk to external tools over their APIs rather than linking GPL code.
