# Tantalar MCP Server — Contract

Status: Design · 2026-08-22

This document is the contract for Tantalar's dedicated MCP (Model Context Protocol) server.

## Operator setup

A standard install mounts the MCP module at startup with the defaults in §2 and §4: Streamable HTTP on `127.0.0.1:8642`, read-only tools. No Apply is needed first. To keep it off, set `plugins.set["dev.tantalar.plugin.mcp"].enabled: false` in the host configuration. This has no effect after an Apply on the MCP page. A stored disabled state also keeps it off. To keep the listener off across restarts from the UI, disable HTTP on the MCP page and apply the configuration. **Disable** on the Plugins page also keeps the module off across restarts. **Enable** on the Plugins page, or **Apply configuration** on the MCP page, turns it on again. If the port is in use at startup, the module stays unmounted and the MCP page shows the recovery step.

Open Control → Integrations → MCP. Create a read-only key; Tantalar automatically checks `initialize`, `ping` and `tools/list`. Choose **Copy configuration with key** to copy a usable connection configuration into a client that supports Streamable HTTP and custom headers. The explicit copy includes a credential; store it in the client's private configuration. The displayed template and placeholder-only copy do not contain the key. **Clear key** removes the current credential from the setup form.

The protocol test verifies Tantalar's connection from its server runtime. It does not prove that a remote desktop client can reach the endpoint. Loopback means the server or container itself. For a remote client, select **Show remote access setup**, route the MCP endpoint through a trusted HTTPS reverse proxy, preserve the `x-tantalar-key` header, and set the client endpoint to that HTTPS URL. Enable the required non-loopback bind only behind that proxy. Retry the protocol test after changing server settings, then test from the actual client.

If a client does not support custom HTTP headers, this generic configuration cannot authenticate it. Use a compatible client or a separately configured bridge; the administration UI does not install bridges. Keep read-only permissions unless a supported operation requires write access. **Show server diagnostics** and **Show server settings** are above the setup steps.

Step 1 lists the saved keys first, with their status, permissions and expiry. The same list is on the **API and webhooks** page.

- **Test** checks the MCP endpoint with a key value that you paste. The test fails if the value belongs to a different key. Tantalar stores only a hash, so it cannot test a saved key without its value.
- **Rotate** creates a second key with the same name, permissions and expiry. Its value shows only until you close the panel or leave the page. The original key works until you confirm that the replacement is installed and select **Revoke original key**. If you close the panel first, both keys stay active.
- **Revoke** asks for confirmation. The next request with the key fails. A WebSocket event feed that is already open stays connected until it closes. The key record and the audit history stay.

## 1. Identity and boundary

- First-party, out-of-process plugin `dev.tantalar.plugin.mcp` under `plugins/mcp-server`.
- Uses the public plugin contract only (ADR-0004, ADR-0015). No direct database, media-file, configuration-file, or secret-store access.
- The plugin declares its capabilities in its manifest like any other plugin; the service container resolves them strictly (ADR-0006).

## 2. Transports

| Transport | Default | Notes |
|---|---|---|
| MCP Streamable HTTP | enabled, loopback bind | Primary transport. A non-loopback bind requires `tlsViaProxy: true` and an absolute HTTPS `clientEndpoint` for the trusted reverse proxy. |
| Local stdio bridge | not built | Planned bridge for desktop MCP clients. It will connect to the same server implementation over Streamable HTTP on loopback and contain no business logic. |

## 3. Authentication and authorization

- Clients authenticate with scoped Tantalar API keys (`tantalar_…`, hashed at rest per architecture §Auth).
- The public plugin contract gains a narrow core **auth-introspection** capability: given a presented key credential, it returns validity, owning identity, and granted scopes. Nothing else.
- Raw keys never appear in tool output, resources, prompts, or logs.
- Authorization is scope-based per operation (see §4).

## 4. Tools, scopes, defaults

Default posture: **reads on, mutations off**.

Every tool requires a valid scoped API key. Mutating tools are disabled until both `mutatingToolsEnabled: true` is configured and the presented key holds the operation's write scope. `tools/list` advertises mutating tools only when `mutatingToolsEnabled` is true, and direct `tools/call` attempts are rejected and audited when mutations are disabled.

| Tool | Kind | Default | Required scope |
|---|---|---|---|
| `dev.tantalar.mcp.health` | read | enabled | valid key |
| `dev.tantalar.mcp.capability.discovery` | read | enabled | valid key |
| `dev.tantalar.mcp.activity.query` | read | enabled | `events.read` |
| `dev.tantalar.mcp.operation.status` | read | enabled | `operations.read` |
| `dev.tantalar.mcp.config.inspect` | read (redacted) | enabled | `config.read` |
| `dev.tantalar.mcp.library.list` | read | enabled | `library.read` |
| `dev.tantalar.mcp.library.browse` | read | enabled | `library.read` |
| `dev.tantalar.mcp.library.scan` | mutate | off | `library.write` |
| `dev.tantalar.mcp.acquisition.search` | read | enabled | `acquisition.read` |
| `dev.tantalar.mcp.acquisition.discover` | read | enabled | `acquisition.read` |
| `dev.tantalar.mcp.acquisition.destinations` | read | enabled | `acquisition.read` |
| `dev.tantalar.mcp.acquisition.managed.list` | read | enabled | `acquisition.read` |
| `dev.tantalar.mcp.acquisition.managed.get` | read | enabled | `acquisition.read` |
| `dev.tantalar.mcp.acquisition.wanted.list` | read | enabled | `acquisition.read` |
| `dev.tantalar.mcp.acquisition.releases.search` | read | enabled | `acquisition.read` |
| `dev.tantalar.mcp.acquisition.managed.add` | mutate | off | `acquisition.write` |
| `dev.tantalar.mcp.acquisition.managed.update` | mutate | off | `acquisition.write` |
| `dev.tantalar.mcp.acquisition.releases.auto-search` | mutate | off | `acquisition.write` |
| `dev.tantalar.mcp.acquisition.releases.grab` | mutate | off | `acquisition.write` |
| `dev.tantalar.mcp.queue.list` | read | enabled | `queue.read` |
| `dev.tantalar.mcp.queue.action` | mutate | off | `queue.write` |
| `dev.tantalar.mcp.serving.history` | read | enabled | `serving.read` |
| `dev.tantalar.mcp.serving.upcoming` | read | enabled | `serving.read` |
| `dev.tantalar.mcp.serving.resume.get` | read | enabled | `serving.read` |
| `dev.tantalar.mcp.serving.watch-state` | mutate | off | `serving.write` |
| administration tools | forbidden in v1 | — | — |

Rules:

- Mutating tools require explicit configuration (`mutatingToolsEnabled: true`) plus an operation-specific API-key scope.
- Core independently re-verifies the calling plugin identity, the active API key's granted scopes, and the global mutation gate before executing any domain capability.
- MCP responses omit host filesystem paths (`rootPath`, file `path`, `importHandoffPath`) and never expose playback stream URLs. Note that API keys holding `serving.read` or `serving.write` can still access REST serving and playback routes directly; grant those scopes only to clients trusted with playback access.
- Queue removal through MCP or API keys never deletes downloaded data files. Library scans through MCP or API keys never remove missing catalog titles.
- V1 forbids: destructive tools, direct file deletion, credential changes, plugin installation, configuration mutation, account administration, unrestricted command execution.
- Each domain adds its own MCP tools only when its capabilities already exist. One domain owns each surface; no shared ownership.

## 5. Resources and prompts

- MCP resources may expose redacted system status, activity, queue, library, and schema data — only after the owning domain exists.
- Prompts are optional. Prompts must contain no hidden authority: no embedded credentials, no instruction-level capability escalation, no bypass of scopes or confirmation settings.

## 6. Schemas

MCP JSON schemas are generated from canonical Tantalar runtime schemas (TypeBox/protobuf sources) where possible. Hand-written domain schemas are not maintained; generation is part of each owning domain's build.

## 7. Operational limits and error mapping

Every tool call applies:

- bounded timeouts,
- pagination with cursor + page size limits,
- result-size limits,
- rate limits per client key,
- stable MCP error mapping (tool errors map to a fixed error-code set; internal details are never leaked).

Disconnect semantics: a client disconnect does not cancel a call in flight today. When mutating tools exist, a disconnect must **not** silently roll back an accepted **mutation** — mutations report their outcome as an audit event regardless of disconnect.

## 8. Auditing

Rejected authentication attempts share one audit quota at the configured per-minute limit. These events contain only the recognized protocol method or `unknown`, with no caller-supplied tool names or arguments.

Every authenticated MCP call emits one immutable audit event using the standard envelope (ADR-0007):

```
type: dev.tantalar.event.mcp.call
payload fields:
  clientIdentity, toolOrResourceName, redactedArguments,
  outcome, correlationId, causationId
```

Events are append-only; redaction follows the same rules as `--dump-config`.

## 9. Configuration

Layered YAML keys under `mcp:` (redacted in dumps like all config):

```yaml
mcp:
  http:
    enabled: true
    bind: "127.0.0.1"     # non-loopback requires explicit override
    port: 8642
    tlsViaProxy: false
    # Non-loopback example behind trusted TLS termination:
    # tlsViaProxy: true
    # clientEndpoint: "https://tantalar.example.com/mcp"  # required for non-loopback
  mutatingToolsEnabled: false   # global gate; per-tool scopes still apply
  limits:
    timeoutMs: 30000
    maxResultBytes: 1048576
    rateLimitPerMinute: 120
```

Accepted values: `port` 1024 to 65535, `timeoutMs` 1000 to 120000, `maxResultBytes` 4096 to 8388608, `rateLimitPerMinute` 1 to 10000. With a value outside these ranges the module does not start.

Settings applied on the MCP page are stored in the database. From then on they replace these keys at each start, and the log says so. Change them on the MCP page.

For a non-loopback bind, set `tlsViaProxy: true` and set `clientEndpoint` to the absolute HTTPS URL that clients use through the trusted reverse proxy. Loopback binds can omit `clientEndpoint`.

## 10. Extension rules

1. New domain tools belong to the domain that owns the underlying capability.
2. Tool names follow reverse-DNS-derived naming consistent with capability naming (ADR-0006).
3. Every new tool registers: scopes, default state (read/mutate), schema source, audit mapping, limit profile.
4. Breaking changes to this contract follow the same major-bump rule as the plugin contract (ADR-0004).
5. This file is normative; conflicting prose elsewhere is superseded by ADR-0018 plus this document.

## 11. Test requirements (fixtures only)

Each owning domain runs: protocol conformance, authentication, authorization/scope enforcement, redaction, audit-event emission, timeout, pagination, restart-recovery, and MCP conformance-suite tests. All tests use fixtures; no live external services.
