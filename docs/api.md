# API Specification

> Public HTTP surface for the embedded `cats-runtime` service.

## Overview

`cats-runtime` serves the runtime contract directly. Requests no longer hop
through a second local runtime service.

### Native provider interactions (opt-in)

Before creating a session, inspect the selected provider target's `continuity`
on provider discovery. `interactions.version: 1` advertises supported kinds;
`sessionCapabilities.version: 1` advertises policy verification and inventory.
Missing fields mean unavailable, including older Runtime artifacts. Hosts must
not send new controls to an older server that may ignore unknown JSON fields.

Native Codex/Claude Code and opted-in hosted Muse/Grok/Antigravity targets accept
`interactionHost` on create and resume:
`{ "version": 1, "kinds": ["command_approval", "file_approval", "tool_approval",
"permission_grant", "user_input", "mcp_form", "mcp_url"], "timeoutMs": 1800000 }`.
Select the kinds the host actually renders, intersected with the target's advertised
kinds: Codex never advertises `tool_approval`, Claude Code never advertises
`permission_grant`. The deadline must be 1 minute–24 hours; a shorter provider
deadline wins. Other providers and non-native targets reject the option. Targets
without `protocol: hosted` preserve legacy behavior. Changing the descriptor requires
closing the active worker. Negotiation is memory-only and must be resent after a
Runtime restart. A protected admission marker prevents such a session from falling
back to legacy behavior: resume/fork without the required controls returns 409
with `code: "interaction_admission_required"`. Fork inherits live parent controls;
after restart the host must provide them again. Native thread identities retain
the requirement even when a session is unregistered and rediscovered.

- `GET /sessions/:id/interactions`: versioned snapshot with worker generation,
  monotonic revision and bounded pending requests/terminal receipts.
- `POST /sessions/:id/interactions/:interactionId/responses`: submit
  `{ "expectedRevision": 1, "idempotencyKey": "unique-request-key", "answer": ... }`.
  This control request runs while the model turn is occupied. Answer actions are
  `accept`, `decline` or `cancel`; acceptance uses the offered `choice`, typed
  `values`, or selected `grants` and `scope`, depending on the prompt kind.
- `DELETE /sessions/:id/interactions/grants[?category=computer_use|command|file]`:
  ends standing grants and returns the snapshot.
- `GET /interactions/grants?wait=grant` optionally holds an empty snapshot for
  up to 25 seconds. Adding a grant wakes all waiting readers. A nonempty
  snapshot returns immediately. Clients must accept an early empty response
  when the limit of 16 simultaneous waiters is reached. Disconnecting releases
  a wait. Both forms use the same authentication and response format.
- `GET /interactions/grants`: `{ version: 1, sessions: [{ sessionId, standingGrants }] }` for every
  session that holds a grant now. A host uses it to show and stop grants after its own restart.

#### Standing grants (ADR-055)

A prompt with `grantCategory` (`computer_use`, `command` or `file`) lets the owner
approve that category once. Add `"standingGrant": { "until": "session" }` or
`{ "until": "time", "durationMs": 1800000 }` (1 minute to 24 hours) to an `accept`
answer that uses the prompt's first choice. The grant lasts for this Runtime session,
in memory only, across its worker respawns, until it expires, is revoked, the session
is removed or Runtime restarts. The snapshot lists it in `standingGrants`.

A send uses grants only with `"standingGrants": true` on
`POST /sessions/:id/messages`; set it only for turns the owner started. In such a
turn Runtime answers a matching prompt with its one-action choice. The host then sees
only a `responding` and then a `resolved` receipt with reason `standing_grant`, never
`pending`. Other sends keep the cards. Categories never cover each other. A target
advertises the categories it tags in `interactions.standingGrants`; hosted ACP tags
shell (`execute`) and file (`edit`) requests, and Kimi's computer-use plugin tools.
Providers' own session or persistent approval options are never selected.

Both endpoints use normal Runtime authentication and `Cache-Control: no-store`.
Responses are capped at 32 KiB (HTTP envelope 36 KiB); invalid answers return 400,
unknown sessions/requests 404, and stale/conflicting replies 409. Retrying the same
idempotency key and body returns the same receipt without writing to Codex again.
Do not retry a conflicting answer under a new key.

Opted-in streams carry additive `progress` events with metadata kind
`interaction_requested` or `interaction_updated` and a redacted `interaction`
receipt. Fetch the authenticated snapshot for the pending prompt; do not treat
the stream as the complete request store. Terminal receipts contain no prompt or
answer. `providerConfirmed: false` means a reply was written, not that the provider
has confirmed completion. A cancelled/restarted worker invalidates its callbacks.
Flat primitive/enum MCP forms are supported; unsupported schemas and URL schemes
are declined. URL navigation remains a host action, never an automatic fetch.

Claude Code `tool_approval` covers every tool that is neither a shell command nor a
file edit, including MCP and Claude in Chrome tools; its prompt carries the tool label,
MCP server and an input summary capped at 4 KiB. File approvals carry the path and size,
not the proposed contents. "Allow for this session" adds only session-scoped rules.
Claude Code asks for MCP elicitation even without a negotiated host; Runtime declines it
immediately. Read-only and allowlist Claude sessions launch in `manual` permission mode
so the user's own default mode cannot approve actions outside them. See
[SPEC-039 R8](specs/SPEC-039-provider-session-capabilities-and-interactions.md#r8-claude-code-mapping).

### Verified execution policy and session tools

Create/resume/fork may select `executionPolicy` (requires `interactionHost`):

```json
{ "version": 1, "mode": "provider", "constraints": { "maxAccess": "workspace-write", "network": false } }
```

```json
{ "version": 1, "mode": "explicit", "access": "workspace-write", "network": false, "approval": "on-request" }
```

Access values are `read-only`, `workspace-write`, `full-access`; explicit approvals
are `never`, `untrusted`, `on-request`, with the user as reviewer. A target may advertise
`sessionCapabilities.admissibleCeilings`; a ceiling outside that list is rejected. Read-only with
network enabled and full access with network disabled are currently unsupported.
Provider mode leaves native policy untouched, then checks it against the host's
ceiling. A native auto-reviewer that can approve escapes is incompatible with a
restricted ceiling. The effective cwd must resolve to the admitted workspace.
Do not combine a new or retained policy with legacy `permissionMode`/`allowedTools`.
Changing policy requires closing the worker; no existing saved setting is widened
by omission or upgrade.

Approval replies also respect the admitted ceiling. Command/file retry approval
cannot express a narrower native sandbox, so it is offered only when the host
explicitly admits full access and network. Permission grants are checked against
the ceiling and canonical filesystem paths again at delivery. A later grant marks
the bootstrap observation incomplete instead of continuing to claim the original
effective permissions. Local sandbox limits do not constrain remote MCP effects.

`GET /sessions/:id/capabilities` reads the worker's cached observation.
`?refresh=true` can initialize that same worker's thread and perform bounded native
discovery; it does not start a model turn, call tools or refresh credentials.
The snapshot contains worker generation, requested/effective policy, configuration
source categories and top-level MCP inventory. Inventory distinguishes configured,
injected and Runtime dynamic tools, auth mechanism, connection and invocation
evidence. It caps 16 pages/128 servers/8192 tools, has a 10-second discovery budget
and marks cached observations stale after 15 seconds. Partial/unsupported discovery
is explicit. Names are returned without endpoint URLs, schemas, raw errors or
credentials. Built-in and nested lazy catalogs are not claimed exhaustive.
Desktop/browser helper readiness remains unknown until independently verified;
a connected MCP server alone does not prove a usable Chrome or desktop target.

Claude Code targets advertise `sessionCapabilities.admissibleCeilings:
[{ "access": "full-access", "network": true }]`: Claude Code has no sandbox on native
Windows, so any narrower explicit access or provider ceiling is rejected with 400
`interaction_unsupported` before a worker starts. Explicit `on-request`/`untrusted` run
in `manual` permission mode and `never` in `bypassPermissions`; provider mode keeps the
user's mode. The first turn waits for Claude Code's `initialize` reply, and a reported mode
that differs (for example a managed setting) ends the turn before any model call. The
observed approval is that reported mode; the reviewer is `user`, `auto_classifier` or
`none`. Session MCP tools are pre-approved only without a policy or with `never`.
Inventory comes from Claude Code's turn-free `mcp_status`, including claude.ai connectors,
and lists built-in tools (`builtins: "observed"`, `builtinTools`) after the first message.
A connected `claude-in-chrome` server reports the browser as `unknown`; computer use is
`unavailable` because Claude Code offers it only to interactive macOS sessions.

Targets that advertise `sessionCapabilities.browserIntegration: true` (Claude Code)
accept `"browserIntegration": true | false` on create, resume and fork. `true` turns
Claude in Chrome on (`--chrome`), `false` turns it off (`--no-chrome`), omission keeps
the user's own Claude Code default. Other targets reject the field with 400
`interaction_unsupported`, and a non-boolean value is 400 `interaction_invalid`. The
choice is memory-only like the policy: later workers of the session reuse it, a change
while the worker is active returns 409 `interaction_conflict`, and the host resends it
after a Runtime restart. A fork inherits it only onto a target that advertises it. It
does not add approval prompts by itself. Claude Code decides which Chrome tools ask:
with a negotiated `interactionHost` and an on-request policy, the requests it sends arrive
as `tool_approval`, but some tools run without one (`tabs_context_mcp` did, 2026-10-28)
and the extension's own site prompts stay in the browser.

### Hosted Muse, Grok, Kimi and official Antigravity ACP

Set `protocol: hosted` on a native CLI instance under
`backends.cli.providers.<provider>.instances.<instance>` to select the new
adapter; `interactionHost` alone does not enable it. Muse uses `muse serve`,
Grok uses `grok agent --no-leader stdio`, and Antigravity requires Google's
separate `agy_acp_server.par` (`agy_acp_server.exe` on Windows), not raw `agy`.
For example, an instance body is:

```yaml
environment: native
protocol: hosted
command: muse
runner: auto
```

All three require an interaction host and this policy on create/resume:

```json
{ "version": 1, "mode": "provider", "constraints": { "maxAccess": "full-access", "network": true } }
```

Kimi Code's hosted target (`protocol: hosted` on a `kimi` instance) runs `kimi acp`
under the same policy. Runtime sets the session's Kimi `mode` to `default` (manual
approvals) and the requested model through `session/set_config_option`, and sends a
prompt only after Kimi confirms both. Its approval cards include the arguments Kimi
streamed for the call, so a computer-use card shows the JavaScript cell. The session
capability snapshot's `computer_use` dependency reports whether Kimi loaded its
computer-use plugin, whether the Windows runtime `kimi-cu.exe` is installed and whether
`node` on PATH is 24.15 or later. A `kimi` instance without `protocol: hosted` stays on
print mode, which runs installed plugins without asking ([ADR-054](decisions/054-drive-kimi-code-through-print-mode-stream-json.md) decision 11).

Explicit overrides, narrower ceilings, legacy tool allowlists and read-only
workspaces are rejected. Native permission settings/reviewers remain in force;
the verified full ceiling does not imply unconditional approval. Muse may expose
its native baseline policy; ACP does not claim effective approval-mode readback.
Resume uses the exact native identity, never silently starts fresh, and does not
replay history into the current turn. Fork is unsupported. Grok reasoning effort
is set and read back after new/resumed session initialization when needed.

Muse/Grok deliver HTTP session MCP through the private child input pipe, without
exporting grant values in the child environment. Native configured-name collisions
are rejected before credentials are sent. Grok inventory uses native discovery;
Muse reports `not_observed` because MSP does not expose a tool inventory. Neither
status implies verified tool invocation. Antigravity advertises no session MCP and
refuses overlays until native credential persistence/name isolation is verified;
its local tool/approval adapter remains available. The official Linux ARM64 build
cannot initialize on the verified 16 KiB-page host; see the
[dated evidence](research/native-provider-host-protocols-2026-11-02.md).

Supported approvals carry bounded input/scope summaries. Only ACP `allow_once`
choices are offered (a standing grant answers with that same choice); Muse also supports offered session-scoped approval, but no
persistent amendments. Native Muse questions and Grok questions/plan review use
the existing interaction API. Unsupported custom host methods are declined.
Changing a Muse approval requirement invalidates the earlier card; terminal tool
updates invalidate unanswered ACP cards. Neither produces a late grant.

### Skill content profile and retained sessions

The executing artifact determines managed skill eligibility. Requests cannot
elevate a release Runtime to preview. Release omits preview-only packages from
the catalog and rejects their explicit resolution and cached instruction use.
Fresh sessions receive host-owned content provenance in hydration metadata.
Retained preview-exposed or unverified contexts fail message, resume and fork
admission with HTTP 409 and `code: "skill_content_profile_conflict"` before
provider execution. Clear-skills and caller metadata cannot reset provenance.
Create a fresh session; existing data is preserved. Peer execution requires
clean provenance at both ends because content profiles are not negotiated.
This stricter behavior requires a Runtime minor boundary; see
[PLAN-041](plans/PLAN-041-preview-skill-content-policy.md).

### Managed Agency Plugin installation

The local authenticated protocol-1 routes are `GET/PUT /plugins/managed` and
`POST /plugins/managed/{renew,restore,stop}`. They require an explicit Runtime data
directory plus `internal-experiment` (isolated) or `desktop-preview` host policy.
The configured Runtime API key takes precedence over the private Plugin
management key. Default hosts stay disabled.

`restore` is additive: it accepts the exact host/package/digest/generation identity
when the same enabled installation survived a clean Runtime restart and no CLI
lifetimes remain pending. `GET` advertises this with `restorable: true`. Disabled,
mismatched, orphaned and same-boot expired state returns a conflict. Existing
session exposure is preserved. See [SPEC-034](specs/SPEC-034-managed-plugin-skills.md)
for descriptor validation and process-stop boundaries.

### Provider session unavailable

A Runtime session runs on a provider-native session (a Claude conversation, a
Codex thread, a Grok session) that the provider CLI may expire or lose. An
adapter recognizes the CLI's own answer that the native session cannot be
resumed only on a spawn that passed a resume id, before any assistant or tool
output. When that answer arrives during a turn, the stream's `error` event
carries a machine-readable code; `text` is the provider's sentence (for hosted
ACP, a Runtime-written summary of the JSON-RPC rejection):

```json
{ "type": "error", "text": "No saved copy of session … was found remotely. …", "code": "provider_session_unavailable" }
```

Runtime then:

- records `providerSessionUnavailable` (`observedAt`, the stale
  `providerSessionId`, the same `reason` text) on the session, persisted across
  restarts; a turn that saw the answer also reports `lastRun.status: "failed"`
  with `lastRun.errorCode: "provider_session_unavailable"`;
- sets the session `status` to `closed`, stops its worker, and the worker pool
  refuses every later spawn of the session (resume, MCP recycle, wakeup, fork),
  so the stale native id never reaches the CLI again; `controls.canSend` and
  `controls.canResume` are `false`;
- answers `POST /sessions/:id/messages`, `POST /sessions/:id/resume` and an
  explicit `native_fork` `POST /sessions/:id/fork` with HTTP 410. The default
  fork mode falls back to `context_transplant`, and the session's branching
  capabilities report `nativeFork.errorKind: "provider_session_unavailable"`.

```json
{ "error": "The provider can no longer resume this session's native session. Create a new session; this one keeps its history but cannot run again.", "code": "provider_session_unavailable" }
```

Some answers arrive at spawn time rather than in a turn: Claude Code exits on
startup when `POST /sessions/:id/resume` starts it with an id it does not have,
and hosted ACP rejects `session/resume` during initialization. No stream carries
that error and no run records `errorCode`; the session is marked once the answer
arrives, and the next send or resume answers 410 with the code.

Runtime does not start a fresh provider session in place and does not inject
context. The caller that owns the transcript creates a new session with
`POST /sessions` (same `cwd`) and supplies its own handoff. `sessionKey` reuse
skips a marked session, so `prefer_existing` creates a new one and
`require_existing` reports that none exists. History, inspection and deletion of
the old session keep working. `POST /sessions/:id/reset` clears the marker
together with the stale native id; with no native id left, nothing stale can be
spawned, and later resume gives its ordinary answer. Recognized answers: Grok
streaming JSON, Grok hosted ACP `session/resume`, Claude Code, and Codex
app-server `thread/resume`. Codex's exact JSON-RPC `-32600` archived-session
rejection is also unavailable: Runtime preserves the user's archive choice and
never runs `codex unarchive`. The caller continues in a new session from its
own transcript. Only the matching resume bootstrap response is classified;
thread/start, thread/fork, unrelated requests and auth/policy errors remain generic.
Other providers and methods (including hosted
`session/load`) stay ordinary `error` events without a code. A 410 without this
code is the older "Worker process has exited" answer, after which the session
can still be resumed. See
[ADR-006 rule 8](decisions/006-agent-backend-and-shared-runtime-contracts.md).

## Cached usage snapshot

`GET /usage/snapshot` returns the bounded, sanitized `schemaVersion: 1` usage
snapshot consumed by the Usage utility through the Platform telemetry bridge.
It uses the existing inbound authentication and bootstrap guards and responds
with `Cache-Control: no-store`. It never starts a provider CLI or refreshes an
account quota on demand.

The response contains `generatedAt`, the runtime epoch, memory-only `coverage`,
token/currency totals, provider-instance targets, session aggregates, cached
quota windows, incidents and guardrail summaries. Missing measurements are
`null`, not zero; currencies stay separate. Quota freshness is evaluated against
observation/reset times and unverified account targets are not combined.
No raw provider payloads, credentials or local paths are exported. Durable history
is not implemented. See
[SPEC-029](specs/SPEC-029-provider-account-quota-and-usage-snapshots.md).

## Explicit CLI quota refresh

`POST /usage/refresh` accepts `{ "provider": "codex", "instance": "<configured instance>" }`.
The allowed providers are `codex`, `copilot`, `claude`, `antigravity`, `kiro`, `grok` and `muse`.
It requires normal Runtime authentication, works during bootstrap, and rejects
unknown targets, extra fields and bodies above 1 KiB before spawning anything.
Each native CLI receives a quota-only invocation:

| Provider | CLI-owned read |
|----------|----------------|
| Codex | App Server `initialize`, `initialized`, then `account/rateLimits/read` |
| Copilot | Headless stdio `connect` (or `ping` fallback), then `account.getQuota` |
| Claude Code | Stream control `initialize`, then `get_usage` with `skip_behaviors:true` |
| Antigravity | Standalone built-in `--print /usage --output-format text` |
| Kiro V3 | `acp --agent-engine v3 --auth-method cli`: `initialize`, then `_kiro/account/getUsage` |
| Grok | `agent stdio`: ACP `initialize`, then `_x.ai/billing` |
| Muse | Native Windows TUI through existing winpty; fixed built-in `/usage`, Turns 0 |

Cats never reads CLI credentials or issues provider API queries; the CLI owns
authentication. No model prompt or session-creation RPC is sent. Muse opens an
unlogged fresh TUI with writes/shell disabled and accepts only a Turns 0 card.
The new Copilot/Claude/Antigravity/Kiro/Grok/Muse collectors reject custom argv before spawning.
WSL/Docker are unsupported. Kiro credits preserve decimal used/limit/remaining.
Its calendar-only reset is optional `windows[].resetsOn` (`YYYY-MM-DD`); no reset
instant or timezone is invented, and `resetsAt` remains null. Bonus/add-on and
overage billing fields are not mapped. See [Kiro evidence](research/2026-10-14-kiro-v3-account-quota.md).

Grok's current authenticated billing response omits all subscription usage fields,
so it returns unavailable rather than zero; prepaid/on-demand spending is excluded.
Muse requires native Windows and an installed Git winpty helper; other environments
return unsupported. Its optional `windows[].resetLabel` preserves bounded CLI text
without deriving a timezone, reset instant or duration. `resetsAt` remains null.
See [Grok/Muse evidence](research/2026-10-15-grok-muse-account-quota.md).

The response is `{status,nextRefreshAt,snapshot}` with `Cache-Control: no-store`.
Status is `updated`, `cooldown`, `busy`, `auth_required`, `unsupported`,
`unavailable`, `timeout` or `error`. CLI attempts have an 8-second deadline plus
cleanup, same-target coalescing, one active collector and a 60-second cooldown
after success or failure. Runtime shutdown cancels active work. A failed read
preserves the previous quota and timestamp without inventing zero or blocking
execution. The returned snapshot is the same bounded v1 read model, with a
whitelisted provider-specific quota source and scope `provider_account_query`.
Targets advertise `refreshSupported`; windows preserve percentage or native
`used`/`limit`/`remaining` quantities and `unlimited` semantics. Missing values
remain null, unlimited is not 100%, and elapsed reset dates remain stale. See
[SPEC-029](specs/SPEC-029-provider-account-quota-and-usage-snapshots.md) for exact
source/window fields. A quota read does not create session/token history.

## Base URL

```text
Development: http://127.0.0.1:3110
```

## Authentication

Inbound auth is optional. When `CATS_RUNTIME_API_KEY` is set, clients must send:

```bash
Authorization: Bearer <cats-runtime-api-key>
```

`GET /sessions/{id}/stream` also accepts `?token=<api-key>` for EventSource use
cases where custom headers are awkward.

Peer-to-peer execution uses a separate auth boundary. `POST /peer/executions`
does not use `CATS_RUNTIME_API_KEY`; runtime peers authenticate with:

```bash
Authorization: Bearer <cats-runtime-peer-shared-secret>
x-cats-peer-id: <caller-peer-id>
x-cats-peer-timestamp: <unix-ms>
x-cats-peer-nonce: <uuid-or-random-token>
x-cats-peer-signature: sha256=<hmac-of-raw-json-body>
```

Peer auth/trust notes:

- `CATS_RUNTIME_API_KEY` is for host-to-runtime calls and is not consulted by
  `/peer/executions`
- `CATS_RUNTIME_PEER_SHARED_SECRET` is the current runtime-to-runtime auth
  credential used for outbound calls and the primary inbound credential
- `CATS_RUNTIME_PEER_SHARED_SECRETS` can add overlap-window inbound secrets so
  mesh-wide secret rotation does not require one coordinated cutover
- use a strong random secret, preferably at least 32 characters
- trust is directional via each runtime's `trustedPeerIds` / `rejectedPeerIds`
- the current `/peer/executions` request body is HMAC-signed with
  `x-cats-peer-signature`, which now binds the raw JSON body plus
  `x-cats-peer-timestamp` and `x-cats-peer-nonce`; the wire format is strictly
  `sha256=<64-lowercase-hex>`
- one-way traffic is supported, but it still needs configuration on both sides:
  the caller must trust the callee for routing, and the callee must trust the
  caller for inbound execution
- for small LAN mesh deployments, the practical bootstrap today is usually one
  shared secret reused across participating peers plus explicit peer-id trust
  policy on each node
- the runtime now supports additive overlap windows for inbound peer auth: keep
  the new primary secret in `CATS_RUNTIME_PEER_SHARED_SECRET` and list older
  still-accepted secrets in `CATS_RUNTIME_PEER_SHARED_SECRETS`
- v0 now includes bounded nonce/timestamp replay resistance on
  `POST /peer/executions`, but it still does not add per-peer credentials;
  operators should treat this as a trusted-LAN or externally TLS-protected
  transport

## Core Endpoints

### Dashboard

```text
GET /
GET /playground
POST /mcp
POST /acp
stdio: node build/runtime/bin/mcp.js (repo-local helper)
stdio: node build/runtime/bin/acp.js (repo-local helper)
```

`GET /` returns the embedded `cats-runtime` dashboard HTML.

`GET /playground` returns the embedded multi-agent playground HTML. The page
hosts a browser-side orchestration sample that talks directly to the existing
same-origin runtime APIs. When inbound auth is enabled, the page itself remains
public, but the user must enter a bearer token in the playground UI before it
can call protected routes such as `GET /providers/{provider}/models` or session
mutation endpoints.

Fresh Playground Add Agent cards use the first selectable provider in canonical
order (Codex first, subject to availability). The Dashboard's blank new-session
picker likewise uses the first configured provider. Explicit selections and
starter-team provider roles are preserved.

`POST /mcp` exposes the runtime-owned MCP facade over HTTP JSON-RPC and is the
authoritative MCP execution owner because it runs inside the primary
`cats-runtime` process. `node build/runtime/bin/mcp.js` exposes the same tool plane over
stdio for repo-local MCP hosts, but it now proxies to that existing `POST /mcp`
surface instead of creating a second independent runtime core. This slice is
additive: direct runtime APIs remain the primary app boundary, while MCP is
the curated tool surface for orchestrator-style agents.

`POST /acp` exposes the bounded runtime-owned ACP facade over HTTP JSON-RPC.
It is intentionally narrower than the primary HTTP session API, but it now
supports ACP prompt turns over HTTP when the client negotiates
`Accept: application/x-ndjson`. The same repo-local ACP entrypoint also has a
direct stdio carrier via `node build/runtime/bin/acp.js`. By default that helper
proxies to the existing HTTP `/acp` surface; when started with `--serve-runtime`,
it runs an in-process runtime-backed ACP stdio server that supports the same
`session/update` prompt flow over stdio frames. Proxy mode now forwards the same
HTTP NDJSON prompt stream instead of downgrading prompt turns back to plain JSON,
and it rewrites ACP `_meta.catsRuntime.transport` to `stdio` with additive
`proxy` metadata so subprocess clients do not mistake the local carrier for a
direct HTTP session. `cats-runtime acp --inspect-proxy` and the repo-local
`node build/runtime/bin/acp.js --inspect-proxy` form now provide a local
preflight exit that resolves the current ACP proxy target, runs a `ping`
probe, emits JSON to stdout, and exits without starting the stdio carrier.

Supported JSON-RPC methods:

- `initialize`
- `ping`
- `tools/list`
- `tools/call`
- `notifications/initialized`

Supported ACP HTTP JSON-RPC methods:

- `initialize`
- `ping`
- `session/new`
- `session/list`
- `session/load`
- `session/cancel`
- `session/prompt`

Current ACP HTTP limitations:

- `session/prompt` requires `Accept: application/x-ndjson`; a plain JSON HTTP
  request receives a negotiation error instead of a prompt-turn stream
- prompt-turn notifications and the final JSON-RPC result are emitted as NDJSON
  lines on the same HTTP response body
- `session/prompt` may pass runtime-specific peer-routing hints through
  `_meta.catsRuntime.routing` using the same `mode` / `peerId` / `strategy` /
  `shareWorkspace` shape already accepted by `/sessions/{id}/messages`
- that peer-routing hint path is runtime-policy-gated; ACP initialize metadata
  now exposes `routingSupport.peerModeAvailable` for the current runtime, and
  rejected prompt turns return the shared runtime peer-routing failure code in
  JSON-RPC error data
- when routing hints are supplied, the terminal prompt result now reflects
  `_meta.catsRuntime.routing.requested` plus the observed
  `_meta.catsRuntime.routing.effective` route, so ACP clients can see whether a
  turn stayed local or traversed the runtime-to-peer layer
- ACP-created sessions are still ordinary runtime sessions, so downstream
  peer-routing/A2A rules continue to apply through the shared
  `/sessions/{id}/messages` execution path
- the ACP facade is additive and bounded; it does not replace the primary
  runtime HTTP session API

Current curated tools:

- `runtime_summary`
- `runtime_diagnostics`
- `list_sessions`
- `read_session`
- `session_history`
- `session_lineage`
- `health_diagnostics`
- `pool_status`
- `management_diagnostics`
- `resume_management_operation`
- `discovery_status`
- `list_peers`
- `read_peer`
- `peer_diagnostics`
- `list_codex_sessions`
- `discover_codex_sessions`
- `list_cursor_sessions`
- `discover_cursor_sessions`
- `list_kiro_sessions`
- `discover_kiro_sessions`
- `list_kilo_sessions`
- `discover_kilo_sessions`
- `list_auggie_sessions`
- `discover_auggie_sessions`
- `list_opencode_sessions`
- `discover_opencode_sessions`
- `providers_config`
- `provider_tools`
- `provider_models`
- `providers_models`
- `provider_advanced_models`
- `provider_diagnostics`
- `reprobe_provider_diagnostics`
- `list_compatibility_evidence_artifacts`
- `read_compatibility_evidence_artifact`
- `list_provider_evolution_artifacts`
- `read_provider_evolution_artifact`
- `review_provider_evolution_artifact`
- `generate_setup_diagnostic_report`
- `list_setup_diagnostic_reports`
- `read_latest_setup_diagnostic_report`
- `read_setup_diagnostic_report`
- `setup_state`
- `run_setup_scan`
- `save_provider_selection`
- `observe_session`
- `list_wakeups`
- `read_wakeup`
- `create_wakeup`
- `cancel_wakeup`
- `trigger_wakeup`
- `list_runtime_skills`
- `create_session`
- `send_message`
- `fork_session`
- `close_session`
- `cancel_session`
- `resume_session`
- `reset_session`
- `delete_session`
- `cleanup_session_workspace`
- `compact_session`
- `report_session_maintenance_follow_through`
- `report_compaction_follow_through`
- `list_browser_drivers`
- `list_browser_sessions`
- `read_browser_session`
- `browser_summary`
- `create_browser_session`
- `create_browser_page`
- `navigate_browser_page`
- `close_browser_page`
- `close_browser_session`
- `cleanup_browser_sessions`
- `list_workspace_substrate_profiles`
- `audit_workspace`
- `init_workspace`
- `update_workspace`
- `audit_delivery_target`
- `publish_artifacts`
- `inspect_repo_status`
- `commit_changes`
- `push_branch`
- `audit_review_target`
- `open_pull_request`
- `inspect_pull_request`
- `wait_review_checks`
- `audit_deployment_target`
- `create_deployment`
- `inspect_deployment`
- `read_deployment_logs`

`list_runtime_skills` reuses the same runtime-owned skill catalog contract as
`GET /skills/catalog`, including lightweight filtering across stable metadata,
tags, delivery hints, additive `sortBy` / `sortDirection`, and additive
`offset` / `limit` pagination.

`provider_diagnostics` reuses the same runtime-owned readiness/remediation
contract as `GET /diagnostics/providers`, including additive `probe` (`light`
or `live`), `provider` / `backend` / `instance` / `defaultOnly` target
filters, additive `sessionId` / `sessionKey` context for session-effective
agent tool diagnostics, and `forceRefresh` semantics for cached compatibility
assessments.
`reprobe_provider_diagnostics` reuses the same explicit bounded refresh seam as
`POST /diagnostics/providers/reprobe`, so MCP hosts can request a fresh
compatibility assessment without overloading the read-only diagnostics tool.

`audit_delivery_target`, `publish_artifacts`, `inspect_repo_status`,
`commit_changes`, and `push_branch` reuse the same runtime-owned delivery
contract as `POST /delivery/audit`, `POST /delivery/artifacts/publish`,
`POST /delivery/repo/status`, `POST /delivery/repo/commit`, and
`POST /delivery/repo/push`; the MCP facade remains a thin wrapper over the
existing delivery routes rather than a second delivery API surface.
`list_compatibility_evidence_artifacts` and
`read_compatibility_evidence_artifact` reuse the same retained compatibility
evidence read surfaces as `GET /diagnostics/providers/evidence` and
`GET /diagnostics/providers/evidence/{artifactId}`, including additive
provider / instance / parser / profile / runtime-mode / classification
filters.
`list_provider_evolution_artifacts` and `read_provider_evolution_artifact`
reuse the same retained provider-evolution artifact read surfaces as
`GET /diagnostics/providers/evolution` and
`GET /diagnostics/providers/evolution/{artifactId}`, including additive
provider / instance / parser / transport / runtime-mode / review-classification
filters.
`review_provider_evolution_artifact` reuses the same bounded retained-artifact
review write seam as `POST /diagnostics/providers/evolution/{artifactId}/review`,
including additive artifact identity filters plus review classifications,
summary, highlights, and external references.
`generate_setup_diagnostic_report`, `list_setup_diagnostic_reports`,
`read_latest_setup_diagnostic_report`, and `read_setup_diagnostic_report` reuse
the same bounded setup-report lifecycle as `POST /diagnostics/setup-report`,
`GET /diagnostics/setup-report`, `GET /diagnostics/setup-report/latest`, and
`GET /diagnostics/setup-report/{artifactId}`, so MCP hosts can trigger, list,
and inspect retained operator-facing setup artifacts without shelling out to
the standalone CLI entry.
`setup_state` reuses the same shared repair read model as `GET /setup-state`, so
MCP hosts can inspect bootstrap-required status, preferred scan source,
actionable repair actions, and latest setup-report summary metadata without
inventing a second setup orchestration contract.
`run_setup_scan` and `save_provider_selection` reuse the same bounded setup workflow
mutation seams as `POST /setup-scan` and `PUT /setup-selection`, so MCP hosts can
request a manual scan or apply a generated provider config without inventing an
MCP-only bootstrap lifecycle.
`runtime_diagnostics` and `health_diagnostics` reuse the same runtime-owned
aggregate diagnostics surfaces as `GET /diagnostics/runtime` and
`GET /diagnostics/health`, including additive `probe` / `forceRefresh` health
query semantics, so MCP hosts can consume the richer operator/readiness
snapshots without polling bespoke JSON-RPC-only contracts.
`pool_status` and `management_diagnostics` reuse the same runtime-owned
operator read surfaces as `GET /pool/status` and `GET /management/diagnostics`,
including additive `domain` / `workspacePath` filtering for management
diagnostics, so MCP hosts can inspect worker-pool pressure and management
adapter readiness without inventing parallel orchestration contracts.
`resume_management_operation` reuses the same runtime-owned management
operation follow-through seam as `POST /management/operations/{operationId}/resume`,
including additive `timeoutMs`, so MCP hosts can re-enter long-running review
or deployment waits without inventing a parallel operation-control contract.
`discovery_status`, `list_peers`, `read_peer`, and `peer_diagnostics` reuse the
same runtime-owned discovery and peer diagnostics surfaces as
`GET /discovery/status`, `GET /peers`, `GET /peers/{peerId}`, and
`GET /diagnostics/peers`, including additive `includeStale` filtering on the
peer list/detail/diagnostics reads, so MCP hosts can inspect LAN discovery
state, bounded peer registry entries, and peer guardrail/network posture data
without inventing MCP-only peer contracts.
`list_codex_sessions`, `discover_codex_sessions`, `list_cursor_sessions`,
`discover_cursor_sessions`, `list_kiro_sessions`, `discover_kiro_sessions`,
`list_kilo_sessions`, `discover_kilo_sessions`, `list_auggie_sessions`,
`discover_auggie_sessions`, `list_opencode_sessions`, and
`discover_opencode_sessions` reuse the same runtime-owned native-session
inspection/import seams as the existing
`GET /{provider}/sessions` and `POST /{provider}/sessions/discover` routes, so
MCP hosts can inventory or import runtime-local native sessions for supported
CLI providers without shelling out to a second discovery protocol.
`providers_config` reuses the same provider topology/read-model surface as
`GET /providers/config`, so MCP hosts can inspect configured backends,
instance-level runtime/tooling/continuity summaries, model-catalog snapshots,
and execution-strategy catalog metadata without joining multiple routes first.
For agent targets, the same surface now also includes bounded latest-session
activity/evidence summaries when the runtime already knows recent remote
tool/service or work-product state for that exact target.
`provider_tools` reuses the same provider-tooling inspection surface as
`GET /providers/{provider}/tools`, so MCP hosts can inspect runtime-local,
provider-native, or agent/API-discovered tool ownership without needing a
parallel MCP-only contract, including additive `scope`, `sessionId`, and
`sessionKey` arguments for session-effective agent tool inspection.
`provider_models` reuses the same provider-model catalog surface as
`GET /providers/{provider}/models`, including additive `instance` selection and
bounded `forceRefresh` semantics, so MCP hosts can inspect per-target model
availability and discovery warnings without shelling out to the HTTP API.
`providers_models` reuses the same aggregate configured-provider catalog
surface as `GET /providers/models`, including bounded `forceRefresh`
semantics, so MCP hosts can inspect all configured provider families in one
call without fanning out per-provider reads.
`provider_advanced_models` reuses the same advanced per-target model-catalog
surface as `GET /providers/{provider}/models/advanced`, including additive
`instance` selection and bounded `forceRefresh` semantics, so MCP hosts can
inspect richer model-resolution metadata without needing a separate MCP-only
catalog contract.
`read_session` reuses the same runtime-owned session detail surface as
`GET /sessions/{id}`, so MCP hosts can inspect the additive session
provider-target, strategy, inspection, and wakeup metadata without bypassing
the existing session read contract.
`cancel_session` and `resume_session` reuse the same runtime-owned session
lifecycle seams as `POST /sessions/{id}/cancel` and `POST /sessions/{id}/resume`,
so MCP hosts can stop an in-flight turn or re-attach an inactive runtime
session without inventing MCP-only lifecycle verbs.
`session_history` and `session_lineage` reuse the same runtime-owned session
history and branch-lineage surfaces as `GET /sessions/{id}/history` and
`GET /sessions/{id}/lineage`, so MCP hosts can inspect transcript metadata,
provider-target context, and branch ancestry/descendant state without
inventing a second session-inspection contract.
`list_wakeups` and `read_wakeup` reuse the same runtime-owned wakeup read
surfaces as `GET /wakeups` and `GET /wakeups/{id}`, including additive
`status` / `sessionId` filters on the list tool, so MCP hosts can inspect the
scheduled-wakeup backlog without inventing a second scheduling contract.
`create_wakeup`, `cancel_wakeup`, and `trigger_wakeup` reuse the same
runtime-owned wakeup mutation seams as `POST /wakeups`,
`POST /wakeups/{id}/cancel`, and `POST /wakeups/{id}/trigger`, so MCP hosts can
schedule, cancel, and manually fire wakeups without inventing an MCP-only
wakeup lifecycle.
`read_browser_session` reuses the same runtime-owned browser session detail
surface as `GET /browser/sessions/{id}`, so MCP hosts can inspect one browser
session's current pages, bindings, and cleanup paths without fanning out from
the browser session list.
`list_sessions` and `observe_session` also reuse the same additive session
`providerTarget` read model exposed by the direct HTTP session/history/observe
surfaces, so MCP hosts can inspect backend continuity/tooling semantics without
joining `/providers/config`.

Example `tools/call` request:

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "observe_session",
    "arguments": {
      "sessionId": "session-123"
    }
  }
}
```

Successful tool calls return short human `content` plus machine-readable
`structuredContent`. Session and delivery mutations route into the same runtime
contracts already exposed over direct HTTP. `init_workspace` and
`update_workspace` remain preview by default unless callers explicitly request
`apply: true`.

For repo-local stdio hosts, start:

```text
node build/runtime/bin/mcp.js
```

Operational notes:

- `node build/runtime/bin/mcp.js` is a repo-local helper, not a published npm `bin`
- start the primary `cats-runtime` before launching the stdio MCP helper
- prefer direct `POST /mcp` when the host can use HTTP JSON-RPC
- the helper resolves its target from `CATS_RUNTIME_MCP_PROXY_URL`, or from
  `CATS_RUNTIME_HOST` / `CATS_RUNTIME_PORT` when no explicit proxy URL is set
- if `CATS_RUNTIME_API_KEY` is configured, the helper forwards the same bearer
  token to the primary runtime
- the helper applies a conservative upstream timeout by default; set
  `CATS_RUNTIME_MCP_PROXY_TIMEOUT_MS` to override it, and timeout failures now
  surface as `reason: "upstream_timeout"` instead of generic unavailability
- `node build/runtime/bin/mcp.js --inspect-proxy` resolves the current proxy target,
  runs a local `ping` preflight against the primary runtime, emits JSON to
  stdout, and exits without starting the stdio MCP server

### Health

```text
GET /health
```

Example response:

```json
{
  "service": "cats-runtime",
  "status": "ok",
  "summary": "Runtime is ready to accept requests.",
  "timestamp": "2026-03-11T12:34:56.000Z",
  "version": "<package-version>",
  "contract": {
    "startup": 1,
    "diagnostics": 1,
    "supportedModes": ["standalone", "app-managed"],
    "readinessPath": "/health",
    "lifecycleEvents": [
      "runtime.ready",
      "runtime.startup_error",
      "runtime.stopping",
      "runtime.stopped"
    ],
    "shutdownSignals": ["SIGINT", "SIGTERM"],
    "shutdownReasons": ["sigint", "sigterm", "stdin_closed", "keyboard"],
    "endpoints": {
      "health": "/health",
      "runtime": "/diagnostics/runtime",
      "providers": "/diagnostics/providers",
      "summary": "/diagnostics/health"
    }
  },
  "readiness": {
    "endpoint": "/health",
    "authoritative": true,
    "readySignal": "http",
    "phase": "ready",
    "ready": true
  },
  "startup": {
    "contractVersion": 1,
    "mode": "standalone",
    "phase": "ready",
    "readySignal": "http",
    "ready": true,
    "bootstrapRequired": false,
    "pid": 12345,
    "startedAt": "2026-03-19T12:34:00.000Z",
    "address": {
      "host": "127.0.0.1",
      "port": 3110,
      "healthUrl": "http://127.0.0.1:3110/health"
    }
  },
  "shutdown": {
    "signals": ["SIGINT", "SIGTERM"],
    "reasons": ["sigint", "sigterm", "stdin_closed", "keyboard"],
    "stdinCloseEnabled": false
  }
}
```

`readiness.ready` is the authoritative startup result for both standalone and
app-managed modes. Hosts should not infer readiness from process creation
alone. `startup.phase` is one of `starting`, `ready`, `stopping`, or `stopped`.
`status` is `ok`, `degraded`, or `unavailable` and reflects the current
runtime phase truthfully, while `shutdown.stdinCloseEnabled` tells packaged or
host-managed callers whether closing child stdin is part of the supported
shutdown contract.

Compatibility note: older consumers may have treated top-level `/health`
`status` as effectively always `ok` once the process existed. That is no longer
safe. `status` is now phase-aware (`starting` / `stopping` => `degraded`;
`stopped` => `unavailable`). Use `readiness.ready` as the authoritative
machine-readable readiness bit, and use `startup.phase` when the caller needs
lifecycle-aware supervision or UI state.

`startup.bootstrapRequired` indicates whether the runtime is in bootstrap mode.
When `true`, the runtime needs provider setup before normal operation. Session
and execution routes return `409` with `{"error": "runtime_bootstrap_required"}`
until bootstrap completes.

### Bootstrap Mode

The runtime enters bootstrap mode when:

- No valid `providers.yaml` exists at the resolved config path
- The config file exists but cannot be parsed
- The operator passes `--bootstrap` on the command line

In bootstrap mode:

- `GET /` serves the provider setup page instead of the dashboard
- `GET /setup` always serves the provider setup page regardless of mode
- `GET /dashboard` always serves the dashboard regardless of mode
- `GET /playground` remains available
- Session, message, and execution routes return `409 Conflict`

### Provider Setup

The connected Runtime owns provider intent. The active config defaults to
`~/.cats/runtime/config/providers.yaml`, under the root selected by
`CATS_RUNTIME_DIR`. The complete example is reference material, not a default
selection. Valid empty config is idle mode; missing or invalid config requires
selection/repair without launching provider work.

| Route | Contract |
|-------|----------|
| `GET /setup-state` | Read static choices, active selection, repair guidance, revision-scoped scans and per-target observation history; no probes |
| `PUT /setup-selection` | Save and activate `{expectedRevision, targets}` without requiring detection |
| `POST /setup-selection/reload` | Validate and activate hand-edited YAML with `{expectedRevision}` |
| `POST /setup-scan` | Start a scan of selected targets or an explicit selected subset; returns `202` |
| `POST /setup-operations` | Admit host work with `{expectedRevision, target, operationId?}`; returns `{operationId}` |
| `DELETE /setup-operations/:operationId` | Release a completed host operation; returns `204` |

OpenClaw selection targets accept an optional write-only `authToken` with an `endpoint`
patch, or on its own: a non-empty string replaces the locally saved Gateway token, omission
preserves it, and `null` explicitly clears it (including inherited values). Runtime persists
`auth_token` in the private, atomically replaced provider configuration and applies the
change live. POSIX files use mode `0600`. Environment-based authentication takes precedence
and is not editable through this patch; externally configured auth headers/passwords also
remain managed outside the form. Changing the Gateway URL origin requires explicitly
replacing or clearing the saved token, and managed authentication cannot follow an edited
origin. Selection/read models never return the value. `GET /setup-state` connection entries
advertise `tokenConfigured` and `tokenEditable` booleans; hosts must require the latter's
presence before accepting credential edits, rather than guessing support from a version.

Hosts may supply a UUID `operationId` before admission so a lost response can
still be released. Repeating admission for the same active ID/target is
idempotent; reusing it for another target or after release returns a conflict.
Release is idempotent and also rejects a delayed admission arriving afterward.
Hosts retry unsuccessful releases and wait for non-cancellable helpers before
restarting Runtime; receipts belong to the running Runtime process.

All setup APIs require the configured Runtime bearer token, including during
bootstrap. The setup page exposes an API key input without persisting it.

Selection uses exact tuples, for example:

```json
{"expectedRevision":"missing","targets":[{"provider":"codex","backend":"cli","instance":"native"}]}
```

An empty `targets` array is valid. Built-in templates cover native CLI targets,
Devin ACP, local Ollama and OpenClaw. Existing custom/API/advanced targets retain
their settings and comments; a new custom target supplies a `configuration`
object. Credential references remain in YAML. Selecting an unavailable provider
is allowed and does not implicitly select other backends or instances.

`GET /setup-state` includes:

- `selection`: `state` (`missing|invalid|empty|selected`), opaque `revision`,
  exact `targets`, `diskChanged`, and `error`. `nativeSetupTargets` is the
  subset eligible for bundled local installers; remote/WSL/Docker targets do
  not become installer candidates merely because their instance is named native.
- `universe`: static provider templates with tuple identity, family label,
  binary name and installer metadata. Reading it never detects providers.
- `state`: workflow status and timestamps; scan metadata is an observation,
  never a source of selected targets.
- `scan` and `manualScan`: matching-revision observations or null. Each entry
  has provider/backend/instance, command/auth availability, install metadata
  and remediation. Non-CLI targets do not require CLI installation.
- `observations`: latest completed evidence per exact target, with the scan-entry
  fields plus `observedAt`, `scanType`, and `configurationStatus`
  (`unchanged|changed|not_selected`). The original time and result survive
  unrelated selection edits and Runtime restart. `available` describes the
  recorded result, not current execution readiness; changed/unselected history
  is excluded from active readiness and remediation. New targets may have no
  record. Matching uses a private command/runtime/endpoint configuration digest,
  including referenced endpoint environment values; no digest or raw secrets
  are returned. Reading history performs no provider work.
- `repair`: `selection_required|scan_required|attention_required|ready`,
  `providersReady`, `providersNeedingAttention`, preferred scan and actions.
  `observationCoverage` reports selected `observedCount`, `notDetectedCount`,
  and `configurationChangedCount`. Ready/attention lists use matching retained
  observations; `preferredScan` counts describe only that scan snapshot.
  Diagnostic reports use this same retained coverage: missing or changed targets
  produce `setup_detection_required`; a subset scan cannot imply all selected
  providers are unavailable.
- `diagnostics.latestReport`: the retained diagnostic report summary, if any.

Saves validate the whole candidate before atomic replacement. Stale editors,
external disk changes, and changes to a target with active work return `409`.
Invalid candidates return `400` without replacing the active configuration.
A reload uses the same activation and admission checks. Watchers/caches and
background work are reconciled; historical sessions remain on disk.
Save and reload responses also include the projected `observations` and `state`,
so the editor can preserve results immediately without starting another scan.

`POST /setup-scan` accepts `{manual:true, targets:[...], expectedRevision?, includeConnections?:boolean}`; omitted targets mean
the active selected set. Manual refresh changes freshness, never scope. Missing
selection returns `409`; an unselected target returns `400`. Identical running
scans coalesce; different scopes/modes/connection policies conflict. The response
includes `scanId`; poll `GET /setup-state` for that same `state.scanId`, with
`scanCompleted`/`scanTotal` progress, until `state.status` leaves `scanning`.
A supplied stale revision returns `409` before coalescing or probing. A revision change discards obsolete in-flight
results, while completed per-target history remains available. A subset scan
updates only that subset's historical observations and times.
Routine CLI detection remains passive. `includeConnections:true` explicitly checks
selected Ollama (`/api/tags`, without loading a model) and OpenClaw (WebSocket
health/auth handshake) endpoints. Connection observations report `connected` or
`failed`; passive scans never erase a retained connection observation. Local
Ollama command lookup and endpoint connection remain separate evidence.
`POST /setup-apply` has been removed.

`GET /setup-state.connections` exposes safe editable endpoint URLs for configured
Ollama/OpenClaw targets. Environment-owned endpoints and URLs with private fields
are read-only and their values are withheld. A selection entry may include
`endpoint` to patch only its endpoint, retaining authentication and other instance
settings. Ollama accepts HTTP(S); OpenClaw accepts WS(S). Embedded credentials,
query strings and fragments are rejected. Detection failures never echo secret
URL/authentication values.

MCP hosts use `setup_state`, `save_provider_selection`, and `run_setup_scan`
with these same contracts. The former `apply_setup_config` tool is removed.
Host installers must hold an operation admission until completion, including
failure cleanup. Non-cancellable CLI/agent model discovery also holds admission;
cancellable HTTP model discovery is aborted on activation.

Setup observations persist under `<dataDir>/setup/` in `setup-state.json`,
`provider-scan.json`, `provider-manual-scan.json`, and `provider-observations.json`.
Setup JSON files are written with owner-only permissions on POSIX systems.
History writes are best effort and cannot prevent selection activation; a failed
write retains observations in memory for that process. None overrides YAML intent.

### Setup Diagnostic Report

```text
POST /diagnostics/setup-report
GET  /diagnostics/setup-report
GET  /diagnostics/setup-report/latest
GET  /diagnostics/setup-report/:artifactId
```

These routes expose the first runtime-owned setup diagnostic report slice. They
are additive operator/debug surfaces and do not replace compatibility evidence
bundles or bootstrap scan snapshots.

`POST /diagnostics/setup-report` writes a redacted JSON report under
`<dataDir>/diagnostics/` and returns:

- `status: "generated"`
- `artifactPath` — absolute path to the persisted report on the local machine
- `report` — the same redacted JSON payload that was written to disk
  - `report.summary.headline` — concise operator-facing status text
  - `report.summary.highlights` — top warning/error messages, bounded for quick review

Request options:

- body: `{"refreshScan": true}` or query `?refresh=1`
  - when set, the runtime first triggers an explicit shared setup scan through
    the bootstrap service and then embeds the refreshed snapshot into the report

The non-server `--diagnose-setup` and `--read-setup-diagnostic-report`
entrypoints now reuse the same report payload to emit a concise stderr summary
that includes the report headline plus any shared repair-summary / next-action
guidance when that repair model is available.

The report currently includes:

- runtime/platform facts such as Node version, platform, arch, and resolved
  runtime paths
- config inspection (`configPath`, parse status, usable target count)
- listener port status
- WSL/Docker discovery posture summary
- git availability summary
- shared bootstrap/setup state:
  - provider universe summary
  - configured provider/target counts
  - latest setup scan and latest manual scan snapshots
  - `report.setup.repair` — the same shared runtime-owned repair summary used by
    `GET /setup-state`, including `preferredScan`, `providersReadyToApply`,
    `providersNeedingAttention`, `nextAction`, and ordered `actions`
- references to the compatibility evidence directory and shared setup scan paths
- bounded `report.references.compatibilityEvidenceArtifacts[]` metadata for the
  latest retained CLI compatibility evidence (`artifactId`, provider/instance,
  classification, summary, parser/profile, and relativePath only)
- bounded `report.references.providerEvolutionArtifacts[]` metadata for the
  latest retained provider-evolution artifacts (`artifactId`, provider/instance,
  parser/profile, transport, optional runtimeMode, relativePath, and bounded
  review summary only)
- a normalized issue list with stable `code` plus `info` / `warning` / `error`
  severity

The persisted artifact is redacted for sharing by default:

- home-directory path segments are normalized
- secret-looking values and bearer tokens are redacted
- environment-variable values are reduced to safe summaries or omitted

`GET /diagnostics/setup-report/latest` returns the latest persisted report plus
its `artifactPath`, or `404 {"error":"setup_diagnostic_report_not_found"}`
when no setup report has been generated yet.

`GET /diagnostics/setup-report` returns a bounded newest-first list of retained
report summaries:

- `artifacts[]`
  - `artifactId`
  - `artifactPath`
  - `generatedAt`
  - `summary.status`
  - `summary.issueCounts`
  - `summary.headline`
  - `summary.highlights`

Use `?limit=<n>` to narrow the bounded list without changing the retention
policy on disk.

`GET /diagnostics/setup-report/:artifactId` returns the retained report for a
specific `artifactId` from the list or latest payloads, or the same
`404 {"error":"setup_diagnostic_report_not_found"}` when that artifact is no
longer retained.

### Runtime Diagnostics

```text
GET /diagnostics/health
GET /diagnostics/runtime
GET /diagnostics/providers
POST /diagnostics/providers/reprobe
GET /diagnostics/providers/evolution
GET /diagnostics/providers/evolution/:artifactId
POST /diagnostics/providers/evolution/:artifactId/review
GET /diagnostics/providers/evidence
GET /diagnostics/providers/evidence/:artifactId
```

`GET /diagnostics/health` is the machine-readable aggregate for packaged hosts,
desktop shells, and the embedded dashboard. It combines:

- runtime readiness and startup/shutdown contract metadata
- compact retained-worktree backlog summary metadata so hosts can see retained,
  expired, and auto-clean follow-through counts without polling the full
  runtime maintenance snapshot
- compact browser aggregate summary metadata so hosts can see preview backlog
  and cleanup-candidate counts without calling `/browser/summary`
- compact browser-driver catalog metadata so hosts can see runtime preview
  driver availability/capability posture without calling `/browser/drivers`
- compact pool summary metadata so hosts can see active/busy/idle session
  counts plus backend coverage without polling `/pool/status`
- compact management-operation backlog summary metadata so hosts can see
  retained `polling` / `completed` / `failed` operation counts without polling
  `GET /management/diagnostics`
- compact management-adapter catalog metadata so hosts can see configured
  domain coverage and transport posture without calling
  `GET /management/diagnostics`
- compact setup-report summary metadata so hosts can see bootstrap mode plus the
  latest retained setup diagnostic headline/highlights without separately
  fetching `GET /setup-state`
- compact background-discovery summary metadata so hosts can see WSL/Docker
  discovery policy/state and jump to `GET /discovery/status` without a second
  stitched diagnostics call
- compact runtime-skill catalog summary metadata so hosts can see whether the
  runtime skill library loaded and how many packages are currently available
- compact runtime-tooling summary metadata so hosts can see the standard and
  extended local-tool profile counts, mutating/read-only-compatible totals, and
  broad domain breakdowns without calling any session-scoped tool surface
- compact runtime-delivery summary metadata so hosts can see how many
  read-only vs mutating delivery actions are available without calling a
  delivery route
- compact runtime execution-strategy summary metadata so hosts can distinguish
  implemented strategy families from compatibility-fallback-only hints
- compact ACP coexistence summary metadata so hosts can distinguish the
  client-to-runtime ACP facade (`POST /acp` plus stdio carriers) from
  provider-side `agent/acp` targets without separately stitching together ACP
  docs and provider diagnostics
- a light provider-health summary over each provider's default target, suitable
  for polling and compatibility-aware setup UX
- per-provider default target highlights so hosts do not need to stitch
  `/health` and `/diagnostics/providers` together themselves
- aggregate status semantics where partial provider outages are reported as
  `degraded`; `unavailable` is reserved for runtime outages or cases where
  every default provider target is unavailable

`GET /diagnostics/health?force=1` refreshes cached CLI compatibility assessments
for default targets before recomputing the aggregate summary. `true` and
`refresh` are accepted aliases for `1`. This health-only refresh intentionally
uses the lightweight compatibility path: it reruns provider command probes, but
it skips install/path/npm persistence checks and does not hydrate retained
artifact summaries.

`GET /diagnostics/runtime` returns the frozen startup contract that hosts should
integrate against:

- startup contract version
- diagnostics contract version
- supported startup modes
- authoritative readiness path
- lifecycle event names
- supported shutdown signals/reasons
- listener and local-state path resolution, including the compatibility
  evidence directory
- current aggregate browser state under `runtime.browser`, reusing the same
  browser summary model as `GET /browser/summary` with the maintenance TTL
  applied to cleanup-candidate counts
- runtime browser-driver metadata under `runtime.browserDrivers`, including the
  registered driver descriptors and a bounded capability summary
- runtime pool metadata under `runtime.pool`, reusing the same aggregated
  backend read model as `GET /pool/status`
- runtime maintenance snapshots under `runtime.maintenance`, including:
  - `worktrees`: orphan-sweep results plus bounded current retained-worktree
    summaries (counts, policy/reason-code breakdown, sampled session ids) and
    retained-session TTL diagnostics from the last sweep
  - `browser`: browser cleanup policy plus the last sweep result, including
    background closed-session maintenance and explicit idle-ready cleanup support
- runtime-wide `wakeups` diagnostics, including:
  - `summary`: aggregate wakeup counts/status for polling and dashboards
  - `timer`: whether the due-wakeup loop is active plus bounded processing limits
  - `retention`: retained terminal-history limits
  - `samples`: bounded operator-facing `due[]` and `failed[]` request samples
    including request id, session id, schedule timestamp, recurrence flag, and
    the last failure text when available
- runtime execution-strategy catalog metadata under `runtime.executionStrategies`
  including:
  - `summary`: supported-family counts, fallback-only counts, compatibility
    default, and runtime-hosted backend scope
  - `strategies`: per-family availability, execution model, bounded accepted
    `strategyContext` keys plus machine-readable `requestSupport` and
    `contextSchema` metadata, guardrail support, and emitted strategy events
- runtime ACP coexistence metadata under `runtime.acp`, including:
  - `clientToRuntime.http`: the bounded `/acp` HTTP carrier, its NDJSON prompt
    transport requirement, and the currently advertised ACP methods
  - `clientToRuntime.stdio`: the stdio carrier entrypoints, default proxy mode,
    the direct runtime `--serve-runtime` mode, and the proxy preflight
    `--inspect-proxy` entrypoint
  - `clientToRuntime.routingSupport`: the runtime-specific
    `_meta.catsRuntime.routing` prompt-turn hint path that lets ACP clients ask
    the runtime to route work onward to the separate peer/A2A layer without
    turning peer execution into a new ACP carrier, including whether peer mode
    is currently available on this runtime and the fact that it remains
    policy-gated
  - `runtimeToProvider`: the fact that provider-facing ACP remains a separate
    `agent/acp` transport surfaced through provider diagnostics rather than a
    second runtime-facing provider catalog
  - `runtimeToPeer`: the fact that peer routing remains a separate A2A/runtime-
    to-runtime layer surfaced through `GET /diagnostics/peers` plus the
    dedicated `POST /peer/executions` route instead of becoming part of the
    client-facing ACP facade
- runtime background-discovery metadata under `runtime.discovery`, including:
  - `statusPath`: the canonical `GET /discovery/status` route
  - `wsl`: the same bounded WSL policy/state snapshot used by the dedicated
    discovery route
  - `docker`: the same bounded Docker discovery policy/state snapshot used by
    the dedicated discovery route
- runtime management backlog metadata under `runtime.management.operations`,
  including retained `polling` / `completed` / `failed` counts plus
  `oldestStartedAt` / `latestUpdatedAt`
- runtime management adapter metadata under `runtime.management.adapters`,
  including configured defaults, registered adapter/domain/action coverage, and
  transport counts
- runtime setup diagnostics metadata under `runtime.setup`, including
  `bootstrapRequired` plus the latest retained setup-report headline,
  highlights, and issue counts when a setup diagnostic artifact exists
- runtime skill catalog metadata under `runtime.skills`, including the resolved
  root path, loaded/empty/missing state, a compact `catalogFingerprint`,
  package counts by family/package kind, delivery-hint totals, additive cache
  counts for loaded catalog roots/packages, and the discovery-guard truth
  (`maxDepth`, `symbolicLinksAllowed`)
- runtime tooling metadata under `runtime.tools`, including bounded
  `standard`, `extended`, and `read_only` profile summaries with total-tool,
  mutating-tool, read-only-compatible, and broad domain counts
- runtime delivery metadata under `runtime.delivery`, including the bounded
  action catalog, preview-default/approval posture, capability keys, and
  preview-surface kinds
- full `metering` state:
  - `summary`: aggregate status/counts
  - `usage`: totals plus `byProviderInstance` / `bySession`; each aggregate
    also keeps the latest provider-reported `quota` snapshot when one was
    observed (totals do not, because quota is per provider account)
  - `incidents`: recent incident evidence plus active provider-instance guardrails
  - `guardrails`: configured thresholds/cooldowns plus currently active outcomes

`GET /diagnostics/providers` returns the runtime-owned provider availability
surface for hosts and dashboards.

Provider diagnostics and `GET /diagnostics/health` discard an in-flight result
when the provider selection changes. Passive (`light`) reads retry once using
the current selection and its cache. If selection changes again, the request
returns HTTP 409 with `code: provider_selection_changed`; callers may read again.
Explicit `live` probes return the same conflict without automatically repeating
provider work. These expected conflicts do not log an internal-error stack, and
unrelated failures retain their normal error handling.

The response includes:

- a truthful but operator-grade diagnostics payload; the current route still
  hydrates setup, compatibility, metering, config-inspection, and retained
  latest-artifact detail when present
- the existing 5-minute in-memory compatibility cache only covers CLI
  assessment reuse; the full diagnostics payload assembly path itself is not
  yet a general selector-hot-path cache
- additive target filters such as `provider`, `backend`, `instance`, and
  `defaultOnly=true` are the current way to bound work on this route
- additive `scope=availability` now exposes a narrower selector-oriented read
  model that preserves cheap top-level `probe` and `summary`, keeps the same
  query filtering semantics, disables retained-artifact hydration, and strips
  per-target operator-grade fields down to `provider`, `backend`, `instance`,
  `defaultTarget`, and `availability`
- the active probe mode (`light` or `live`)
- optional forced-refresh semantics for cached CLI compatibility assessments
- aggregate summary status and counts
- per-target `availability.status` (`ok`, `degraded`, `unavailable`)
- per-target `availability.attentionCodes` for machine-readable degraded/failure
  routing
  - these are route-level diagnostics codes across the full target health view,
    so they may include setup/runtime checks beyond the compatibility engine
- per-target CLI `setup` summaries with machine-readable:
  - install metadata (`installerId`, method, platform, command, docs/hints)
  - install prerequisites (`bash`, `curl`, `node`, `npm`) for the target
    execution environment
  - command resolution status (`ready`, `missing_install`, `missing_path`,
    `misconfigured_command`, `probe_failed`)
  - shell PATH persistence status for runtime-owned `.local/bin` /
    `.npm-global/bin` layouts
  - npm prefix status for npm-global providers when the runtime has an expected
    baseline
  - auth status (`not_required`, `missing`, `unknown`)
  - version status (`ready`, `unsupported`, `unknown`)
  - additive `remediation` steps that hosts can surface directly
- per-target CLI `compatibility` summaries with:
  `classification`, `status`, `summary`, `checkedAt`, selected `profile`,
  version/runtime `fingerprint`, additive `warnings`, machine-readable
  `attentionCodes`, probe metadata (`mode`, `supportsLive`, `liveValidated`),
  cache metadata (`stale`, `ttlMs`, `ageMs`, `freshUntil`), and optional
  `evidence` artifact metadata
- per-target `reprobe` metadata describing whether `force=1` and `probe=live`
  are supported for that target
- provider-owned `config.activeConfig` metadata when the runtime can inspect a
  local provider config directly; the first slice reports Goose
  `~/.config/goose/config.yaml` state (`detected`, `partial`, `missing`,
  `invalid`) plus the inferred provider/model pair
- lightweight config/command/path checks
  - loopback-only Ollama local targets also run a bounded `GET /api/tags`
    reachability probe during `light` mode so localhost health does not stay
    artificially degraded when the runtime can cheaply verify the daemon
- sanitized env-variable presence metadata
- additive `config.tooling` summaries describing whether the target uses
  runtime-managed local tools, provider-native CLI tools, or provider-managed
  agent tooling; API/local targets include the default runtime tool profile
  before any per-session permission narrowing
- additive `config.apiRuntime` inspection metadata for API/local targets,
  including runtime-managed continuation strategy, provider-specific
  caching/warm-state posture, whether provider-native hosted tools are still
  deferred versus available only through runtime-local execution, and for
  Ollama targets a bounded `localModelLifecycle` summary describing the
  runtime-owned installed/running-model inspection seam
- additive `config.continuity` summaries describing whether the resolved
  target is `runtime_stateful`, `provider_native`, or `provider_managed`, plus
  bounded resume/fork/permission and remote-session affordance truth
- additive `config.agentRuntime` inspection metadata for agent targets,
  including adapter family, probe/model-discovery transport shape, bounded auth
  surface, resolved ACP profile identity/tier when applicable,
  provider-managed continuity, and runtime-visible capability flags
- additive `config.modelCatalog` summaries (`source`, `defaultModel`,
  `modelCount`, `statusCounts`, cache metadata when applicable, and warnings)
- additive `config.liveProbe` request/semantic metadata for API/local and
  agent targets; API/local targets include the semantic probe target, redacted
  request URL, auth application summary, and request header names, while agent
  targets now expose adapter-specific bounded truth such as OpenClaw gateway
  health snapshot counts or Agent SDK provider-registry/model visibility plus
  bounded session-lifecycle validation
- additive `config.toolCatalog` summary metadata for live agent probes when the
  resolved adapter exposes bounded remote tool discovery, including method,
  summary, tool/group counts, bounded group metadata, and any temporary load
  error
- additive `config.toolCatalogContext` metadata when live agent diagnostics are
  scoped to a specific runtime session, so hosts can see whether the current
  remote tool evidence came from provider-wide catalog discovery or
  session-effective inspection
- target-level diagnostics details for CLI, API/local, and agent backends

Agent targets now also include an additive `agent_runtime_contract` check. It
does not replace live health probes; it summarizes the static/runtime-owned
semantic contract that the current adapter exposes so dashboards and operators
can distinguish gateway-vs-bridge behavior, plus resolved ACP profile/tier
identity when applicable, even before a session is running.

`GET /diagnostics/providers?probe=live` enables live probes where the current
runtime backend supports them. For CLI targets this now validates the runtime
execution flags that `cats-runtime` actually uses when a family profile defines
a safe live probe; API/local targets with configured endpoints now also perform
bounded transport-native GET probes against provider model/catalog endpoints and
expose additive `config.liveProbe` metadata, including probe `target`,
`headerNames`, `authentication`, and additive HTTP classifications such as
`auth_required`, `auth_rejected`, `rate_limited`, `endpoint_not_found`,
`upstream_error`, and network/timeout outcomes. Agent-backed OpenClaw targets
now perform a real websocket handshake plus `health` RPC through the same
`AgentBackendManager` runtime options used for live execution instead of
reporting config-only validation, and surface additive `config.liveProbe`
snapshot fields such as advertised agent/channel/session counts. Agent SDK
bridge targets now use the same live diagnostics surface to validate
`GET /api/v1/providers` semantically, adding bounded checks for target-provider
listing, configured-model visibility, registry-declared streaming support, and
provider-registry tool metadata visibility before attempting a bounded
probe-session create/read/delete cycle, so operators can see whether the
bridge can actually honor both remote tool-catalog and basic session
lifecycle semantics.
The same provider registry plus probe-session summary now surfaces under
`config.liveProbe`, including `semanticStatus` and additive
`sessionLifecycle` fields (`createChecked`, `createStatus`, `readChecked`,
`readStatus`, `cleanupChecked`, `cleanupStatus`, and `probeModel`, plus
observed provider/model/status truth when the bridge returns it), plus
`toolCatalogVisible`, `toolCount`, and `toolGroupCount` for Agent SDK bridge
targets. Those same runtime-managed options also back OpenClaw `models.list`
and Agent SDK bridge provider-registry model loading, so live diagnostics and
`GET /providers/{provider}/models` can report runtime-derived model truth
instead of a config-only fallback when the remote target exposes model
discovery.
OpenAI and Anthropic probes use `GET /v1/models` against the resolved base URL,
Gemini/Google probes use `GET /v1beta/models`, and Ollama probes use
`GET /api/tags`.
When the resolved Ollama target is a loopback/local endpoint, the default
`probe=light` path also performs that single bounded `GET /api/tags` request so
host dashboards do not flag localhost Ollama as degraded solely because the
operator did not ask for a full live probe.
Successful HTTP reachability yields `endpoint_reachable`; network/timeout
failures yield `endpoint_probe_failed`, while reachable non-2xx responses add
semantic checks such as `endpoint_auth_required`, `endpoint_auth_rejected`,
`endpoint_rate_limited`, `endpoint_not_found`, or `endpoint_upstream_error`.
HTTP-backed live probes are bounded with a 5-second timeout so stalled remote
targets degrade into diagnostics findings instead of hanging the entire route.
Live remote/agent/local diagnostics now
also try to load the runtime-owned model catalog for that target, surfacing
machine-readable checks such as `model_catalog_loaded`,
`model_catalog_warning`, `configured_model_present`,
`configured_model_missing`, or `configured_model_fallback_only` when a target
only appears usable because runtime had to inject the configured model as a
fallback.
`force=1|true|refresh` can be combined with either probe mode to bypass the CLI
compatibility cache after a provider install or upgrade.

`POST /diagnostics/providers/reprobe` is the explicit host-facing equivalent of
that cache-bypass flow. It accepts a JSON body with optional:

- `provider`
- `backend`
- `instance`
- `sessionId`
- `sessionKey`
- `defaultOnly`
- `probe: "light" | "live"`

The route always forces a fresh compatibility assessment for the selected
targets, returns the same diagnostics payload shape as
`GET /diagnostics/providers`, and adds top-level
`reprobe.forceRefresh: true`. Invalid `backend`, `defaultOnly`, or `probe`
values return `400`.

`GET /diagnostics/providers` also accepts additive target filters:

- `provider`
- `backend=cli|api|local|agent`
- `instance`
- `sessionId`
- `sessionKey`
- `defaultOnly=true|false`
- `scope=full|availability`

These filters narrow the provider catalog before diagnostics run, so host tools
and orchestrators can inspect one target or one default-only subset without
re-filtering the full response client-side. The response now also includes:

- `query.hasFilters`
- `query.filters`

When `scope=availability` is selected, the route keeps the same top-level
`probe`, `summary`, `query`, and `readiness` metadata, but each provider entry
is reduced to:

- `provider`
- `backend`
- `instance`
- `defaultTarget`
- `availability`

That additive scope is intended for truthful selector hot paths. It omits
per-target `config`, `checks`, `setup`, `compatibility`, `metering`,
`compatibilityEvidence`, `providerEvolution`, and `reprobe`.

When `sessionId` or `sessionKey` is supplied, the diagnostics route upgrades
agent inspection from provider-only diagnostics to session-aware diagnostics.
`sessionId` auto-resolves the matching provider target from the runtime
registry, while `sessionKey` requires an explicit
`provider` + `backend` + `instance` target.

For adapters that support session-effective remote tool catalogs, such as
OpenClaw, the response then echoes:

- `query.filters.toolCatalogScope: "effective"`
- normalized `query.filters.sessionId` / `query.filters.sessionKey`
- `providers[].config.toolCatalog.method: "tools_effective"`
- `providers[].config.toolCatalogContext`

For adapters that do not support effective remote tool catalogs, such as the
current Agent SDK bridge, the response keeps the provider-wide tool catalog
(`providers[].config.toolCatalog.method: "providers_get"`) and instead adds
`providers[].config.sessionActivity` plus a `bridge_session_activity_visible`
check when the runtime session has already observed remote tool/service
activity. Session-aware agent diagnostics also project a bounded
`providers[].config.sessionEvidence` summary plus `session_evidence_visible`
when the shared runtime session inspection already has service, artifact,
preview-surface, or browser-session evidence for that target. This reuses the
same session inspection truth as `/sessions/{id}/observe` instead of inventing
a second work-product read model just for diagnostics. These activity/evidence
summaries now also carry freshness/provenance metadata such as `source`,
`observedAt`, and, for retained target-evidence entries, `retainedAt`, plus a
bounded `workspace` locator (`cwd`, optional `outputDir`, optional
`workspaceMode`) so operators can tell where the latest evidence came from.
When the runtime already has a bounded run summary, the same evidence payload
also preserves `latestRun.resultSummary`. Browser-backed evidence summaries now
also include bounded `browserSessions[].openPages[]` samples rather than only
page counts.

Even without `sessionId` / `sessionKey`, retained agent sessions can still
surface bounded `providers[].config.latestSessionActivity` /
`providers[].config.latestSessionEvidence` summaries plus
`latest_session_activity_visible` / `latest_session_evidence_visible` when the
runtime registry or retained target-evidence store already holds the most
recent known activity or work-product evidence for that target. Matching check
details now echo the same source/freshness metadata so operator logs do not
need to cross-reference `providers[].config` just to understand provenance.

Invalid `backend` values or malformed boolean filters such as
`defaultOnly=maybe` return `400` with a client-safe `error` string.

When a retained manual provider-evolution artifact exists for a target,
`GET /diagnostics/providers` also adds `providerEvolution.latestArtifact`.
This is a bounded read model over the latest retained artifact, not a new
probe route. The summary includes:

- `artifactId`
- `capturedAt`
- `probeProfile`
- `transport`
- optional `runtimeMode`
- optional `version`
- `execution` summary
- `capabilitySnapshot`
- optional `compare` counts against the latest matching baseline
- `review` classifications/highlights
- optional `reviewContext.references[]` for manually attached release-note /
  changelog / issue / announcement URLs
- `relativePath`

`GET /diagnostics/providers/evolution` exposes the retained provider-evolution
artifact family directly for host/operator workflows that need more than the
latest per-target summary. The route does not trigger a new probe; it only
lists already-captured artifacts. It accepts additive filters:

- `provider`
- `instance`
- `parserId`
- `probeProfile`
- `transport=cli|agent|api|unknown`
- `runtimeMode=native|wsl|docker`
- repeated `classification`
- `limit`

Each returned list entry is a bounded summary that includes the same fields as
`providerEvolution.latestArtifact`, plus `provider`, `instance`, and `parserId`
for operator filtering and UI rendering.

`GET /diagnostics/providers/evolution/:artifactId` re-reads one retained
provider-evolution artifact by id and returns the stored artifact plus its
`relativePath`. Unknown artifact ids return `404` with
`code: "provider_evolution_artifact_not_found"`.

`POST /diagnostics/providers/evolution/:artifactId/review` is the bounded
host-facing write-back route for retained provider-evolution artifacts. It does
not run a new probe; it only updates manual review metadata on an already
captured artifact. The JSON body accepts additive review fields:

- `classifications: Array<"baseline" | "stable" | "upgrade" | "regression" | "schema_change" | "semantic_drift_suspected">`
- `summary`
- `highlights`
- `references: Array<{ kind: "release_notes" | "changelog" | "issue" | "announcement" | "other"; url: string }>`

It also accepts optional identity filters so hosts can guard against updating
the wrong retained artifact in mixed-provider stores:

- `provider`
- `instance`
- `parserId`
- `probeProfile`
- `transport=cli|agent|api|unknown`
- `runtimeMode=native|wsl|docker`

At least one review field must be present. Successful responses return:

- `updated: true`
- `artifact`: the same bounded read model used by
  `providerEvolution.latestArtifact`

Unknown artifact ids return `404` with
`code: "provider_evolution_artifact_not_found"`. Invalid classifications,
transport/runtime filters, or malformed reference URLs return `400`.

When a retained CLI compatibility evidence bundle exists for a target,
`GET /diagnostics/providers` also adds `compatibilityEvidence.latestArtifact`.
This is a bounded read model over the latest retained degraded/failing
compatibility artifact, not a new re-probe route. The summary includes:

- `artifactId`
- `classification`
- `summary`
- `capturedAt`
- `parserId`
- `profileId`
- `relativePath`

The runtime owns retention for these retained artifact stores. Compatibility
evidence bundles and provider-evolution artifacts are automatically pruned to
the newest 50 entries per provider when new artifacts are written. The lighter
`GET /diagnostics/health` surface does not hydrate these latest-artifact
summaries; use `GET /diagnostics/providers` or `GET /providers/config` when the
retained artifact metadata itself is required. In other words, the runtime now
owns GC for these stores rather than depending on an external cleanup pass.

`GET /diagnostics/providers/evidence` exposes the retained compatibility
evidence family directly for host/operator workflows that need more than the
latest per-target summary. The route does not trigger a new probe; it only
lists already-captured redacted artifacts. It accepts additive filters:

- `provider`
- `instance`
- repeated `classification`
- `parserId`
- `profileId`
- `runtimeMode=native|wsl|docker`
- `limit`

`GET /diagnostics/providers/evidence/:artifactId` re-reads one retained
artifact by id and returns the stored redacted compatibility artifact plus its
`relativePath`. Unknown artifact ids return `404` with
`error: "compatibility_evidence_not_found"`.

`GET /diagnostics/providers` also includes additive per-target `metering`
snapshots. This is a read-only operator surface over the runtime-owned
metering service, not a second compatibility classifier. Each target now
includes:

- `metering.target`: resolved `provider`, `instance`, and `backend`
- `metering.summary`: bounded status/counts for recent incidents plus active
  guardrails (`status`, `incidents`, `activeGuardrails`, `activeCooldowns`,
  `activeBlocks`, `warningOnlyGuardrails`); `usageRecords` counts the usage
  observations recorded for that exact target
- `metering.usage`: the target's aggregate tokens, cost, latency, and
  confidence counts plus its latest provider-reported `quota` snapshot; absent
  until the target has recorded usage
- `metering.recentIncidents`: recent provider-target incidents such as
  `rate_limited`
- `metering.activeGuardrails`: currently active cooldown/block outcomes for the
  same target

This lets hosts distinguish setup/compatibility degradation from runtime-owned
quota or cooldown pressure without making a second diagnostics request.

`GET /diagnostics/health` now also includes a compact top-level `metering`
summary so hosts can poll one route for both provider readiness and
execution-guardrail state. It also includes a compact top-level `wakeups`
summary so hosts can inspect runtime-wide wakeup counts/status without a
separate `GET /wakeups` call, plus `runtime.executionStrategies` summary
metadata for runtime-hosted strategy-family readiness.

### App-Managed Lifecycle Events

When started with `--startup-mode app-managed --ready-output json`, the runtime
emits single-line JSON lifecycle events on stdout/stderr:

- `runtime.ready`: bind succeeded; use `healthUrl` and then `GET /health`
- `runtime.startup_error`: startup failed before readiness
- `runtime.stopping`: graceful shutdown started
- `runtime.stopped`: graceful shutdown finished

For portable host-controlled shutdown, close the child stdin stream. `SIGINT`
and `SIGTERM` are also handled where the host platform delivers them reliably.

### Browser

```text
GET /browser/drivers
GET /browser/summary
GET /browser/sessions
GET /browser/sessions/{id}
POST /browser/sessions
POST /browser/sessions/cleanup
POST /browser/sessions/{id}/pages
POST /browser/sessions/{id}/pages/{pageId}/navigate
POST /browser/sessions/{id}/close
```

These routes expose the first runtime-owned browser/preview substrate. The
first slice is intentionally lightweight:

- browser sessions/pages are runtime-owned records
- browser drivers are pluggable; the runtime always ships a persistent
  metadata-only `manual` driver and can optionally enable a real `playwright`
  driver through env configuration
- the `manual` driver does not launch or automate a real browser; it validates
  the contract while richer automated drivers reuse the same route/payload shape
- browser session/page state now persists under the runtime data dir so browser
  inspection and cleanup routes survive process restart for the current driver
- background runtime maintenance now expires closed browser sessions on a TTL
  instead of relying only on explicit operator cleanup
- page bindings may be direct (`url`/`path`) or may bind to an existing runtime
  session `service` / `artifact`

Playwright driver enablement is opt-in and requires an accessible Chromium-family
binary. Configure it with:

- `CATS_RUNTIME_BROWSER_PLAYWRIGHT_ENABLED=true`
- optional `CATS_RUNTIME_BROWSER_PLAYWRIGHT_EXECUTABLE_PATH`
- optional `CATS_RUNTIME_BROWSER_PLAYWRIGHT_CHANNEL`
- optional `CATS_RUNTIME_BROWSER_PLAYWRIGHT_HEADLESS`
- optional `CATS_RUNTIME_BROWSER_PLAYWRIGHT_ARGS`
- optional `CATS_RUNTIME_BROWSER_PLAYWRIGHT_NAVIGATION_TIMEOUT_MS`

Driver persistence remains machine-readable through `/browser/drivers`.
The built-in `manual` driver reports restart-persistent sessions, while
non-persistent drivers such as Playwright are recovered as `closed` after
runtime restart so the API does not pretend their remote browser process
survived.

Browser routes:

```text
GET  /browser/drivers
GET  /browser/summary
GET  /browser/sessions
GET  /browser/sessions/{id}
POST /browser/sessions
POST /browser/sessions/{id}/pages
POST /browser/sessions/{id}/pages/{pageId}/navigate
POST /browser/sessions/{id}/pages/{pageId}/close
POST /browser/sessions/{id}/close
POST /browser/sessions/cleanup
```

Create browser session example:

```json
{
  "driverId": "manual",
  "runtimeSessionId": "session-123",
  "label": "Preview Browser"
}
```

Create browser page from a runtime service example:

```json
{
  "binding": {
    "kind": "session_service",
    "serviceId": "preview"
  }
}
```

Create browser page from an artifact example:

```json
{
  "binding": {
    "kind": "session_artifact",
    "artifactId": "report"
  }
}
```

Navigate an existing browser page example:

```json
{
  "binding": {
    "kind": "session_service",
    "serviceId": "preview"
  },
  "label": "Updated Preview"
}
```

Close a single browser page example:

```bash
curl -X POST http://127.0.0.1:3110/browser/sessions/<browser-session-id>/pages/<browser-page-id>/close
```

Browser session responses include:

- `pages`: runtime-owned page records
- `inspection.driver`: machine-readable driver capability summary
- `inspection.previewSurfaces`: normalized `browser_page` surfaces aligned with
  existing session/delivery preview-surface contracts
- existing pages can be updated in place through
  `POST /browser/sessions/{id}/pages/{pageId}/navigate` instead of forcing a
  new browser-page record for every preview change
- closed pages remain in history but now truthfully degrade to
  `previewSurface.status: "blocked"` plus `renderHint: "none"`
- `GET /browser/summary`: aggregate session/page counts plus machine-readable
  cleanup candidates
- `POST /browser/sessions/cleanup`: explicit maintenance route for deleting
  closed browser sessions, or idle ready sessions whose known pages are all
  already closed, without waiting for background maintenance or capacity-pressure
  pruning

Browser maintenance state is also visible under `GET /diagnostics/runtime` as
`runtime.maintenance.browser`, so hosts can inspect the active TTL policy and
last sweep result without calling the browser routes directly.

`GET /browser/sessions` now also accepts optional `status=ready|closed`.

`GET /browser/summary` accepts the same `driverId`, `runtimeSessionId`, and
`status` filters as `GET /browser/sessions`, plus `olderThanMs` to preview
cleanup candidates. The response includes:

- `filters`: the applied browser-session filter block
- `sessions`: aggregate session counts (`total`, `ready`, `closed`)
- `pages`: aggregate page counts (`total`, `open`, `closed`)
- `attachedRuntimeSessionCount`: number of matching browser sessions still
  attached to a runtime session
- `drivers`: per-driver aggregate counts
- `cleanupCandidates`: explicit cleanup candidates for the requested status

`POST /browser/sessions/cleanup` accepts:

- `driverId`
- `runtimeSessionId`
- `olderThanMs`
- optional `status`
  - `closed` targets terminal browser sessions using the same TTL semantics as
    the background maintenance sweep
  - `ready` targets idle retained sessions whose recorded page set is non-empty
    and whose known pages are all already closed

The cleanup response is machine-readable and includes:

- `action: "cleanup_browser_sessions"`
- `filters`: resolved cleanup filters
- `matchedSessionCount` / `matchedPageCount`
- `removedSessionCount` / `removedPageCount`
- `removedSessionIds`
- `remainingSessionCount` / `remainingClosedSessionCount`

The first browser substrate is bounded. When the runtime reaches browser
session or per-session page capacity, create routes return `400` with a
machine-readable validation error instead of letting browser state grow
without limit.

### Workspace Substrate

```text
GET /workspace/substrate/profiles
POST /workspace/substrate/audit
POST /workspace/substrate/init
POST /workspace/substrate/update
```

These routes expose the runtime-owned workspace substrate service directly over
HTTP without adding product workflow policy.

`GET /workspace/substrate/profiles` returns the runtime-owned substrate profile
catalog so hosts can discover the supported profile ids and their default
enabled-agent / A2A posture without hardcoding that matrix.

Shared request fields:

- `workspacePath` (required)
- `profile`: `minimal`, `standard`, or `a2a-enabled`
- `enabledAgents`: bounded subset of `claude`, `codex`
- `includeA2A`: optional boolean
- `apply`: optional boolean
- `hints`: optional structured workspace metadata such as `projectType`,
  `purpose`, `background`, `technologyLabels`, and `documentationStyle`
- top-level `actorRole` / `approved` or nested `authorization` for apply-aware
  host context

Shared response fields:

- `operation`: `audit-workspace`, `init-workspace`, or `update-workspace`
- `status`: current substrate state such as `missing`, `partial`, `present`,
  `drifted`, or `conflicting`
- `contract`: explicit preview/apply mode plus `applyDecision`
- `authorization` / `approval`: runtime-owned apply gating metadata
- `findings`: per-file substrate findings
- `actions`: machine-readable write/update/review-copy plan
- `plan`: bounded changed/review-copy/pending-approval summary
- `summary`: compact finding/action counts

Behavioral boundaries:

- `audit-workspace` remains strictly read-only even when `apply: true` is sent.
- `init-workspace` and `update-workspace` default to preview.
- Conflicting files still use `write_sidecar` with `*.bootstrap` review copies
  instead of blind overwrite.
- These routes expose execution primitives only; approval UX and orchestration
  remain host-owned.

Init apply example:

```json
{
  "workspacePath": "C:/repo",
  "profile": "standard",
  "enabledAgents": ["codex"],
  "includeA2A": true,
  "apply": true,
  "actorRole": "boss_cat",
  "approved": true,
  "hints": {
    "projectType": "monorepo",
    "purpose": "Agent collaboration pilot"
  }
}
```

### Delivery

```text
POST /delivery/audit
POST /delivery/artifacts/publish
POST /delivery/repo/status
POST /delivery/repo/commit
POST /delivery/repo/push
```

These routes are runtime-owned executable delivery primitives. They execute or
inspect delivery actions, but they do not decide product-level delivery policy.

Shared response fields:

- `action`: normalized delivery action id
- `state`: `ready`, `blocked`, `unsupported`, `degraded`, or `completed`
- `contract`: explicit `preview` / `apply` mode plus `applyDecision`
- `authorization` / `approval`: approval-aware apply metadata for hosts
- `capabilities`: machine-readable artifact/repo/push/preview capability truth
- `blockedReasons`: structured blocking reasons
- `capabilityGaps`: structured degraded/unsupported gaps
- `warnings`: additive warnings
- `repo`: normalized repository inspection metadata
- `artifacts`: publication/export records when relevant
- `previewSurfaces`: normalized preview-capable surface metadata

Normalized preview surfaces now share one schema across delivery, session
inspection, and browser routes. `kind` may be `service`, `artifact`, or
`browser_page`; `source` may be one of the existing session/request/published
values or `browser_page`.

Mutating actions (`publish`, `commit`, `push`) default to preview. Send
`"apply": true` plus runtime-visible approval context such as
`"actorRole": "boss_cat"` when the host wants the runtime to perform the
mutation.

Delivery audit example:

```json
{
  "workspacePath": "C:/repo",
  "artifacts": [
    {
      "id": "report",
      "path": "artifacts/report.html",
      "mediaType": "text/html"
    }
  ],
  "services": [
    {
      "id": "preview",
      "name": "preview",
      "url": "http://127.0.0.1:4173"
    }
  ]
}
```

Commit preview example:

```json
{
  "workspacePath": "C:/repo",
  "repo": {
    "message": "feat: finalize runtime delivery contract"
  }
}
```

`create-commit` only stages files when the caller explicitly sends
`"repo": { "stageAll": true }`. Without that flag, apply uses only the
already-staged index.

When an approved `create-commit` targets a runtime-owned `worktree` session
whose HEAD is detached, the runtime creates a deterministic
`cats/runtime/<session-id>` local branch before committing. Callers may instead
provide `repo.branch`; an invalid name or an existing conflicting branch
blocks the action without committing. This makes the resulting commit directly
eligible for the existing push and review adapters. Discard/orphan cleanup
removes automatically named runtime delivery branches after detaching the
worktree; merge cleanup retains them as recoverable local refs.

Push apply example:

```json
{
  "workspacePath": "C:/repo",
  "apply": true,
  "actorRole": "boss_cat",
  "repo": {
    "remote": "origin",
    "branch": "main",
    "setUpstream": true
  }
}
```

### Management

```text
POST /management/review/audit
POST /management/review/open-pr
POST /management/review/inspect
POST /management/review/wait-checks
POST /management/deployment/audit
POST /management/deployment/create
POST /management/deployment/inspect
POST /management/deployment/logs
POST /management/operations/:operationId/resume
GET  /management/diagnostics
```

These routes are runtime-owned management adapter actions for non-session
control-plane tools such as GitHub CLI and Zeabur CLI. They do not model
management CLIs as session providers and are architecturally distinct from
session backends and delivery primitives.

Shared response fields:

- `domain`: `review` or `deployment`
- `action`: normalized management action id
- `state`: `ready`, `blocked`, `unsupported`, `degraded`, or `completed`
- `contract`: explicit `preview` / `apply` mode plus `applyDecision`
- `authorization`: product-neutral `actorClass` / `approvalRef` metadata
- `blockedReasons`: structured blocking reasons
- `capabilityGaps`: missing adapter capabilities
- `warnings`: non-blocking advisory information
- `outputs`: action-specific structured output
- `previewSurfaces`: reuses `RuntimePreviewSurface` for deployment URLs
- `operation`: for long-running actions, includes `operationId` and `status`

Authorization on mutating actions (`open_pull_request`, `create_deployment`)
requires `actorClass` or `approvalRef`. Read-only actions never require
authorization.

`wait_review_checks` uses bounded long-poll: the client provides
`target.timeoutMs` (max 120000, default 30000). If checks complete within the
timeout, the result includes `state: 'completed'`. Otherwise, the response
includes an `operation` with `status: 'polling'` and an `operationId` for
resumption via `POST /management/operations/:operationId/resume`.

`GET /management/diagnostics` returns adapter readiness/install/auth guidance
plus additive retained-operation diagnostics. It is separate from
`GET /diagnostics/providers` to avoid mixing management adapters with AI
provider-model diagnostics. Optional query parameters are:

- `domain`
- `workspacePath`

The response now also includes:

- `operations.summary`: retained counts for `polling`, `completed`, and
  `failed` operations plus `oldestStartedAt` / `latestUpdatedAt`
- `operations.recent`: bounded recent retained operations with
  `operationId`, `status`, timestamps, and any stored `domain` / `action` /
  `adapter` request context when available

Management adapter configuration lives in
`~/.cats/runtime/config/management.yaml`, separate from the resolved
`providers.yaml` config (default
`~/.cats/runtime/config/providers.yaml`).

### Skills

```text
GET /skills/catalog
```

This route exposes the standalone runtime-owned skill-library read model for
hosts that should not import internal runtime modules directly.

Optional query filters keep the host-facing read seam lightweight while still
supporting library lookups without importing runtime internals:

- `id`
- `family`
- `slug`
- `role`
- `packageKind`
- `capabilityTag`
- `productTag`
- `deliveryHint`
- `sortBy`
- `sortDirection`
- `offset`
- `limit`

Each filter accepts either repeated query params or comma-separated values. The
route applies OR semantics within the same filter and AND semantics across
different filters. `offset` must be an integer `>= 0`; `limit` must be an
integer `>= 1`.

The response shape is:

- `contract`: machine-readable catalog contract metadata
  - `version`: current catalog read contract version
  - `acceptedFilterEncodings`: currently `repeat` and `csv`
  - `filterSemantics`: `withinField: "or"` and `acrossFields: "and"`
  - `sorting`: accepted `sortBy` fields and `sortDirection` values
- `query`: machine-readable summary of the applied filters
  - `hasFilters`: whether the request applied any filter
  - `filters`: the non-empty filter arrays echoed back by the runtime
  - optional `sort`: the applied sort block when requested
- `count`: total number of discovered runtime-owned skill packages
- `pagination`: machine-readable paging metadata
  - `offset`: applied offset
  - `limit`: applied limit or `null`
  - `returned`: number of entries returned in `skills`
  - `hasMore`: whether additional matches remain after the current page
- `skills`: array of runtime catalog entries
- each skill entry includes stable read fields such as `id`, `slug`, `title`,
  `description`, `status`, `source`, `sourcePath`, `entryFile`, `fingerprint`,
  and `library`
- `library`: normalized runtime-owned metadata with `family`, `slug`, `role`,
  `packageKind`, `version`, `capabilityTags`, `productTags`,
  `deliveryHints`, and `recommendedCompanions`

Example response:

```json
{
  "contract": {
    "version": 1,
    "acceptedFilterEncodings": ["repeat", "csv"],
    "filterSemantics": {
      "withinField": "or",
      "acrossFields": "and"
    },
    "sorting": {
      "sortBy": ["id", "title", "family", "slug", "role"],
      "sortDirection": ["asc", "desc"]
    },
    "pagination": {
      "offset": {
        "minimum": 0
      },
      "limit": {
        "minimum": 1
      }
    }
  },
  "query": {
    "hasFilters": true,
    "filters": {
      "family": ["chat"],
      "slug": ["companion"]
    }
  },
  "count": 1,
  "pagination": {
    "offset": 0,
    "limit": null,
    "returned": 1,
    "hasMore": false
  },
  "skills": [
    {
      "id": "companion",
      "slug": "companion",
      "title": "Companion",
      "description": "Core companion chat behavior.",
      "status": "resolved",
      "source": "runtime_catalog",
      "sourcePath": "/repo/cats-runtime/runtime-skills/chat/companion",
      "entryFile": "/repo/cats-runtime/runtime-skills/chat/companion/SKILL.md",
      "fingerprint": "sha256...",
      "library": {
        "family": "chat",
        "slug": "companion",
        "role": "companion_core",
        "packageKind": "base",
        "version": "1.0.0",
        "capabilityTags": ["memory-continuity"],
        "productTags": ["cats"],
        "deliveryHints": ["filesystem", "instructions"],
        "recommendedCompanions": []
      }
    }
  ]
}
```

Invalid `family`, `packageKind`, or `deliveryHint` filters, plus malformed
`offset` / `limit` values, invalid `sortBy` / `sortDirection` values, or
`sortDirection` without `sortBy` return `400` with a client-safe `error`
string.
Unexpected catalog read failures return `500`.

### Sessions

```text
GET    /sessions
POST   /sessions
GET    /sessions/{id}
GET    /sessions/{id}/lineage
POST   /sessions/{id}/messages
POST   /sessions/{id}/close
POST   /sessions/{id}/cancel
POST   /sessions/{id}/reset
POST   /sessions/{id}/resume
POST   /sessions/{id}/fork
DELETE /sessions/{id}
GET    /sessions/{id}/history
GET    /sessions/{id}/observe
GET    /sessions/{id}/stream
```

### Wakeups

```text
GET  /wakeups
GET  /wakeups/{id}
POST /wakeups
POST /wakeups/{id}/cancel
POST /wakeups/{id}/trigger
```

Create example:

```json
{
  "reason": "wake boss cat for reopened chat",
  "target": {
    "kind": "session",
    "sessionId": "session-123"
  },
  "scheduleAt": "2026-03-23T12:00:00.000Z",
  "coalesceKey": "chat:room-123:boss",
  "metadata": {
    "chatId": "room-123",
    "participantId": "boss-cat"
  }
}
```

Wakeups remain intentionally lightweight even after the recurring-schedule
slice:

- `target.kind` currently supports only `session`
- the runtime stores requests durably and replays due scheduled wakeups after restart
- explicit `(target.sessionId, coalesceKey)` matches coalesce into one scheduled request
- exact unkeyed duplicates are rejected with `409`
- optional `recurrence` currently supports only UTC five-field cron expressions
  (`{ "kind": "cron", "expression": "*/5 * * * *", "timezone": "UTC" }`)
- recurring wakeups may omit `scheduleAt`; the runtime computes the first due
  time from the cron expression and automatically re-arms the request after
  manual or timer-driven triggers
- `POST /wakeups/{id}/trigger` may return a terminal `failed` request with
  `lastExecution.error` when the wake attempt could not resume or attach the
  target session
- runtime-wide wakeup state is also visible under `GET /diagnostics/runtime`
  (`runtime.wakeups`) and `GET /diagnostics/health` (`wakeups`)

Minimal create example:

```json
{
  "provider": "claude",
  "instance": "native",
  "cwd": "C:/repo",
  "model": "opus",
  "permissionMode": "skip"
}
```

Message example:

```json
{
  "message": "Summarize the current task."
}
```

Extended create example:

```json
{
  "provider": "openclaw",
  "instance": "agent/gateway",
  "cwd": "/workspace/repo",
  "sessionKey": "task-123",
  "reusePolicy": "prefer_existing",
  "instructions": "Focus on architecture risks first.",
  "context": {
    "source": "interactive",
    "taskId": "task-123",
    "workspace": {
      "cwd": "/workspace/repo",
      "repoRef": "main"
    }
  },
  "outputDir": "/workspace/out"
}
```

Skill-enabled create example:

```json
{
  "provider": "codex",
  "workspaceKind": "sandbox",
  "skills": {
    "profileId": "boss_web_room",
    "requestedSkills": ["companion", "repo-maintainer"],
    "context": {
      "catId": "cat-1",
      "roomMode": "direct_cat_chat",
      "transport": "web"
    }
  }
}
```

Worktree-backed create example:

```json
{
  "provider": "codex",
  "cwd": "C:/repo",
  "workspaceKind": "worktree",
  "workspaceAccess": "read_write"
}
```

Extended message example:

```json
{
  "message": "Draft the implementation plan.",
  "instructions": "Prefer concise bullet points.",
  "context": {
    "reason": "follow_up",
    "labels": ["planning"]
  },
  "outputDir": "/workspace/out"
}
```

Peer-routed message example:

```json
{
  "message": "Draft the implementation plan.",
  "routing": {
    "mode": "peer",
    "peerId": "lab-peer",
    "shareWorkspace": false
  }
}
```

Branching example:

```json
{
  "mode": "auto",
  "provider": "gemini",
  "instructions": "Child branch should focus on verification.",
  "context": {
    "labels": ["branch", "verification"]
  },
  "transplant": {
    "summary": "Parent branch already prepared the implementation diff.",
    "labels": ["handoff"]
  }
}
```

`POST /sessions/{id}/messages` supports:

- `Accept: text/event-stream`
- `Accept: application/x-ndjson`

Session responses also include `workspaceKey`, a normalized grouping key for
workspace-aware UIs. When a provider exposes multiple configured instances,
session payloads also include `providerInstanceId`. Windows-style paths are
case-folded in `workspaceKey` while `cwd` remains the original display path.
For worktree-backed sessions, `workspaceKey` resolves from the authoritative
source workspace instead of the transient worktree path. API-backed and
local-model sessions also include `providerBackend`. Session payloads now also
carry a canonical `workspace` block plus additive legacy `workspaceIsolation`
metadata when the runtime is tracking a source, sandbox, or worktree-backed
workspace surface. Session, history, and observe payloads now also include a
bounded runtime-owned `providerTarget` read model so hosts can inspect backend
semantics without joining against `/providers/config` first. It includes:

- resolved provider target identity (`provider`, `backend`, `instance`,
  `target`, `resolved`)
- target transport/model hints when the runtime owns them (`transport`, `model`)
- backend-neutral continuity truth (`continuity`)
- target-owned tooling/discoverability truth (`tooling`)
- additive `apiRuntime` inspection for API/local sessions when available
- additive `agentRuntime` inspection for agent-backed sessions when available

`providerTarget.tooling` is target-owned baseline capability truth, while
`inspection.tools` remains the session-scoped permission/profile read model for
API/local sessions. When present, `providerTarget.apiRuntime` mirrors the same
continuation/cache/provider-native-tool posture exposed on provider topology
surfaces, but scoped to the resolved session target. Branch-aware session
payloads now also include a
`branching` block:

Example `providerTarget` shape:

```json
{
  "providerTarget": {
    "provider": "codex",
    "backend": "api",
    "instance": "main",
    "target": "api/main",
    "resolved": true,
    "transport": "openai",
    "model": "gpt-5",
    "apiRuntime": {
      "family": "api_runtime",
      "transport": "openai"
    },
    "continuity": {
      "source": "runtime_stateful",
      "resume": true,
      "fork": true,
      "permissions": true,
      "sessionMcpServers": false,
      "providerManagedSessions": false,
      "sessionKey": false,
      "providerSessionState": true,
      "remoteCancel": false
    },
    "tooling": {
      "source": "runtime_local",
      "discoverable": true,
      "sessionScopedOverrides": true,
      "observability": {
        "catalog": "runtime_enumerated",
        "toolCallEvents": true,
        "runtimeServices": false
      }
    }
  }
}
```

Example `workspace` shape:

```json
{
  "workspace": {
    "kind": "worktree",
    "access": "read_write",
    "runtimeCwd": "C:/Users/example/.cats/runtime/sessions/worktrees/repo-deadbeef/session-123/packages/app",
    "sourceCwd": "C:/repo/packages/app",
    "worktree": {
      "id": "repo-session-123",
      "sourceRepoRoot": "C:/repo",
      "sourceHeadOid": "abc123",
      "sourceHeadRef": "main",
      "relativeCwd": "packages/app",
      "worktreePath": "C:/Users/example/.cats/runtime/sessions/worktrees/repo-deadbeef/session-123",
      "preparedAt": "2026-03-23T12:00:00.000Z"
    }
  }
}
```

Example `workspaceIsolation` shape:

```json
{
  "workspaceIsolation": {
    "mode": "worktree",
    "sourceCwd": "C:/repo",
    "worktree": {
      "id": "repo-session-123",
      "sourceRepoRoot": "C:/repo",
      "sourceHeadOid": "abc123",
      "sourceHeadRef": "main",
      "relativeCwd": "packages/app",
      "worktreePath": "C:/Users/example/.cats/runtime/sessions/worktrees/repo-deadbeef/session-123",
      "preparedAt": "2026-03-23T12:00:00.000Z"
    }
  }
}
```

```json
{
  "branching": {
    "capabilities": {
      "nativeFork": {
        "supported": true,
        "compatible": true,
        "available": true
      },
      "contextTransplant": {
        "supported": true
      }
    },
    "lineage": {
      "rootSessionId": "session-root",
      "parentSessionId": "session-parent",
      "branchMode": "context_transplant",
      "parentProvider": "codex",
      "childProvider": "gemini",
      "createdAt": "2026-03-21T17:00:00.000Z",
      "depth": 1,
      "chain": [
        { "sessionId": "session-parent", "provider": "codex" },
        { "sessionId": "session-child", "provider": "gemini" }
      ]
    },
    "transplant": {
      "summary": "Parent branch already prepared the implementation diff.",
      "labels": ["handoff"]
    }
  }
}
```

`branching.capabilities.nativeFork` is the runtime-owned capability truth for a
same-target child branch from the current session. `available: false` means the
runtime already knows native fork cannot be honored from this parent, and
`reason` explains why when relevant.

`GET /sessions` reads the registry. The visible Dashboard supplies
`X-Cats-Dashboard: sessions-visible` to keep automatic discovery at its shortest
interval for 12 seconds: the base interval for native CLI stores and one minute
for ACP agents. The response uses the current snapshot without
waiting for the next scan. Ordinary polling does not signal Dashboard activity.

The compact session read model includes:

- persisted branch observability (`lineage` / `transplant`)
- additive runtime `inspection` state for current/last run, wake reason,
  metering, recent events, and action affordances

Branch capability truth is still skipped by default for list responses. Callers
can opt in with `?branching=full`. Detail surfaces such as
`GET /sessions/{id}`, `GET /sessions/{id}/lineage`, and successful
`POST /sessions/{id}/fork` responses still include full capability truth.
Other `branching` query values are ignored.

`POST /sessions/discover` is the runtime-owned manual session scan entry. It
covers two kinds of target and imports whatever it finds into the embedded
registry:

- the configured `cursor`, `goose`, `kiro`, `kimi`, `kilo`, and `opencode` CLI instances
  whose runtime mode is currently `wsl` or `docker`
- every configured provider whose default target is agent-backed, asked over
  ACP whether it can enumerate its own sessions

It returns a bounded per-target summary:

- `status`: `idle`, `completed`, `completed_with_errors`, or `failed`
- `summary.totalTargets`: how many configured WSL/Docker targets were scanned
- `summary.scannedTargets`: how many targets completed a scan successfully
- `summary.failedTargets`: how many targets failed
- `summary.discoveredCount`: total sessions returned by successful scans
- `summary.importedCount`: newly imported registry sessions
- `summary.syncedCount`: sessions merged into the registry across successful targets
- `targets[]`: per-target result entries for the CLI side, including `provider`,
  `instanceId`, runtime metadata (`mode`, optional `distro`, optional
  `container`), bounded counts, and an operator-facing `message`
- `agentTargets[]`: the agent side, with `provider`, `instanceId`, bounded
  counts, a `message`, and a `status` of `scanned`, `unsupported`, or `failed`.
  `unsupported` means the agent does not advertise session enumeration; it
  counts as scanned rather than failed, so one incapable agent does not turn a
  mixed scan red.

Use `POST /agent/sessions/discover` instead when you want a single agent target
rather than a sweep.

The route does not permanently override background discovery policy. Manual
scan may wake WSL or Docker targets during the request, but later background
discovery still follows `CATS_RUNTIME_WSL_DISCOVERY_POLICY` and
`CATS_RUNTIME_DOCKER_DISCOVERY_POLICY`.

When runtime-managed skills are requested, session payloads also include a
`skills` block with:

- `requestedSkills`: explicit runtime skill ids requested by the caller
- `requestedSkillRefs`: normalized request refs, including family/slug/version
  or fingerprint constraints when the caller supplied them
- `resolvedSkills`: validated runtime catalog entries with source/fingerprint
  metadata plus normalized library metadata (`family`, `slug`, `role`,
  `packageKind`, capability tags, and delivery hints)
- `delivery`: the runtime-selected delivery contract
  (`filesystem`, `instructions`, or `none`) plus downgrade/unsupported warnings
- `appliedSkillIds`: the subset the runtime actually attached to the session

Example shape:

```json
{
  "skills": {
    "requestedSkills": ["companion"],
    "requestedSkillRefs": [
      {
        "id": "companion",
        "slug": "companion",
        "requestedAs": "companion"
      }
    ],
    "resolvedSkills": [
      {
        "id": "companion",
        "slug": "companion",
        "title": "Companion",
        "description": "Core companion behavior...",
        "status": "resolved",
        "source": "runtime_catalog",
        "sourcePath": "/repo/cats-runtime/runtime-skills/chat/companion",
        "entryFile": "/repo/cats-runtime/runtime-skills/chat/companion/SKILL.md",
        "fingerprint": "sha256...",
        "library": {
          "family": "chat",
          "slug": "companion",
          "role": "companion_core",
          "packageKind": "base",
          "version": "1.0.0",
          "capabilityTags": ["memory-continuity", "emotional-awareness", "daily-presence"],
          "productTags": ["companion", "direct-chat"],
          "deliveryHints": ["filesystem", "instructions"],
          "recommendedCompanions": ["companion-gentle", "companion-mentor"]
        }
      }
    ],
    "delivery": {
      "provider": "codex",
      "backend": "cli",
      "preferredMode": "filesystem",
      "mode": "filesystem",
      "status": "applied"
    },
    "appliedSkillIds": ["companion"]
  }
}
```

Session, history, and observe payloads now also include an additive
runtime-owned `hydration` block. This records how the runtime re-entered the
workspace/skill context for the current target:

- `workspace.runtimeCwd`: the actual cwd used for execution
- `workspace.kind`: the runtime-owned workspace surface (`source`, `sandbox`,
  or `worktree`)
- `workspace.access`: the agent/runtime access mode (`read_write` or
  `read_only`)
- `workspace.isolationMode`: legacy compatibility snapshot for callers still
  consuming the older isolation terminology
- `workspace.sourceCwd`: the authoritative source workspace when it differs
  from the runtime cwd
- `workspace.sourceOfTruth`: whether the runtime should treat the source
  workspace or the runtime cwd as the durable truth
- `workspace.substrate`: read-only workspace substrate audit summary for the
  authoritative workspace path
- `skills`: machine-readable summary of whether skill delivery was resolved from
  a new request or rehydrated from persisted session state, including the
  normalized requested refs, resolved skills, and applied ids

Example shape:

```json
{
  "hydration": {
    "trigger": "resume",
    "updatedAt": "2026-03-23T12:00:00.000Z",
    "workspace": {
      "isolationMode": "worktree",
      "runtimeCwd": "/tmp/cats-runtime/sessions/session-123",
      "sourceCwd": "/repo/project-a",
      "sourceOfTruth": "source_workspace",
      "substrate": {
        "auditPath": "/repo/project-a",
        "profile": "standard",
        "status": "partial",
        "checkedAt": "2026-03-23T12:00:00.000Z",
        "changedPaths": ["AGENTS.md"],
        "reviewCopyPaths": [],
        "findingCounts": {
          "missing": 1,
          "present": 2,
          "drifted": 0,
          "conflicting": 0
        }
      },
      "warnings": [
        "The runtime cwd is an isolated sandbox; re-entry should hydrate from the source workspace."
      ]
    },
    "skills": {
      "source": "session_state",
      "requestedSkills": ["companion"],
      "provider": "codex",
      "backend": "cli",
      "preferredMode": "filesystem",
      "mode": "filesystem",
      "status": "applied",
      "warnings": []
    }
  }
}
```

Session payloads now also include an additive runtime-owned `inspection` block
intended for host/dashboard run inspectors:

```json
{
  "inspection": {
    "state": "idle",
    "attached": true,
    "busy": false,
    "wake": {
      "source": "assignment",
      "reason": "follow up",
      "taskId": "task-123"
    },
    "lastRun": {
      "status": "succeeded",
      "inputPreview": "Summarize the latest draft.",
      "providerSessionId": "resp_2"
    },
    "progress": {
      "eventType": "result",
      "updatedAt": "2026-03-23T12:00:00.000Z"
    },
    "recentEvents": [
      {
        "eventType": "progress",
        "kind": "guardrail",
        "status": "warned",
        "text": "Session crossed the configured token warning threshold."
      }
    ],
    "metering": {
      "preflight": {
        "outcome": "allowed",
        "scope": "session",
        "metric": "total_tokens",
        "action": "warn"
      },
      "activeGuardrails": [],
      "recentIncidents": []
    },
    "maintenance": {
      "status": "attention",
      "compaction": {
        "status": "recommended",
        "reasonCodes": ["message_count_threshold", "session_active"],
        "messageCount": 32,
        "totalTokens": 14500
      },
      "hooks": {
        "preReset": {
          "available": true,
          "pending": [
            {
              "id": "memory_flush",
              "phase": "pre_reset",
              "status": "pending",
              "owner": "product_memory",
              "reason": "Export or flush durable memory before a hard reset clears the live session boundary."
            }
          ]
        },
        "preCompaction": {
          "available": true,
          "pending": [
            {
              "id": "memory_flush",
              "phase": "pre_compaction",
              "status": "pending",
              "owner": "product_memory",
              "reason": "Export or flush durable memory before compaction trims working context."
            }
          ]
        },
        "preFlush": {
          "available": true,
          "pending": [
            {
              "id": "memory_flush",
              "phase": "pre_flush",
              "status": "pending",
              "owner": "product_memory",
              "reason": "Export or flush durable memory before workspace cleanup or lifecycle flush runs."
            }
          ]
        }
      },
      "resetBoundary": {
        "status": "none",
        "reasonCodes": []
      },
      "cleanup": {
        "status": "recommended",
        "reasonCodes": ["provider_resume_state_retained"]
      },
      "lastRequest": {
        "action": "reset",
        "sessionId": "session-123",
        "requestedAt": "2026-03-24T00:10:00.000Z",
        "workspaceMode": "shared",
        "isolationMode": "worktree",
        "runtimeCwd": "C:/Users/example/.cats/runtime/sessions/worktrees/repo-deadbeef/session-123",
        "sourceCwd": "C:/Users/example/src/repo",
        "worktreePath": "C:/Users/example/.cats/runtime/sessions/worktrees/repo-deadbeef/session-123",
        "reason": "owner_requested_reset",
        "worktreeDisposition": "preserve",
        "hookPayloads": [
          {
            "kind": "memory_flush",
            "payload": {
              "scope": "summary"
            },
            "payloadStatus": "stored",
            "payloadBytes": 19
          }
        ]
      },
      "markers": []
    },
    "artifacts": [],
    "services": [],
    "previewSurfaces": [],
    "actions": {
      "canClose": true,
      "canCancel": false,
      "canReset": true,
      "canRetry": true
    }
  }
}
```

`inspection.state` is runtime-owned and can differ from the persisted session
status when the runtime is actively canceling or closing a run. The block is
additive: existing session fields remain stable.

`inspection.workspaceActivity` is an optional schema-1 session observation
snapshot. The identical snapshot is sent as
`{ type: "workspace_activity", workspaceActivity: snapshot }` on message
NDJSON/SSE and as a typed `workspace_activity` update on observe SSE. It is a
separate side channel, never a transcript message or content block. Consumers
subscribe before reconciling inspection and compare per-session observation
epochs/revisions; revisions from different sessions are not comparable.

The snapshot contains actual `startupCwd` / `runtimeCwd`, coverage, bounded
`workspaces` and truncation. Each checkout has execution-location-qualified
identity, optional repository identity/source root, branch/detached state,
verification/management, identity-probe time and running/recent operations.
Operations have Runtime-owned IDs, execution IDs, kind, outcome, evidence and
timestamps. `session_binding` context is distinct from `observed_operation`.
The selected product root remains a separate product binding.

Snapshots are limited to 32 checkout rows, 8 running and 8 recent operations
per row, and 64 KiB. Facts are memory-only: restart reports nothing until a new
attachment; cancel/close/reset/replacement cannot leave old operations running.
Identity verification is last-known at `identityObservedAt`; completion does
not refresh it. Slow stream readers receive coalesced snapshots, with the last
snapshot flushed before terminal output. Observations grant no path access,
change no cwd and acquire no worktree lifecycle responsibility.

API/local Runtime tools report partial `runtime_tools_partial` coverage.
Native Claude direct Read/Write/Edit reports partial `native_tools_partial`
coverage using structured absolute host paths and correlated results; see
[native evidence](research/2026-10-20-native-workspace-activity.md). Native
metadata admission is bounded to five seconds per target. Unmapped guest/peer
execution and unverified providers have no host filesystem probe. Shell strings
and tool-result prose never imply repo, Git or test success. Timeouts, limits
and unavailable identity degrade coverage without changing tool execution.

`currentRun.reportedModels` and `lastRun.reportedModels` list the models the
provider says served the run, each as `{ model, matchesRequest? }`, in the
provider's own naming. `matchesRequest: false` means the provider served another
model than the requested one; it is absent when the adapter cannot compare the
two names. The field is absent when the provider reported no model. Adapters
set it from `result` or `progress` events (`reportedModels` on the event):

- Claude: each main-conversation reply's model; an alias such as `opus`
  matches any model of its family.
- Copilot: the model auto mode chose and each reply's model.
- Grok: the `end` event's `modelUsage` models; the `-build` suffix is ignored.
- Codex: the target of a `model/rerouted` notice, which never matches.
- Pi: the reply's `responseModel`, else its `model`.
- Kiro: the model its V3 run's `config_option_update` reports for the session.
- Junie: every model the task called, without a comparison.

Other providers only echo the requested model, or report none. Each run's
`[run]` log line shows `reported=` beside `model=`, `(none)` when nothing was
reported, and is written as a warning when any reported model does not match.

For agent-backed sessions, `inspection.agentSession` is also additive and
runtime-owned. It re-surfaces the provider-managed session pointer plus a
bounded `activity` summary (`toolUseCount`, `toolResultCount`,
`serviceUpdateCount`, `observedToolNames`, `observedServiceIds`) so hosts can
inspect actual remote tool/service activity without replaying the raw event
tape.

`inspection.strategy` is also runtime-owned and additive. It reports the latest
requested/effective strategy plus strategy request metadata such as
`acceptanceCriteria`, `strategyContext`, and `correlation`. Its nested
`inspection.strategy.state` payload captures runtime-local preference,
resolution source, bounded step summaries, timeout/failure details, and
duplicate/stuck detection without writing strategy state back into product task
records.

For API/local sessions, `inspection.tools` is also additive and runtime-owned.
It surfaces the resolved shared-local-tool policy for the current session:

- `profile`: the resolved provider-instance tool profile (or `standard` fallback)
- `permissionMode`: the effective runtime permission mode after workspace access
  overlays are applied
- `workspaceMode`: the current session workspace mode when the runtime is
  enforcing source/sandbox/worktree access through the shared local tool layer
- `workspaceOverlayActive`: whether the runtime applied an additional
  read-only workspace overlay on top of the underlying permission mode
- `workspaceRestrictedTools`: tools that would otherwise have been callable
  under the selected permission mode but were blocked because the current
  workspace is read-only
- `whitelistActive`: whether a session-level whitelist is constraining tools
- `allowedTools`: normalized whitelist entries when present
- `fullAccessTools`: tools currently callable without preview-only restrictions
- `previewOnlyTools`: tools callable only in safe preview mode (for example
  delivery/workspace operations with `apply: false`)
- `blockedTools`: profile tools currently blocked by the effective permission
  policy
- `counts`: bounded totals for the current profile split across full-access,
  preview-only, and blocked buckets
- `capabilities`: per-tool capability metadata including the tool domain
  (`filesystem`, `search`, `shell`, `workspace`, `delivery`, `review`, or
  `deployment`), its current access bucket, whether it remains read-only
  compatible, and whether the tool is mutating by design

The read-oriented planning helpers now include both single-path and bounded
batch-path inspection. `inspect_path` remains the detailed one-off view, while
`inspect_paths` lets callers fetch machine-readable metadata for multiple
candidate files/directories in one tool turn without falling back to shell
loops. Both tools now also accept optional bounded `max_depth` expansion so a
host can inspect a small recursive directory tree without switching to
`list_files`/shell loops or asking for an unbounded subtree dump.

`inspection.maintenance` is also runtime-owned and additive. It gives hosts one
machine-readable place to read:

- whether the session is nearing compaction territory
- whether Team 4 / product-owned `memory_flush` hooks should run before reset,
  compaction, or lifecycle flush/cleanup
- whether a hard reset boundary was applied already
- whether cleanup is merely recommended or is ready to run now
- which bounded cleanup retry path to call when worktree cleanup is ready
- the most recent maintenance trigger request, including additive hook payloads,
  workspace isolation context, and requested worktree disposition
- the most recent maintenance follow-through outcome when an external host has
  acknowledged hooks, asked for a retry, or reported completion for reset,
  cleanup, delete, or compaction boundaries
- bounded maintenance request/follow-through history so action-scoped
  acknowledgements do not get lost when later lifecycle actions write their own
  follow-through records
- the latest close/reset/delete lifecycle marker

`inspection.maintenance.status` is intentionally conservative. Active sessions
can report `compaction.status: "recommended"` without escalating the overall
maintenance status to `attention`; `attention` is reserved for retained
lifecycle boundaries, cleanup that needs operator action, or compaction that is
ready to run on an inactive session.

`inspection.maintenance.lastRequest` is the runtime-owned trigger seam for
future Team 4 flush/compaction coordination. The runtime records the request
shape, but it does not interpret product-owned payloads or make product memory
decisions for the caller. The persisted snapshot is also guardrailed:

- overlong `reason` strings are truncated and flagged with
  `reasonTruncated: true`
- sensitive hook-payload keys such as `token`, `secret`, `authorization`,
  `cookie`, or `password` are redacted before persistence
- oversized/deep payloads are truncated to bounded depth/item/key limits and
  record additive `payloadStatus`, `payloadWarnings`, and `payloadBytes`
  metadata
- if the sanitized payload still exceeds the runtime byte cap, the runtime
  omits `payload` and records `payloadStatus: "omitted"` instead of storing the
  original blob verbatim

`inspection.maintenance.lastFollowThrough` is the adjacent runtime-owned
follow-through seam for maintenance hooks. It persists the latest
`acknowledged`, `retry_requested`, or `completed` outcome reported through
`POST /sessions/{id}/maintenance/follow-through` or the compaction-specific
shortcut route, using the same truncation, redaction, and size-cap guardrails
as `lastRequest`.

`inspection.maintenance.requestHistory` and
`inspection.maintenance.followThroughHistory` are bounded additive histories of
those same sanitized request/follow-through snapshots. They let hosts inspect
action-scoped lifecycle coordination without relying on a single global
`lastRequest` / `lastFollowThrough` slot.

`POST /sessions` also accepts these optional fields:

- `sessionKey`: caller-visible logical session identity for explicit reuse
- `reusePolicy`: one of `create_new`, `prefer_existing`, or `require_existing`
- `providerSessionPersistence`: `persistent` (default) or `ephemeral`; immutable
  for the session, including reuse by `sessionKey`
- `sessionLabel`: nonempty plain text, trimmed, at most 160 Unicode code points,
  without C0/DEL controls; optional native-name seed rather than session identity
- `instructions`: session bootstrap instructions persisted by the runtime
  and compiled with skills/per-turn instructions. Codex delivers the compilation
  as an acknowledged native developer item before the unchanged user message;
  it does not put persona or handoff text into the first user-message preview.
- `skills`: runtime-managed skill manifest with explicit `requestedSkills`
  where each entry may be either:
  - a plain string skill id such as `"companion"`
  - a structured ref such as
    `{ "family": "work", "slug": "product-manager", "version": "2026.03" }`
- `context`: structured invocation metadata such as task/workspace hints
- `outputDir`: output hint for reports, documents, or generated artifacts
- `requestedStrategy`: runtime-owned execution strategy hint such as `react`,
  `plan_execute`, `pdca`, `reflexion`, or `tree_of_thoughts`
- `acceptanceCriteria`: additive success / done conditions for strategy loops
- `strategyContext`: structured strategy-local inputs such as recovery hints
- `correlation`: additive correlation ids / labels for upper-layer tracing
- `workspaceKind`: one of `source`, `sandbox`, or `worktree`
- `workspaceAccess`: one of `read_write` or `read_only`
- legacy compatibility fields `workspaceMode` and `workspaceIsolation`
- `mcpServers`: session MCP servers the provider CLI should connect to
  (see [Session MCP servers](#session-mcp-servers))

### Provider-native history retention

[SPEC-041](specs/SPEC-041-provider-session-retention-and-continuity.md) separates
provider-native history from Runtime receipts. Selected native Codex CLI targets
advertise `continuity.providerSessionPersistence: ["persistent", "ephemeral"]`.
Other targets do not advertise ephemeral support. Unsupported explicit ephemeral
creation returns `400 provider_session_persistence_unsupported` before execution;
a caller must check both the selected target's capability and create readback.
Session reads include the admitted policy; old records default to persistent.

An ephemeral job may use multiple turns in its original live worker. Native
bootstrap must confirm `thread.ephemeral === true` before model content is sent.
Close, cancel, process loss or Runtime restart ends that identity permanently:
resume, fork, wake and worker replacement are forbidden, and inactive sends return
`410 provider_session_not_resumable`. A changed MCP set that needs replacement is
also refused before the live worker is killed. Peer routing is unsupported for
ephemeral jobs because its delivery contract cannot guarantee retention. Existing
Runtime history and metering remain readable; this is not a data-erasure API.

Native labels are best effort and independent of persistence. Codex seeds an
unnamed persistent thread at bootstrap and preserves a name returned by native
resume. A resume request can seed missing Runtime `sessionLabel` metadata; an
already-live worker applies it only on a later native bootstrap. Name failures
never replay a message or create another thread. Existing instruction delivery
is unchanged; names are not prompt instructions. No existing native records are
renamed, archived or deleted in bulk.

### Session MCP servers

[SPEC-035](specs/SPEC-035-session-mcp-servers.md) lets a host configure the MCP
servers a provider CLI connects to. `mcpServers` is optional on `POST /sessions`,
`POST /sessions/{id}/resume` and `POST /sessions/{id}/messages`:

```json
{
  "mcpServers": [{
    "name": "cats",
    "transport": "http",
    "url": "http://127.0.0.1:3000/api/code/agent-tools/mcp",
    "auth": { "kind": "bearer_env", "token": "<secret>" }
  }]
}
```

- **Values.** Omitting the field keeps the current set, `[]` clears it, and
  anything else replaces it. The limit is 8 entries. `name` matches
  `^[a-z][a-z0-9-]{0,31}$`. `transport` is `http` (Streamable HTTP). The URL
  must be `http(s)` on `127.0.0.1`, `[::1]` or `localhost`, with no credentials
  or fragment. `auth.kind` is `bearer_env` or `none`.
- **Rejections.** `stdio`, `oauth_ref`, unknown keys and invalid values return
  `400`; the error text never contains the token.
- **Secrets.** Runtime never proxies MCP traffic. The CLI connects to each
  server itself. Descriptors stay in memory only: they are not persisted, not
  returned by session reads, not logged and never placed in argv. The token
  reaches the child only as `CATS_MCP_<NAME>_TOKEN`.
- **Lifetime.** Descriptors survive worker restarts, are dropped with the
  session and are not inherited by forks. After a Runtime restart, supply them
  again on resume.
- **Where it applies.** The set is used only by adapters that declare support,
  in a `native` CLI runtime. Claude Code, Codex and GitHub Copilot CLI declare
  support. Other adapters, Docker/WSL instances, non-CLI backends and
  peer-routed turns report `unsupported`. The SPEC-035 provider matrix records
  why each other CLI cannot take the set yet. Provider reads and session `providerTarget` reads expose this
  per target as `continuity.sessionMcpServers`, so a host can check it before
  sending the field. Peer routing is decided per turn and is not reflected there.
- **Changing the set.** When a send changes the set of a live supporting worker,
  Runtime restarts that worker through resume before writing the turn. If the
  restart fails, the session is closed and the send returns `500`.
- **Reports.** Create and resume responses include
  `mcpServers: { status, servers: [{ name, connection }] }`, where `status` is
  `delivered`, `unsupported` or `failed`. `connection` (`connected`, `failed` or
  `unknown`) comes from the provider's own evidence, such as Claude's
  `system:init`, Codex's MCP startup status or Copilot's MCP server status
  events, once a turn has produced it.
  Providers may also emit their own `mcp_servers` progress events with
  `metadata.source: "provider"`. Read delivery only from the leading
  Runtime-sourced event. The report is omitted when no servers
  are configured. A message stream starts with a `progress` event whose
  `metadata.kind` is `"mcp_servers"` and whose `metadata.mcpServers` carries
  the same report. It is emitted before any guardrail warning.
- **MCP facade.** The Runtime `/mcp` facade `create_session` and `send_message`
  tools do not accept this field.

When `reusePolicy` is `prefer_existing` or `require_existing`, the runtime will
try to attach to an existing session with the same provider target and
`sessionKey`. Today explicit `sessionKey` reuse is supported for `api`, `local`,
and `agent` sessions. Matching `cli` sessions still use the existing
`/sessions/{id}/resume` flow.

Workspace defaults now resolve as:

- no `cwd` and no explicit workspace override: `workspaceKind: "sandbox"` plus
  `workspaceAccess: "read_write"`
- `cwd` present and no explicit workspace override:
  `workspaceKind: "source"` plus `workspaceAccess: "read_write"`
- `workspaceKind: "worktree"` requires `cwd` to point at a Git-controlled
  workspace

`workspaceKind: "worktree"` tells the runtime to execute in a Git worktree
rooted under the runtime session base dir instead of using the source workspace
path directly. The runtime persists both the transient worktree path and the
authoritative source workspace so later resume/reset/delete flows can recreate
or clean up the same worktree deterministically.

The older `workspaceMode` / `workspaceIsolation` pair is still accepted during
the migration window, but new callers should prefer `workspaceKind` /
`workspaceAccess`.

`POST /sessions/{id}/messages` accepts optional `instructions`, `skills`,
`context`, `outputDir`, `mcpServers` (not persisted; see
[Session MCP servers](#session-mcp-servers)), additive execution-strategy fields
(`requestedStrategy`, `acceptanceCriteria`, `strategyContext`, `correlation`),
and additive `routing` fields. These are persisted onto the logical session
where applicable so later history/resume flows can observe the same bootstrap
metadata.

When no strategy hint is provided, runtime-hosted API/local loops continue to
use the compatibility `simple_tool_call` path. Explicit `react`,
`plan_execute`, `pdca`, `deps`, `reflexion`, and `tree_of_thoughts` requests
resolve through runtime-hosted loops. Unsupported hints remain additive request
metadata but compatibility-fallback to `simple_tool_call`. Strategy resolution
is additive and currently follows
explicit request, then runtime-owned remembered preference, then the
compatibility fallback. Existing callers that do not send strategy fields
remain valid.

`routing` is additive and optional. Existing request bodies remain valid and
continue to execute locally by default. Supported routing shape:

```json
{
  "routing": {
    "mode": "peer",
    "peerId": "lab-peer",
    "strategy": "explicit",
    "shareWorkspace": false
  }
}
```

Rules:

- omit `routing`, or send `{"mode":"local"}`, to preserve the current local
  execution path
- use `peerId` for explicit peer selection
- `strategy` may be `explicit`, `provider_affinity`, or `least_busy`, but
  heuristic routing is honored only when explicitly enabled on the runtime
- peer routing is only supported for runtime-owned sessions; it does not turn a
  peer into the owner of the caller-visible `/sessions` lifecycle
- peer-routed turns remain observable through `GET /sessions/{id}/observe` and
  `GET /sessions/{id}/stream` via additive runtime-owned relay metadata

For message turns, the runtime now preserves the session's previously persisted
instructions as a separate base layer for the current execution. The current
request's explicit `instructions` field is delivered as the top execution layer,
and when provided it also becomes the session's persisted instructions for
subsequent turns. Instruction delivery for the current execution is composed in
this order:

1. resolved runtime skill instructions
2. persisted session-level instructions
3. the current turn's explicit `instructions`

Session inspection payloads now also surface additive `browserSessions` when
runtime-owned browser sessions are associated with the same runtime session.
These browser sessions contribute normalized `browser_page` entries into the
shared `inspection.previewSurfaces` list, so upper layers can keep one preview
surface contract across artifacts, services, and browser pages.

`skills: null` explicitly clears the persisted runtime skill state for
`POST /sessions`, `POST /sessions/{id}/messages`, and
`POST /sessions/{id}/fork`.

An empty `skills.requestedSkills: []` payload is treated as a backward-compatible
no-op, the same as omitting `skills`.

`POST /sessions`, `POST /sessions/{id}/messages`, and `POST /sessions/{id}/fork`
return `400` for malformed skill payloads or unknown/invalid runtime skill
packages. When `skills.strict` is true and the target cannot honor the requested
delivery contract, the runtime returns `409`.

When the selected delivery mode is `instructions`, the runtime now applies the
same layered skill/session/turn instruction contract across Pi instruction
files, API/agent backends, and prompt-driven CLI providers. Codex can still
prefer filesystem delivery when the target/runtime shape supports it. Runtime
prepares these files in an owned `sandbox`, including one with `read_only`
agent access; this preparation does not grant the provider write access or change
its permission gate. Canonical `source` and `worktree` workspaces use instruction
fallback without managed skill copies, and strict Codex skill requests there
return `409`. Workspace kind and access remain separate during message hydration.

When a session has wakeup activity, session, history, and observe payloads also
include an additive `wakeup` block:

- `pending`: whether at least one scheduled/triggering wakeup still exists
- `pendingRequestCount`: number of open wakeups targeting this session
- `nextScheduledAt`: earliest pending scheduled timestamp, when present
- `lastRequest`: latest wake request metadata, including `status`,
  `coalescedCount`, and `lastExecution`

Before execution begins, the runtime now evaluates additive execution
guardrails:

- session token warning threshold
- session token hard block threshold
- provider-instance cooldown/block state derived from recent incidents

When a warning threshold is crossed, the stream starts with a normalized
`progress` event carrying `metadata.kind: "guardrail"` and the machine-readable
`metadata.guardrail` payload. When execution is blocked before the turn starts,
`POST /sessions/{id}/messages` returns:

- `403` with `code: "guardrail_blocked"` for hard blocks
- `429` with `code: "guardrail_cooldown"` for active cooldowns

Example cooldown response:

```json
{
  "error": "Execution cooled down because claude/main hit rate_limited.",
  "code": "guardrail_cooldown",
  "guardrail": {
    "outcome": "cooldown",
    "scope": "provider_instance",
    "metric": "rate_limit_incidents",
    "action": "cooldown",
    "provider": "claude",
    "instance": "main",
    "backend": "api",
    "observedAt": "2026-03-23T12:00:00.000Z",
    "cooldownUntil": "2026-03-23T12:01:00.000Z",
    "reason": "Execution cooled down because claude/main hit rate_limited."
  }
}
```

`POST /sessions/{id}/fork` accepts optional branching fields:

- `mode`: `auto`, `native_fork`, or `context_transplant`
- `provider` / `instance`: child provider target override
- `model`, `cwd`, `workspaceKind`, `workspaceAccess`, `permissionMode`, `allowedTools`
- `instructions`, `skills`, `context`, `outputDir`
- `transplant`: curated handoff bundle for `context_transplant`
- legacy compatibility fields `workspaceMode` and `workspaceIsolation`

When the parent session is already worktree-backed, child forks default to
`workspaceKind: "worktree"` unless the caller explicitly requests a different
workspace kind such as `sandbox`.

When a non-source child fork copies a workspace snapshot, the runtime now also
records additive `hydration.metadata.workspaceSnapshot` facts such as
`copiedFileCount`, `copiedByteCount`, `skippedGitMetadata`, `status`, and
optional `warningCodes` (for example `large_file_count` or `large_byte_count`)
so hosts can tell when fork-time copying touched a large repo. The same
metadata now also includes `plan`, which freezes the current one-shot snapshot
contract machine-readably:

- `strategy: "one_shot_snapshot"`
- `boundedSyncAvailable: false`
- `readiness: "snapshot_ok" | "follow_up_required"`
- `nextAction: "none" | "prefer_shared_or_worktree"`
- `thresholds.fileWarningCount`
- `thresholds.byteWarningCount`

`mode: "auto"` prefers `native_fork` when the child target is compatible with
the parent provider/backend/instance/workspace and the underlying provider
supports native fork semantics. Otherwise it falls back to
`context_transplant` and returns a warning describing why the fallback was
chosen.

Successful fork responses now also include a machine-readable `branch` result:

```json
{
  "branch": {
    "requestedMode": "auto",
    "resolvedMode": "context_transplant",
    "fallbackApplied": true,
    "fallbackReason": "provider override requires context_transplant",
    "target": {
      "provider": "gemini",
      "backend": "cli",
      "instance": "default"
    },
    "capabilityTruth": {
      "nativeFork": {
        "supported": true,
        "compatible": false,
        "available": false,
        "errorKind": "target_incompatible",
        "reason": "provider override requires context_transplant"
      },
      "contextTransplant": {
        "supported": true
      }
    },
    "transplant": {
      "provided": true,
      "source": "merged",
      "summaryPresent": true,
      "checkpointPresent": false,
      "transcriptExcerptCount": 0,
      "structuredBlockCount": 0,
      "artifactCount": 0,
      "labels": ["handoff"]
    }
  }
}
```

If `mode: "native_fork"` is explicitly requested and cannot be honored, the
runtime returns the usual error payload plus the same `branch` object with
`resolvedMode` omitted and `branch.error.kind` populated. Hosts can use that
branch object to surface the exact compatibility/fallback reason without
re-implementing provider logic.

Session payloads still expose the current session's machine-readable `lineage`
object at top level for compatibility:

```json
{
  "lineage": {
    "rootSessionId": "session-root",
    "parentSessionId": "session-parent",
    "branchMode": "context_transplant",
    "parentProvider": "codex",
    "childProvider": "gemini",
    "createdAt": "2026-03-21T17:00:00.000Z",
    "depth": 1,
    "chain": [
      { "sessionId": "session-parent", "provider": "codex" },
      { "sessionId": "session-child", "provider": "gemini" }
    ]
  }
}
```

For `context_transplant`, `cats-runtime` creates a fresh child session and
persists the handoff bundle as runtime-visible branch metadata plus child
bootstrap instructions. The runtime does not decide product-level branch
convergence or scheduling policy.

`GET /sessions/{id}/lineage` provides lineage inspection/observability across
the current registry:

```json
{
  "session": { "...": "serialized session payload" },
  "rootSessionId": "session-root",
  "parentSessionId": "session-parent",
  "ancestors": [
    {
      "sessionId": "session-root",
      "provider": "codex",
      "presentInRegistry": true
    }
  ],
  "children": [
    {
      "id": "session-child",
      "providerName": "gemini",
      "branchMode": "context_transplant",
      "relativeDepth": 1
    }
  ],
  "descendants": [
    {
      "id": "session-child",
      "providerName": "gemini",
      "branchMode": "context_transplant",
      "relativeDepth": 1
    },
    {
      "id": "session-grandchild",
      "providerName": "claude",
      "branchMode": "context_transplant",
      "relativeDepth": 2
    }
  ]
}
```

`ancestors` is derived from stored lineage chain metadata, so
`presentInRegistry: false` is possible when an ancestor is no longer retained
locally. `children` and `descendants` are current-registry views and therefore
only include sessions the runtime still knows about.

`POST /sessions` accepts an optional `instance` field. When omitted, or when the
caller explicitly sends `"default"`, `cats-runtime` uses the provider family's
configured default target from `routing.providers.<name>.default_target`.

When a provider has multiple backend kinds configured, callers can target a
specific instance with `instance: "<backend>/<instance>"`, for example
`"api/main"` or `"local/local"`.

`GET /sessions` accepts `?instance=<instance-id>` to filter registry results.
`?instance=default` matches each provider's configured default instance.

Streamed message output may include `tool_use`, `tool_result`, `progress`, and
additive `content_block` events in addition to `init`, `text`, `result`, and
`error`.

When providers report usage, `result.usage` may also include additive
`promptInputTokens`, `cacheReadInputTokens`, and
`cacheCreationInputTokens` fields in addition to aggregate `inputTokens` and
`outputTokens`. Providers that report a cost also fill `estimatedCost` plus
`currency`: Claude Code's `total_cost_usd` (a list-price equivalent even on a
subscription account), Cline's `totalCost`, and Grok's `total_cost_usd` map
there today. Codex usage keeps `cacheReadInputTokens`,
`cacheCreationInputTokens`, `promptInputTokens`, and `totalTokens` from
`thread/tokenUsage/updated`.

The runtime-owned metering service then merges the normalized per-turn signal
back onto the same `result` as `metadata.runtimeUsage` (`totalTokens`,
`estimatedCost`, `currency`, `latencyMs`, `sourceConfidence`, and an optional
flat `quota` record). Provider-native turn facts stay under `metadata.native`
(Claude: `subtype`, `isError`, `durationMs`, `durationApiMs`, `numTurns`,
per-model `modelUsage`; Codex: thread `tokenUsage.total` plus
`modelContextWindow`).

Account-level quota is a separate, provider-reported signal. The runtime never
reads a provider credential file to obtain it; it only normalizes what the CLI
already emits on its own stream:

- Claude Code emits `rate_limit_event` frames around each API call on
  subscription-backed sessions. The adapter turns each one into a `progress`
  event with `metadata.kind: "quota"` and a flat `metadata.quota` record
  (`status`, `rateLimitType`, `resetsAt`, one `<window>.utilization` fraction
  plus `<window>.resetsAt` per unified window such as `five_hour` and
  `seven_day`, and the overage flags), and copies the latest snapshot onto the
  turn's `result` as `metadata.runtimeUsage.quota`.
- Codex app-server emits `account/rateLimits/updated` once per turn. The
  adapter maps it onto the same `progress` shape (`limitId`, `limitName`,
  `planType`, `primary.usedPercent`, `primary.windowDurationMins`,
  `primary.resetsAt`, optional `secondary.*`, `credits.*`,
  `rateLimitReachedType`, `spendControlReached`) and onto the
  `turn/completed` result metadata.
- Copilot already reported `premiumRequests` through the same
  `metadata.runtimeUsage.quota` slot.

`metadata.status` on a quota progress event is `updated` for a plain
observation, `warned` when Claude reports `allowed_warning`, and `blocked` when
Claude reports `rejected` or Codex reports a reached limit or spend control.
The runtime does not derive cooldowns or incidents from those snapshots yet;
hosts decide. Every quota record carries `source` and `observedAt` so a fresh
snapshot can be told from a reused one, and every timestamp is an ISO-8601
string. See
[the probe note](./research/2026-09-10-claude-codex-rate-limit-signal-probe.md)
for the observed wire shapes.

`content_block` is a runtime-owned host contract layered over the normalized
stream. It lets hosts render a stable live transcript without depending on
provider-native raw block schemas. Each event carries a full block snapshot
under `block`, including:

- `id`: stable block id within the current streamed turn
- `index`: append order
- `kind`: `text`, `tool`, or `status`
- `status`: `streaming`, `complete`, or `error`
- optional `title`, `text`, `toolName`, `toolId`, and bounded `metadata`

The runtime emits new snapshots for the same block id as text/tool state
evolves, so hosts should update blocks in place rather than append duplicates.
Example:

```json
{
  "type": "content_block",
  "block": {
    "id": "tool:1",
    "index": 1,
    "kind": "tool",
    "status": "complete",
    "title": "read_file",
    "toolName": "read_file",
    "toolId": "tool-1",
    "text": "Loaded src/app.ts"
  }
}
```

`progress` is now the runtime-owned provider-agnostic mid-turn status contract
across CLI and API/local transports. It is intended for upper layers that
should not need to inspect provider-specific raw payloads just to surface
runtime status. CLI providers with richer normalization now include Junie, Pi,
Goose, Copilot, Codex, Cursor, Claude, and Gemini; Codex specifically surfaces
additive planning, reasoning, command-output, file-change, session-status, and
model-reroute checkpoints on this shared contract; Copilot preserves multiple
tool requests plus structured tool completion, Cursor promotes provider
`thinking` plus assistant tool/reasoning blocks, Claude promotes CLI tool-use,
tool-result, and reasoning blocks into shared checkpoints, Gemini preserves
multipart assistant tool blocks instead of flattening them into plain text, and
Junie can emit structured tool lifecycle events when its polled session records
carry enough identity/result detail. Example:

```json
{
  "type": "progress",
  "providerSessionId": "resp_2",
  "text": "Reused OpenAI previous_response_id continuation.",
  "metadata": {
    "kind": "provider_cache",
    "status": "reused",
    "provider": "codex",
    "backend": "api",
    "instance": "main",
    "transport": "openai",
    "strategy": "previous_response_id",
    "previousResponseId": "resp_1"
  }
}
```

Shared progress metadata fields:

- `metadata.kind`: stable runtime progress category
- `metadata.status`: additive lifecycle/status hint
- `metadata.source`: `runtime` or `provider`
- `metadata.provider` / `metadata.backend` / `metadata.instance`: resolved target identity
- `metadata.native`: optional provider-native detail
- `metadata.incident`: optional machine-readable incident payload
- `metadata.guardrail`: optional machine-readable guardrail outcome

Current normalized progress kinds:

- `status`: generic session/status checkpoints
- `plan`: planning/milestone checkpoints
- `reasoning`: provider-reported reasoning or thinking updates
- `strategy`: runtime-owned execution-strategy lifecycle checkpoints
- `tool`: tool execution lifecycle
  This now also includes provider-native tool checkpoints that the runtime can
  observe without owning the tool loop, such as OpenAI built-in tool response
  items like `web_search_call`.
- `command`: command execution lifecycle
- `files`: file edit/read milestone
- `provider_cache`: provider-native continuation or cache lifecycle such as
  OpenAI `previous_response_id` reuse/fallback or Gemini cached-content
  create/reuse/fallback
- `model_state`: local-model lifecycle hints such as Ollama `keep_alive`
  requests
- `guardrail`: runtime-owned warning/block/cooldown checkpoints
- `quota`: provider-reported account rate-limit or quota snapshots, with the
  flat record under `metadata.quota`
- `session`: provider session lifecycle checkpoints
- `heartbeat`: the `POST /sessions/:id/messages` NDJSON stream writes
  `{"type":"progress","text":"","metadata":{"kind":"heartbeat","source":"runtime"}}`
  after 30 seconds without another line, and again every 30 seconds while the
  turn stays silent. A provider can run a long command or reason for minutes
  without an event; the heartbeat keeps a client's idle timeout from ending a
  turn that is still working. Clients should skip it. It is not recorded in
  session history, observe events or metering. If the client disconnects, the
  turn still runs to completion and later lines are dropped.

Legacy ephemeral CLI workers have separate provider-event inactivity limits:
30 seconds for the first event and 120 seconds of silence after it by default.
Each provider event resets the latter timer; HTTP heartbeats do not. Configure
the latter with `CATS_RUNTIME_MESSAGE_IDLE_TIMEOUT_MS` (`0` disables it). An
explicit legacy `CATS_RUNTIME_SPAWN_TIMEOUT_MS` still covers both phases when
the new setting is absent, and an explicit CLI instance `timeout_ms` overrides
both global values. A long turn that emits progress can exceed either budget.

Runtime-owned strategy loops emit additive `progress` events with
`metadata.kind: "strategy"` and statuses such as `started`, `updated`,
`completed`, or `failed`. This extends the existing stream/observe/session
surfaces instead of introducing a separate task-status bus.

Provider payload templates remain transport-specific, but the current additive
keys that `cats-runtime` recognizes are:

- Gemini cache TTL override: `cachedContentTtl`, `cached_content_ttl`,
  `contextCacheTtl`, or `context_cache_ttl`
- Ollama warm-up hint: `keep_alive` or `keepAlive`

The shared local tool runtime now also exposes headless workspace substrate
operations for API/local sessions:

- `inspect_path`
- `inspect_paths`
- `diff_file`
- `create_directory`

- `list-workspace-substrate-profiles`
- `audit-workspace`
- `init-workspace`
- `update-workspace`
- `audit-delivery-target`
- `publish-artifacts`
- `inspect-repo-status`
- `create-commit`
- `push-branch`

These operations return structured JSON plans/results with:

- `contract`: explicit preview/apply mode, `applyRequested`, `applyDecision`,
  and whether the operation is read-only
- `actions`: machine-readable plan steps including `outputPath`,
  `mergeStrategy`, hashes, unified diff text, and `diffStats`
- `plan`: summary-level `changedPaths`, `pendingApprovalPaths`,
  `reviewCopyPaths`, and an approval-friendly `applyPayload` for mutable
  operations
- `approval`: runtime-owned authorization metadata for hosts or skills without
  hard-coding product approval UX
- `previewSurfaces`: normalized preview-capable service/artifact metadata for
  later host-side rendering or fallback UX

Behavioral boundaries:

- Preview is the safe default for `init-workspace` and `update-workspace`.
- Preview is also the safe default for `publish-artifacts`, `create-commit`,
  and `push-branch`.
- `create-commit` does not implicitly stage workspace changes. Hosts must opt in
  with `repo.stageAll: true` if they want the runtime to run `git add -A`
  before commit.
- Preview results may still report `plan.requiresApproval` / `approval.required`
  to describe whether a later mutable apply would need authorization. This is
  prospective approval metadata only; preview itself never writes.
- `audit-workspace` is always read-only. Sending `apply: true` returns
  `contract.applyDecision: "read_only_operation"` and writes nothing.
- `audit-delivery-target` and `inspect-repo-status` are always read-only.
- `publish-artifacts`, `create-commit`, and `push-branch` return machine-
  readable `blockedReasons` / `capabilityGaps` instead of assuming the host
  always has repo or preview support.
- Conflicting existing files are not overwritten. The plan uses
  `write_sidecar` steps and `*.bootstrap` review copies instead.
- `cats-runtime` owns execution primitives only. Product shells and Boss Cat
  flows still own approval UX, policy, and follow-on orchestration.

For agent-backed sessions, streamed output may also surface normalized metadata
such as:

- `providerSessionId`
- `summary`
- `artifacts`
- `services`
- `providerState`

`GET /sessions/{id}/history` returns:

```json
{
  "messages": [
    { "role": "user", "text": "..." },
    { "role": "assistant", "text": "..." }
  ],
  "sessionDetailsEnabled": true,
  "instructions": "The following runtime-managed skills are attached to this session.\n\n...",
  "transcript": {
    "ownership": "provider",
    "source": "jsonl",
    "parser": "pi_native"
  },
  "sessionKey": "task-123",
  "outputDir": "/workspace/out",
  "artifacts": [
    {
      "id": "artifact-1",
      "path": "/workspace/out/report.md",
      "label": "Draft report"
    }
  ],
  "context": {
    "source": "interactive",
    "taskId": "task-123"
  },
  "hydration": {
    "trigger": "resume",
    "workspace": {
      "sourceOfTruth": "source_workspace"
    }
  },
  "inspection": {
    "state": "idle",
    "lastRun": {
      "status": "succeeded",
      "previewSurfaces": []
    }
  },
  "skills": {
    "requestedSkills": ["companion"],
    "appliedSkillIds": ["companion"],
    "delivery": {
      "mode": "instructions",
      "status": "applied"
    }
  }
}
```

`transcript` is additive machine-readable history provenance:

- `ownership`: whether the transcript source is provider-owned, runtime-owned, or absent
- `source`: `service`, `jsonl`, `json`, or `none`
- `parser`: runtime parser/service path used to build the returned message list
- `sources`: additive per-source provenance entries when the runtime merged
  multiple transcript origins (for example a Pi-native provider transcript plus
  later runtime-managed fallback JSONL)

This makes Pi-native and other provider-native history reads easier to inspect
without forcing hosts to infer transcript semantics from provider names alone.
The same session/history/observe surfaces now also carry additive
runtime-owned strategy resolution/state metadata, so hosts do not need a
separate task-status event bus just to inspect execution-strategy state.
For agent-backed sessions, those same surfaces also reuse
`inspection.agentSession.activity`, so completed or idle sessions still expose
the last bounded remote tool/service evidence after the live stream is gone.
`GET /sessions/{id}/history` also reuses the same additive `providerTarget`
read model returned by `GET /sessions/{id}` so provider continuity/tooling
semantics stay visible alongside transcript provenance.

When `CATS_RUNTIME_DASHBOARD_SHOW_SESSION_DETAILS=true`, the history payload
includes a `sessionDetailsEnabled: true` flag and additive `instructions`
containing the current effective session instruction layers that the runtime
would rehydrate for the session:

1. resolved runtime skill instruction overlay
2. currently persisted session instructions

The dashboard uses `sessionDetailsEnabled` to decide whether to render the
full Session Details panel (provider target, model selection/resolution,
reasoning effort, instructions, and JSON dumps). When the flag is off, the
panel is hidden entirely and the instruction merge is skipped.

When the flag is off, `sessionDetailsEnabled` is still returned as `false` and
`instructions` is omitted from the payload entirely.

`instructions` is session-scoped. It reflects the runtime's current persisted
session state, not the transient per-request layering state from an in-flight
message turn. When the flag is enabled but the session currently has no
effective instructions, `instructions` is returned as `null` so the UI can
distinguish "feature disabled" from "enabled, but none".

### Runtime Inspection

```text
GET /peers
GET /peers/{peerId}
GET /diagnostics/peers
GET /pool/status
GET /discovery/status
GET /providers/config
GET /providers/models
GET /providers/{provider}/tools
GET /providers/{provider}/models
GET /skills/catalog
GET /browse?path=...
GET /kiro/models
```

`GET /kiro/models` also accepts `?instance=<instance-id>` and returns the
resolved `instance` alongside the runtime metadata.

`GET /sessions/{id}/observe` returns a machine-readable run-inspection snapshot
without requiring a live stream connection. When wakeups exist for the session,
the same additive `wakeup` block returned by `GET /sessions/{id}` and
`GET /sessions/{id}/history` is also included, along with the same
`session.providerTarget` read model used by the other session-facing surfaces:

```json
{
  "session": {
    "id": "session-123",
    "providerName": "claude",
    "hydration": {
      "trigger": "resume",
      "workspace": {
        "sourceOfTruth": "source_workspace"
      }
    },
    "wakeup": {
      "pending": true,
      "pendingRequestCount": 1,
      "nextScheduledAt": "2026-03-23T12:05:00.000Z"
    },
    "inspection": {
      "state": "running",
      "currentRun": {
        "status": "running",
        "previewSurfaces": []
      }
    }
  },
  "historyPath": "/sessions/session-123/history",
  "observePath": "/sessions/session-123/observe",
  "stream": {
    "path": "/sessions/session-123/stream",
    "available": true
  }
}
```

The same `session.inspection.strategy` read-model is reused by
`GET /sessions/{id}`, `GET /sessions/{id}/history`, and
`GET /sessions/{id}/observe` so strategy-local state stays inspectable through
existing surfaces.
Agent-backed sessions also reuse the same `session.inspection.agentSession`
summary across those three read surfaces.

`GET /sessions/{id}/stream` remains the live SSE observation surface, but it
now replays the bounded recent observed-event buffer for the current or just
finished turn before continuing with live events. This keeps late subscribers
from missing early `progress`, `text`, `tool_*`, or `result` frames when the
execution has already started by the time the observer attaches. The replay
window is intentionally bounded; it is a stream catch-up seam, not a second
history API.

`POST /sessions/{id}/cancel` is additive and attempts to stop the current run
without deleting the logical session. `POST /sessions/{id}/reset` clears
provider resume/session state so the next `resume` starts from a fresh backend
attachment while keeping the runtime-owned session record and history. Reset
also clears hydration and scheduled wakeups targeting that session, clears
runtime-owned browser sessions targeting that runtime session, clears stale
run/progress snapshots, and records a hard-reset lifecycle boundary so stale
wake requests and stale inspector state do not survive after provider resume
state is discarded.

`POST /sessions/{id}/reset` also accepts optional body fields:

- `requireAcknowledgedHooks?: boolean`
- `worktreeCleanupPolicy`: `discard`, `merge`, or `preserve`
- `maintenance`: additive trigger metadata with:
  - `reason?: string`
  - `hookPayloads?: Array<{ kind: string; payload?: unknown }>`

For worktree-backed sessions, `discard` removes the worktree and keeps the
source workspace untouched, while `merge` attempts to copy the worktree diff
back into the authoritative source repository before detaching the worktree.
`preserve` keeps the worktree attached to the closed session intentionally and
returns `status: "retained"` so a host/operator can handle the workspace
manually. If cleanup cannot finish safely, reset also returns
`status: "retained"` with the session snapshot still present so a host can
retry or resolve the source workspace first.

When `maintenance` is provided, the runtime records that request under
`inspection.maintenance.lastRequest` and persists it on the logical session so
later `GET /sessions/{id}`, `GET /sessions/{id}/observe`, and
`GET /sessions/{id}/history` reads can explain what maintenance trigger was
requested even after the live run state has been cleared. Persisted maintenance
snapshots are sanitized first, so later reads may also include:

- `reasonTruncated?: boolean`
- `hookPayloads[].payloadStatus?: "stored" | "redacted" | "truncated" |
  "redacted_and_truncated" | "omitted"`
- `hookPayloads[].payloadWarnings?: string[]`
- `hookPayloads[].payloadBytes?: number`

`POST /sessions/{id}/close`, `POST /sessions/{id}/cancel`, and
`POST /sessions/{id}/reset` now all return the same additive session snapshot
shape used by `GET /sessions/{id}`, plus an `action` field (`close`, `cancel`,
or `reset`) so hosts can update run-inspector state without an immediate
follow-up fetch.

`POST /sessions/{id}/close` accepts the same optional `maintenance` body field
so hosts can record additive pre-maintenance trigger context even when the
operation is only a soft close.

Closing a CLI session returns once the provider process the Runtime started for
it has stopped, waiting at most 6 seconds. For Kimi Code and Junie, which start
a process per turn, that is the process of a turn still running. This applies to
`POST /sessions/{id}/close`, `POST /sessions/{id}/reset`, the close that
`DELETE /sessions/{id}` performs for an active session, and the stop of fenced
managed-plugin runs. While it waits, close and reset report the session as
`closing`, so a concurrent delete answers 409. On Windows a process keeps its
working folder in use until it has exited, so the wait lets a delete that follows
remove a sandbox.

A session that is no longer active can still have such a process exiting, for
example one whose stop outlasted that wait. Close, reset, delete and
`POST /sessions/{id}/workspace/cleanup` then wait for it the same way before
going on, without stopping anything themselves, and report the session as
`closing` meanwhile.

On Windows, stopping a CLI session, also after a provider error, ends the CLI
together with every process under it at that moment (`taskkill /T /F`). Windows
does not end a process's children with it. Killed alone, a CLI that is not a
Node program would leave the tools it started running in its working folder, and
a shell proxy would leave the CLI behind it running: a CLI behind a `.cmd` or
`.bat` shim that the Runtime cannot resolve to the program behind it runs through
cmd.exe or PowerShell. Kimi Code and Junie, which start a process per turn, are
stopped the same way. For a persistent
session the CLI's input stays open until then, so it cannot exit first and leave
what it started outside the tree; a per-turn CLI already had its input closed
with the turn. A process the CLI had already left behind before the stop, one
whose parent has exited, is not reached. While taskkill runs, the CLI's further
output, stderr included, is ignored and nothing more is written to it. When
taskkill cannot run, only the CLI's own process is killed and its input closed.

Sandbox removal retries transient Windows errors for about 5 seconds. When it
still fails, the delete answers `deleted` with `workspaceCleaned: false` and the
Runtime logs the path. A process can still outlive the wait: one the CLI had left
behind before the stop, or one that takes longer than 6 seconds to stop.

`POST /sessions/{id}/workspace/cleanup` is a bounded retained-worktree recovery
primitive for closed worktree-backed sessions whose most recent cleanup attempt
ended with `status: "retained"`. It accepts the same optional `maintenance`
body plus:

- `requireAcknowledgedHooks?: boolean`
- `worktreeCleanupPolicy: "discard" | "merge" | "preserve"`

If `worktreeCleanupPolicy` is omitted, the runtime retries the most recent
retained policy. Responses always include:

- `action: "cleanup_workspace"`
- `status: "completed" | "retained"`
- `reasonCodes`: machine-readable cleanup result codes from the retried cleanup
- `cleanup`: flat cleanup booleans/counts (`workspaceCleaned`,
  `worktreeDetached`, `worktreeCleanupPolicy`, `worktreeMergedPaths`)
- `maintenance`: the latest persisted maintenance inspection snapshot
- `cleanupPath`: the stable retry route path so hosts do not have to rebuild it

When the retried cleanup still leaves the logical session in place, responses
also include:

- `session`: the updated session payload after the retry

Successful cleanup retries can now auto-settle both retained resets and
retained deletes. Retained delete settlement uses the same bounded cleanup seam
instead of forcing the caller to replay `DELETE /sessions/{id}` manually. Those
responses include:

- `settledLifecycle.action: "delete"`
- `settledLifecycle.status: "completed" | "retained"`
- `settledLifecycle.cleanup`
- `deleteSettlement.status: "deleted" | "retained"`
- `deleteSettlement.hadTranscript`
- `deleteSettlement.fileDeleted`
- `deleteSettlement.nativeDeleted`
- optional `deleteSettlement.reason`

Unlike replaying `reset` or `delete`, this route only retries workspace
cleanup. When cleanup changes the runtime cwd or worktree metadata, the runtime
also refreshes persisted hydration/skill delivery state so `cwd`,
`workspaceIsolation`, and `hydration.workspace` continue to agree afterward.
If the most recent retained lifecycle was a `reset`, a successful cleanup retry
also auto-settles the rest of that reset follow-through, including provider
resume/provider-state clearing, hydration clearing, wakeup clearing, and
runtime-bound browser-session cleanup. Those responses include:

- `settledLifecycle.action: "reset"`
- `settledLifecycle.status: "completed"`
- `settledLifecycle.cleanup`

When `POST /sessions/{id}/reset` or `DELETE /sessions/{id}` returns
`status: "retained"` because a worktree cleanup could not finish safely, the
response also includes `retryCleanupPath` pointing at the same bounded retry
route.

For `POST /sessions/{id}/reset`, `POST /sessions/{id}/workspace/cleanup`, and
`DELETE /sessions/{id}`, invalid `worktreeCleanupPolicy` values now return
`400` instead of silently falling back to the default cleanup behavior.

Those same destructive lifecycle routes also accept
`requireAcknowledgedHooks: true`. When the route still advertises pending hooks
for its maintenance phase and the latest action-scoped follow-through has not
been reported as `acknowledged` or `completed`, the runtime returns `409`
instead of proceeding:

- `reset -> pre_reset`
- `delete -> pre_flush`
- `cleanup_workspace -> pre_flush`

Conflict responses include:

- `action`
- `phase`
- `status: "pending_hooks"`
- `hookStatus`
- `reasonCodes`
- `maintenance`
- `session`

`POST /sessions/{id}/compact` exposes the same runtime-owned maintenance
contract as a public compaction seam. It still accepts additive hook
coordination input:

- `acknowledgeHooks?: boolean`
- `maintenance?: { reason?: string; hookPayloads?: Array<{ kind: string; payload?: unknown }> }`

`acknowledgeHooks: true` remains the compatibility shorthand for older clients.
When it is used against pending `pre_compaction` hooks, the runtime now also
persists an `inspection.maintenance.lastFollowThrough` outcome of
`"acknowledged"` so later reads do not lose that state immediately.

The runtime always returns a machine-readable coordination result:

- `status: "not_ready"` when the session has no compaction evidence yet or has
  not crossed the message/token thresholds
- `status: "deferred"` when compaction is recommended but the session is still
  active
- `status: "pending_hooks"` when the session is inactive and ready for external
  compaction, but additive `pre_compaction` hooks have not been acknowledged yet
- `status: "ready_for_external_compaction"` when the session is inactive and any
  additive `pre_compaction` hooks are either absent or explicitly acknowledged
- `status: "compacted"` when the same readiness gate passes and the runtime can
  compact its own managed transcript directly

Responses also include:

- `execution: "external_only" | "runtime"`
- `runtimeCompactionExecuted: boolean`
- `hookStatus: "none" | "pending" | "acknowledged" | "completed"`
- `reasonCodes`: machine-readable readiness reasons copied from
  `inspection.maintenance.compaction`
- optional `runtimeCompaction`: the persisted
  `inspection.maintenance.compaction.lastCompaction` record when runtime
  compaction executed
- `maintenance`: the latest runtime-owned maintenance contract snapshot
- `session`: the same additive session payload returned by `GET /sessions/{id}`

Like reset/close/delete, any provided `maintenance` request is persisted under
`inspection.maintenance.lastRequest` so later session/observe/history reads can
explain which compaction-preparation trigger was accepted most recently. The
stored maintenance snapshot uses the same truncation/redaction/size-cap
guardrails described above rather than persisting arbitrary hook payloads
verbatim.

`POST /sessions/{id}/maintenance/follow-through` is the generic bounded
follow-up seam for maintenance hooks. It accepts:

- `action: "reset" | "delete" | "cleanup_workspace" | "compact"`
- `phase: "pre_reset" | "pre_compaction" | "pre_flush"`
- `outcome: "acknowledged" | "retry_requested" | "completed"`
- `maintenance?: { reason?: string; hookPayloads?: Array<{ kind: string; payload?: unknown }> }`

The runtime validates the action/phase pair against the current maintenance
contract:

- `reset -> pre_reset`
- `delete -> pre_flush`
- `cleanup_workspace -> pre_flush`
- `compact -> pre_compaction`

When the current session does not advertise pending hooks for the requested
phase, the route returns `409` instead of pretending follow-through happened.

Successful responses always include:

- `action`
- `phase`
- `outcome`
- `maintenance`
- `session`

The returned `maintenance` snapshot now also carries additive
`maintenance.flush` state for `pre_flush` orchestration, including:

- `status: "idle" | "pending" | "acknowledged" | "retry_requested" | "completed"`
- `phase: "pre_flush"`
- `hookCount`
- `reasonCodes`
- optional `action: "delete" | "cleanup_workspace"`
- optional `lastRequestedAt`
- optional `lastFollowThrough`

The same maintenance snapshot can now also carry additive bounded
`requestHistory` / `followThroughHistory` arrays so later `reset`, `delete`,
`cleanup_workspace`, and `compact` coordination does not overwrite previously
acknowledged action-scoped hook state.

For `action: "compact"`, responses also include:

- `status`
- `hookStatus`
- `reasonCodes`

`POST /sessions/{id}/compact/follow-through` remains as the bounded shortcut for
external compaction coordination. It accepts:

- `outcome: "acknowledged" | "retry_requested" | "completed"`
- `maintenance?: { reason?: string; hookPayloads?: Array<{ kind: string; payload?: unknown }> }`

The route persists the outcome under
`inspection.maintenance.lastFollowThrough`, appends it to bounded additive
history, records a machine-readable maintenance marker, and returns:

- `action: "compact"`
- `outcome`
- `status`: the current compaction readiness after applying the follow-through
- `hookStatus`
- `reasonCodes`
- `maintenance`
- `session`

`"completed"` does not rewrite runtime compaction baselines for provider-owned,
externally compacted, or externally cleaned-up transcripts by itself; it is an
explicit coordination fact, not a synthetic runtime lifecycle or
`lastCompaction` record.

When the runtime owns the transcript locally, the compaction step now repairs
malformed JSONL lines, archives the repaired pre-compaction baseline, rewrites
the managed transcript with a `compaction_summary` entry plus the retained live
tail, and persists aggregate metadata such as repaired-line count, compacted
entry count, aggressive-pass count, and the archive path.

`DELETE /sessions/{id}` also clears any persisted wakeups targeting that
session before the runtime unregisters it. If wakeup cleanup throws, delete
returns HTTP 500 and keeps the session registered for an explicit retry; earlier
file cleanup may already have completed. A failed wakeup write restores the
removed requests in memory so the retry attempts persistence again. Delete responses now also include
`action: "delete"` plus `sessionId` so lifecycle consumers can treat delete as
the same control family even though the session snapshot is gone afterward.
Delete responses also include:

- `cleanup`: machine-readable cleanup results (`workerDetached`,
  `browserSessionsCleared`, `managedTranscriptDeleted`,
  `providerDiscoveryCleared`, `providerDiscoveryDeleteMode`,
  `providerDiscoveryHydration`, `workspaceCleaned`, `registryDropped`, etc.)
- `maintenance`: the terminal lifecycle marker for the delete attempt, with
  `status: "completed"` or `status: "retained"`

Managed transcript cleanup includes Runtime's own pre-compaction archives under
`<sessionBaseDir>/compactions/<sessionId>`. It derives that directory from the
session ID rather than trusting an archive path stored in a transcript. Unsafe
IDs and linked descendants of the configured sessions root prevent staging;
cleanup does not follow those links into another directory.

Final staged-file removal can fail after some files have already been removed.
In that case delete returns `status: "retained"`, `fileDeleted: false`, and
`cleanup.registryDropped: false`, with maintenance reason
`cleanup_removal_failed`. Surviving staged files are restored where possible so
an explicit delete retry can remove them. If removing an old staged provider
index fails, the rewritten live index stays intact and the old copy becomes a
pending path requiring manual resolution. The response reason identifies paths
needing attention; if restoring a file also fails, it names the remaining
`.pending-delete` path for manual resolution. Runtime persists those unresolved
paths in optional, Runtime-owned `pendingFileDeletionPaths` session metadata.
Later delete attempts, including after restart, return `cleanup_pending_removal`
and retain the session while any such path exists or cannot be verified absent.
DELETE checks this fence before closing a worker or cleaning up its worktree.
These paths are a retry fence, never automatic deletion targets; malformed
metadata also blocks deletion. After manual resolution, another explicit delete
attempt rechecks the paths and can finish. Existing session records without this
optional field need no conversion.

Registry snapshots use a same-directory temporary file and atomic replacement,
preserving the previous snapshot if writing or replacement fails. Replacement
snapshots are created with mode `0o600` (owner read/write on POSIX), so successful
updates also restrict a previously broader registry file mode. This mode argument
does not configure Windows ACLs. Persisting a
new unresolved-path fence is a strict write: on failure DELETE returns HTTP 500
with the residual paths and explains that the fence is only in memory and may
not survive restart. Resolve that storage failure or recover the reported files
before restarting; a failed persistence attempt does not establish a durable
deletion guard.

The fence records observed failures; it is not a crash-recovery journal for an
interruption before that record is persisted or an atomic secure erase. Cleanup
does not erase external backups, provider-hosted history, or other independently
retained diagnostic/export data.

`DELETE /sessions/{id}` accepts the same optional `maintenance` body plus:

- `requireAcknowledgedHooks?: boolean`
- `worktreeCleanupPolicy: "discard" | "merge" | "preserve"`

Deletion and retained-worktree cleanup share a per-session operation lock within
one Runtime registry. An overlapping request returns HTTP 409 with
`code: "session_delete_busy"` before staging any files. The lock covers cleanup,
file finalization and pending-path persistence; it releases on success, retained
results and errors. Other session IDs are independent. A stale registry entry or
a refused unregister returns HTTP 409 with `code: "session_delete_conflict"`
instead of a completed deletion result. Refresh session state before retrying;
some cleanup may already have completed. This is an in-process coordination
boundary, not a lock between separate Runtime processes sharing storage.

For worktree-backed sessions, the runtime closes any attached worker first,
then either detaches the worktree and removes the session or returns
`status: "retained"` with machine-readable cleanup metadata when merge/discard
cannot be completed or when `preserve` intentionally keeps the worktree for
manual handling.

For attached native-provider sessions outside the worktree path, the runtime
also detaches the live worker before it verifies provider-owned cleanup so the
delete path does not re-check Cursor or similar native session state while the
session is still attached locally.

For delete responses, top-level `cleanup` is a flat alias of
`maintenance.cleanup` so transport-facing consumers can read terminal cleanup
results without having to unwrap the full lifecycle object after the session
record itself has been removed.

When a file-backed/discovered provider session is deleted, `cleanup` now also
surfaces:

- `providerDiscoveryDeleteMode: "full" | "registry_only"` so hosts can tell
  whether provider-side transcript/index artifacts were actually staged for
  cleanup
- `providerDiscoveryHydration` describing whether delete reused an existing
  `providerSourcePath`, resolved one from a registry-owned provider transcript
  locator, resolved one from a fallback scan, failed to resolve one, or could
  not complete the scan at all

`GET /providers/config` returns the configured provider topology for dashboards
or other clients that need to inspect provider-instance shape. Each instance
entry includes its backend kind (`cli`, `api`, `local`, or `agent`) plus any
transport or runtime metadata that applies to that backend.

This route is topology truth, not live usability truth. A configured instance
may still be unavailable because its CLI is missing, auth is broken, the target
is cooling down, or probe/compatibility checks are degraded. Hosts that need
"only truly usable choices right now" should treat `/providers/config` as input
to target resolution and pair it with `GET /diagnostics/providers` availability
state before rendering execution selectors.

The same response now also includes additive top-level `executionStrategies`
metadata. This reuses the runtime-owned strategy catalog already exposed by
`GET /diagnostics/runtime` and `GET /diagnostics/health`, so hosts can inspect
implemented versus compatibility-fallback strategy families without making a
second diagnostics request. The read model includes:

- `summary`: total family counts, supported versus fallback-only counts, and
  the compatibility default
- `strategies[*].requestSupport`: whether a family accepts explicit
  `requestedStrategy`, `acceptanceCriteria`, and `strategyContext`
- `strategies[*].contextSchema`: machine-readable bounded numeric keys and
  default sources for `strategyContext`

When a retained manual provider-evolution artifact exists for an instance, the
same instance entry also exposes additive `providerEvolution.latestArtifact`.
This reuses the retained artifact read model already surfaced on
`GET /diagnostics/providers`, so hosts can inspect the latest capability
snapshot/review without making a second provider diagnostics call. The same
bounded summary now also carries optional `runtimeMode` for CLI-backed probe
artifacts so hosts can tell whether the latest retained baseline came from a
native, WSL, or Docker target.

When a retained CLI compatibility evidence bundle exists for an instance, the
same instance entry also exposes additive `compatibilityEvidence.latestArtifact`.
This mirrors the same bounded retained-artifact summary from
`GET /diagnostics/providers`, so hosts can show the most recent degraded or
failed compatibility evidence without shelling out to the CLI list/read flow.

The same retained summary now also carries optional
`reviewContext.references[]` when a maintainer attached external release-note
or changelog URLs during manual probe generation or later retained-artifact
review updates. These references are additive review context and are kept
separate from the runtime-owned evidence bundle itself.

Each instance entry also exposes additive compact `metering` summary metadata:

- `status`: `ok` or `degraded`
- `summary`: operator-facing explanation of whether the target is currently
  under runtime-owned cooldown/block pressure
- `usageRecords`, `incidents`, `activeGuardrails`, `activeCooldowns`,
  `activeBlocks`: bounded counts for that resolved provider target;
  `usageRecords` is the number of usage observations recorded for it

This reuses the same runtime-owned metering service behind
`GET /diagnostics/runtime`, `GET /diagnostics/health`, and
`GET /diagnostics/providers`, but keeps the `/providers/config` copy compact so
selector/provider-topology reads can show temporary cooldown pressure without a
second diagnostics request.

For agent-backed instances, the same instance entry now also reuses the bounded
latest-session evidence read model from provider diagnostics:

- `latestSessionEvidence`: bounded recent work-product evidence when the
  runtime has a recent exact-target session or retained target-evidence entry
- `latestSessionActivity`: bounded recent remote tool/service activity for
  bridge-style targets that surface runtime-owned activity summaries

These summaries are additive host/operator hints, not a new agent-specific
inspection route. They reuse the same source/freshness fields as provider
diagnostics, including `source`, `observedAt`, and retained-store
`retainedAt` when the runtime had to fall back beyond a live session record,
and they now also preserve the same bounded `workspace` locator metadata.

Each instance entry also exposes additive `eventCapabilities` metadata for
host-side rendering decisions. This is runtime-owned capability truth for the
normalized event surface, not a raw upstream provider schema dump. The bounded
shape includes:

- `normalizedStream.text.mode`: `none`, `final`, `chunk`, `line`, `token`, or
  `unknown`
- `normalizedStream.text.stepwise`: whether the runtime expects incremental
  text updates rather than only a final message
- `normalizedStream.toolUse`, `toolResult`, `progress`, `reasoning`: whether
  the normalized runtime stream exposes those milestones as `none`, `derived`,
  `native`, or `unknown`
- `transcript.contentBlocks`: whether block-level transcript structure is
  absent, runtime-derived, native, or still unclassified
- `presentation.recommended`: runtime guidance for host rendering posture
  (`final_message`, `event_tape`, `content_blocks`, or `unknown`)
- `notes`: bounded operator/host-facing caveats for the target
- optional `validation`: latest retained provider-evolution probe validation
  metadata when such an artifact exists for the same target

Hosts can now decide whether to stay on a final-message UI, show an event tape,
or adopt the runtime-owned `content_block` transcript contract without
hard-coding provider-name heuristics.

Each instance entry now also exposes additive compact `modelCatalog` summary
metadata:

- `source`: best-known catalog source for that target (`dynamic`, `config`, or
  `static`)
- `defaultModel`: resolved default-model hint after runtime-owned active-config
  and configured-model fallback
- optional `defaultModelStatus`: current status of that resolved default-model
  entry when the bounded summary can determine it (`configured`, `available`,
  or `running`)
- `modelCount`: bounded count of entries in the best-known catalog
- `warnings`: additive discovery/auth/fallback warnings when the runtime had to
  stay on config/static truth
- `statusCounts`: bounded counts for `configured`, `available`, `running`, and
  `unknown` entries
- optional `cache`: only when a retained dynamic catalog is already cached for
  that target

This `modelCatalog` summary is intentionally bounded and does not force a new
live discovery round just because a caller asked for `/providers/config`. The
runtime reuses an already cached dynamic catalog when one exists, otherwise it
falls back to best-known config/static truth. That makes it suitable for
topology inspection, but not as a standalone proof that the target is currently
healthy. Use `GET /providers/models`, `GET /providers/{provider}/models`, or
`GET /providers/{provider}/models/advanced` when the caller explicitly wants
the full catalog payload and optional refresh semantics, and pair those reads
with provider availability truth when a selector must stay limited to usable
targets.
For CLI providers such as Cursor that still do not expose a stable
runtime-trustworthy model-listing seam, the same `warnings` array now carries a
bounded additive explanation that the runtime is intentionally staying on the
config/static fallback instead of pretending dynamic discovery exists.

Each instance entry also exposes additive `tooling` metadata:

- `source`: `runtime_local`, `provider_native`, or `provider_managed`
- `discoverable`: whether `cats-runtime` can enumerate a bounded tool policy
  for that target directly
- `sessionScopedOverrides`: whether later per-session permission settings can
  narrow the reported baseline
- `summary`: operator-facing description of who owns tool execution
- `observability`: bounded runtime truth about tool-catalog ownership plus
  whether the runtime can still observe tool-call events or runtime service
  updates for that target
- `profiles`: for API/local targets only, the runtime-local tool-profile catalog
  (`defaultProfile`, additive available-profile counts, and summary)
- `catalog`
  - for API/local targets, the runtime-local per-tool capability/access catalog
    (`toolCount`, bounded per-tool domain/mutating/read-only-compatible truth,
    full profile-access matrix, and resolved `defaultAccess` for the target's
    default profile)
  - for agent targets with remote discovery support, the bounded remote tool
    catalog advertised by the upstream runtime
- `policy`: for API/local targets only, the bounded runtime tool-profile
  inspection (`profile`, counts, and per-tool access classification) before any
  session-level permission narrowing

API/local instances also expose additive `apiRuntime` inspection metadata. This
is a bounded operator/read-model surface, not a new execution contract. The
object includes:

- `family: "api_runtime"`
- resolved `transport`
- `continuation` strategy/summary describing whether the runtime uses canonical
  transcript replay or a provider-specific optimization such as OpenAI
  `previous_response_id`
- `caching` strategy/summary describing provider-native cache/warm-state hints
  such as Anthropic prompt caching, Gemini cached-content reuse, or Ollama
  `keep_alive`
- `providerNativeTools` state/summary describing whether hosted provider tools
  remain deferred, are preconfigured through the payload template, or whether
  the target stays runtime-local-only for tool execution; when the runtime can
  see configured hosted tools it also returns bounded `configuredTools`
- optional `localModelLifecycle` for Ollama targets, describing the
  runtime-owned installed/running-model inspection seam while local pull/manage
  operations remain deferred

Each instance entry also exposes additive `continuity` metadata:

- `source`
  - `runtime_stateful`: `cats-runtime` owns the caller-visible session lifecycle
  - `provider_native`: the CLI provider owns native continuity ids while the
    runtime keeps remote-session state and remote cancel out of scope
  - `provider_managed`: an external agent runtime owns provider-managed session
    continuity while `cats-runtime` keeps the caller-visible facade local
- `resume`, `fork`, `permissions`: the resolved capability truth for the target
- `sessionMcpServers`: whether the target delivers per-session `mcpServers`
  sent on session create, resume and message
  ([SPEC-035](specs/SPEC-035-session-mcp-servers.md),
  [Session MCP servers](#session-mcp-servers)). It is `true` only for a CLI
  adapter that declares support (Claude Code, Codex, GitHub Copilot CLI) on an
  instance whose runtime is `native`. Docker/WSL instances and `api`, `local` and `agent` targets
  report `false`: the request field stays valid there, but the delivery report
  is `unsupported`.
- `providerManagedSessions`, `sessionKey`, `providerSessionState`,
  `remoteCancel`: bounded continuity affordances describing upstream-owned
  session state

Agent-backed instances now also expose additive `agentRuntime` inspection
metadata. This is a bounded operator read model, not a new session contract.
The object includes:

- adapter identity (`adapter`, `family`)
- resolved ACP profile metadata when applicable (`profile.id`, `profile.label`,
  `profile.family`, `profile.tier`)
- operator-facing `summary`
- resolved `endpoint`
- `transport` semantics (`kind`, `protocol`, `liveProbe`, `modelDiscovery`,
  `toolDiscovery`, `streaming`)
- outbound `request.headerNames`
- bounded `auth` inspection (`mechanisms`, configured credential slots)
- `continuity` truth for provider-managed session state and remote cancel support
- additive capability flags such as `probe`, `modelDiscovery`, `toolCatalog`,
  `effectiveToolCatalog`, `cancel`, `runtimeServices`, and `toolCallEvents`

`GET /providers/{provider}/tools` is the standalone runtime-owned tooling read
surface for one resolved target. It accepts:

- optional `?instance=<backend/id>`
- optional `?scope=catalog|effective` (`catalog` is the default)
- for `scope=effective`, either `?sessionId=<runtime-session-id>` or
  `?sessionKey=<logical-session-key>`

and returns the same bounded tooling summary without forcing hosts to fetch the
full provider topology:

```json
{
  "provider": "claude",
  "backend": "api",
  "instance": "sonnet",
  "target": "api/sonnet",
  "source": "runtime_local",
  "discoverable": true,
  "sessionScopedOverrides": true,
  "summary": "Runtime-managed local tools default to the 'standard' profile (29 tool(s)) before per-session permission narrowing.",
  "observability": {
    "catalog": "runtime_enumerated",
    "toolCallEvents": true,
    "runtimeServices": false
  },
  "profiles": {
    "defaultProfile": "standard",
    "availableProfiles": [
      {
        "profile": "standard",
        "totalTools": 29,
        "mutatingTools": 12,
        "readOnlyCompatibleTools": 22
      },
      {
        "profile": "extended",
        "totalTools": 32,
        "mutatingTools": 15,
        "readOnlyCompatibleTools": 22
      },
      {
        "profile": "read_only",
        "totalTools": 17,
        "mutatingTools": 0,
        "readOnlyCompatibleTools": 17
      }
    ],
    "summary": "Runtime-local tooling currently exposes 3 selectable profiles; the default target uses 'standard'."
  },
  "catalog": {
    "source": "runtime_local",
    "toolCount": 32,
    "summary": "Runtime-local tooling exposes 32 unique tools across the standard, extended, and read_only profiles. Per-tool defaultAccess reflects the 'standard' profile for this target.",
    "tools": [
      {
        "name": "inspect_paths",
        "domain": "filesystem",
        "mutating": false,
        "readOnlyCompatible": true,
        "defaultAccess": "full_access",
        "profileAccess": {
          "standard": "full_access",
          "extended": "full_access",
          "read_only": "full_access"
        }
      },
      {
        "name": "copy_file",
        "domain": "filesystem",
        "mutating": true,
        "readOnlyCompatible": false,
        "defaultAccess": "blocked",
        "profileAccess": {
          "standard": "blocked",
          "extended": "full_access",
          "read_only": "blocked"
        }
      }
    ]
  },
  "policy": {
    "profile": "standard",
    "permissionMode": "skip",
    "whitelistActive": false,
    "counts": {
      "total": 29,
      "fullAccess": 29,
      "previewOnly": 0,
      "blocked": 0
    }
  }
}
```

API/local targets now also include the same additive `apiRuntime` inspection
object used by `GET /providers/config` and `GET /diagnostics/providers`, so
hosts can inspect continuation, cache/warm-state, provider-native-tool posture,
and the runtime-local tool profile catalog alongside the tooling policy without
fetching a second provider read model.

For runtime-local filesystem mutation tools, `overwrite: true` is also
runtime-owned behavior rather than a raw passthrough to platform defaults.
`rename_file` and `copy_file` stage a bounded same-directory destination backup
before replacement, restore that backup if the replacement fails, and discard
the backup on success so hosts do not need to infer cross-platform overwrite
semantics from Node or OS behavior alone.

For CLI targets the route stays honest: it still returns `200`, but `source`
becomes `provider_native`, `discoverable` stays `false`, and no synthetic
runtime tool catalog is invented.

Agent targets now split into two cases:

- adapters without remote tool discovery support still return the bounded
  `provider_managed` summary only
- adapters with bounded discovery support (the first slices are OpenClaw
  `tools.catalog`, OpenClaw session-scoped `tools.effective`, and Agent SDK
  bridge provider-registry catalogs) return `discoverable: true`, set
  `observability.catalog: "provider_remote_enumerated"`, and may include an
  additive `catalog` object

The additive `catalog` object preserves provider ownership while giving hosts a
machine-readable remote inventory:

```json
{
  "source": "provider_remote",
  "status": "ready",
  "method": "tools_catalog",
  "summary": "3 tool(s) across 2 group(s) advertised by the OpenClaw gateway.",
  "toolCount": 3,
  "groupCount": 2,
  "groups": [
    { "id": "core", "label": "Core", "toolCount": 2 },
    { "id": "plugin:media", "label": "Media", "toolCount": 1 }
  ],
  "tools": [
    { "name": "read_file", "source": "core", "groupId": "core" },
    {
      "name": "share_image",
      "source": "plugin",
      "groupId": "plugin:media",
      "pluginId": "media",
      "optional": true
    }
  ]
}
```

When `scope=effective` is requested and the target supports session-scoped
effective tool inspection, the route also returns a `catalogContext` block and
switches the remote catalog method to `tools_effective`:

```json
{
  "catalogContext": {
    "scope": "effective",
    "sessionId": "runtime-session-1",
    "sessionKey": "task-123"
  },
  "catalog": {
    "source": "provider_remote",
    "status": "ready",
    "method": "tools_effective",
    "summary": "2 tool(s) across 2 group(s) available to the current OpenClaw session.",
    "toolCount": 2,
    "groupCount": 2,
    "groups": [
      { "id": "channel", "toolCount": 1 },
      { "id": "core", "toolCount": 1 }
    ],
    "tools": [
      { "name": "exec", "source": "core", "groupId": "core" },
      { "name": "send_message", "source": "channel", "groupId": "channel" }
    ]
  }
}
```

This session-effective slice is currently OpenClaw-specific. It depends on an
existing logical session context, so `scope=effective` requires a runtime
`sessionId` or caller-supplied `sessionKey`.

If a remote catalog probe is supported but temporarily fails, the route still
returns `200` and includes `catalog.status: "unavailable"` plus a bounded
error string instead of collapsing the entire tooling inspection surface.

For the same catalog-capable agent targets, `GET /diagnostics/providers?probe=live`
now also adds bounded remote tool-catalog validation under
`providers[].config.toolCatalog` plus a matching `tool_catalog_loaded` or
`tool_catalog_unavailable` diagnostic check. When session context is supplied
for a compatible target such as OpenClaw, the same diagnostics surface switches
that validation to session-scoped `tools_effective` instead of the broader
provider catalog. This keeps the heavier semantic
probe on the diagnostics surface while leaving `GET /providers/{provider}/tools`
as the full remote inventory read route.

For agent targets, the standalone tooling route also includes the same additive
`agentRuntime` inspection object used by `GET /providers/config` and
`GET /diagnostics/providers`, so hosts can inspect remote tool-call/service
observability, remote tool-discovery support, and request transport details
without fetching a second provider read model.

The same tooling route also exposes additive `continuity` metadata for the
resolved target, reusing the same summary shape as `GET /providers/config`.

For CLI backends, instance entries also expose runtime-owned `install` metadata
even before a probe has run. The `install` object includes:

- resolved execution platform (`windows`, `macos`, `linux`)
- provider family / binary name
- install prerequisites for the target runtime
- installer metadata (`installerId`, method, command, docs URL, restart hints)
- auth expectations (`requiredAfterInstall`, suggested env vars, interactive hint)
- PATH hints plus shell-persistence expectations for the target execution
  environment
- npm-global package / prefix hints where that provider family uses npm delivery

These install/setup fields are owned directly by `cats-runtime`; hosts do not
need `environment-bootstrap` present at runtime to read or act on them.

CLI entries also expose cached `compatibility` metadata once that target has
been primed by diagnostics or execution. When present, the compatibility object
mirrors the diagnostics summary view:

- `classification` and `status`
- `summary` and `checkedAt`
- selected compatibility `profile`
- version/runtime `fingerprint`
- machine-readable `attentionCodes`
- these compatibility codes are scoped to the compatibility engine summary and
  may therefore be narrower than `availability.attentionCodes`
- probe metadata (`mode`, `supportsLive`, `liveValidated`)
- cache metadata (`stale`, `ttlMs`, `ageMs`, `freshUntil`)
- additive `warnings`
- optional `evidence` artifact metadata for degraded or failed probes

Targets that have not been probed yet, plus non-CLI backends, return
`compatibility: null`. Non-CLI backends also return `install: null`.

All CLI light checks use command resolution and installation metadata. Setup,
execution preparation, and health/availability checks never execute provider
commands, including after metadata failures and even when live mode is requested.
Concurrent native npm checks with the same timeout can share one global
package listing. Each target uses its own entry, and later scans do not reuse
that listing.
Only `purpose=diagnostics` with `probeMode=live` runs compatibility commands.
A resolved command uses the best-known adapter with `degraded`, unverified
compatibility and no claimed help signature or live validation. It remains usable;
a missing command stays unavailable. ACP light checks likewise only resolve the
configured command. Background diagnostics do not launch dynamic model/tool
discovery. Actual user turns and explicit live diagnostics can execute providers.

`compatibility.fingerprint.version.source` is `package` for a version read from
npm installation metadata, `command` for observed CLI output, or `unknown` when
no version was detected. Package metadata alone does not prove command execution.

Some CLI entries may also expose runtime-owned `activeConfig` metadata when the
runtime can inspect provider-local configuration directly. The first slice is
Goose-specific and returns:

- `source: "goose_config"`
- `state`: `detected`, `partial`, `missing`, or `invalid`
- `configuredPath` plus host-readable `resolvedPath`
- inferred upstream `provider` / `model` when available

This metadata is additive. It does not replace setup/compatibility diagnostics,
but it gives hosts and playgrounds a runtime-owned hint about the provider's
current local default selection without reviving a sample-only shim route.

### Catalog data status and activation

The CLI Auggie scope supports `auggie.reasoning_effort` as a per-model enum. Values come from
that model's account-resolved `effortLevels` and are emitted as `--reasoning-effort`. No effort
default is inferred; an untouched explicit model selection initializes to its first listed value.
Rows without levels and custom model strings get no inferred control. This is an additive binding
within schema 2; existing resolved session bindings remain unchanged.

`GET /providers/catalogs` reports capabilities, availability, `catalogRevision`,
`activationId`, source, factory/override digests, origins and diagnostics.
`automaticSchema1Upgrade: true` advertises one-time conversion at writable Runtime
startup and explicit reload. `factorySnapshotRetirement: true` advertises that the
same step first retires an unmodified factory copy seeded by an older Desktop: a
shipped schema-1 factory example, the exact bytes Desktop recorded seeding, or a
schema-2 file that is still exactly the automatic conversion of such a copy. It is
backed up byte for byte and removed, so every scope adopts the factory. Edited files
are never retired. `upgrade.state` is `not_needed`, `completed` (with `fromSchema`,
`toSchema`, `backupPath`, `sourceDigest`, `candidateDigest`), `retired` (with
`reason` `factory_snapshot` or `converted_factory_snapshot`, `backupPath`,
`sourceDigest`), or `blocked` (with `message`). Status GETs never migrate.
Completed and retired status persist for that process; after restart the result
reports `not_needed`.
`POST /providers/catalogs/reload` accepts `{"expectedRevision":"<revision>"}`
(or null for unavailable state), requires the configured authentication and uses
the selected Runtime's file paths. It validates and atomically activates one
complete candidate; no provider discovery runs. Success reports the new revision,
activation and affected scopes. A revision conflict returns 409; invalid candidates
return 400 and retain the accepted snapshot. Invalid startup data requires a
compatible accepted snapshot or reports unavailable.

Basic/advanced catalog responses carry `catalogRevision` and `catalogActivationId`.
Clients must not combine mismatched revisions/activations or targets. Structured
new-session selections may send `catalogRevision`; stale values return 409 before
execution. Resumed sessions preserve recorded bindings.

The [soft-patch guide](provider-catalog-soft-patches.md) documents automatic and explicit
schema-1 conversion, CLI preview/apply with digest checks, backup and rollback. Discovery
refresh is separate from local-file reload.

`GET /providers/models` is the runtime-owned aggregate default-target catalog
route. It accepts additive `?refresh=1|true|refresh|force` semantics and
returns the same catalog payload shape keyed by configured provider name, using
each provider's default resolved target. This aggregate route serves the
current runtime snapshot, including cached/config/static truth when available,
and intentionally avoids forcing a slow live-discovery fan-out across every
configured provider. Use `GET /providers/{provider}/models` when you need
per-provider live discovery or explicit refresh behavior.

`GET /providers/{provider}/models` is the runtime-owned per-provider
best-known model catalog route. It accepts optional `?instance=<instance-id>`
plus additive `?refresh=1|true` cache-bypass semantics for manual re-read
after model or auth changes, and returns a structured catalog:

```json
{
  "provider": "ollama",
  "backend": "local",
  "instance": "local",
  "defaultModel": "qwen2.5-coder:7b",
  "source": "dynamic",
  "cache": {
    "servedFromCache": false,
    "cachedAt": "2026-03-19T12:00:00.000Z",
    "ttlSec": 60
  },
  "models": [
    {
      "id": "qwen2.5-coder:7b",
      "label": "qwen2.5-coder:7b",
      "default": true,
      "status": "running"
    }
  ],
  "warnings": []
}
```

This route answers "what model metadata does the runtime currently know for the
resolved target?" It does not, by itself, answer "is this target definitely
usable right now?" A target can return a valid catalog and still be degraded or
unavailable. Hosts that want truthful execution selectors should first filter
to usable targets with provider availability truth and only then fetch model
catalogs for those targets.

Catalog semantics:

- `source: dynamic` means runtime discovery succeeded for the resolved target.
  This now includes auth-ready remote API listings for OpenAI/Anthropic via
  `GET /v1/models`, Gemini/Google via `GET /v1beta/models`, local Ollama via
  `GET /api/tags` plus `GET /api/ps`, Pi CLI discovery, and agent-backed
  adapter `listModels()` hooks.
- `source: config` means runtime discovery was unavailable or failed and the
  result fell back to configured target metadata. For API targets, the runtime
  keeps this fallback when auth is not configured or when remote listing fails.
  In those cases, `warnings` now records the honest skip/failure reason instead
  of silently degrading.
- `source: static` means the runtime used the accepted effective data catalog. Full/shortlist scopes stay authoritative even during refresh; discovery does not reintroduce removed entries.
- `cache` is present only for `dynamic` results. Config/static fallbacks return
  `cache: null`. `cache.stale: true` is additive and means the runtime had a
  previously discovered dynamic catalog, the refresh attempt failed after the
  TTL window, and the route deliberately served the retained dynamic snapshot
  instead of dropping straight to `config` or `static`.
- `refresh=1|true|refresh|force` bypasses a still-fresh dynamic cache and
  forces a new dynamic discovery round only for a discovery-owned target. Invalid refresh values return HTTP `400`.
- `warnings` stays empty on clean discovery, and becomes additive when the
  runtime had to degrade gracefully. For example, dynamic discovery may still
  return `source: dynamic` with warnings if a secondary probe such as Ollama's
  running-model check fails, while a full discovery failure falls back to
  `config` or `static` with a warning instead of returning an empty success.
- HTTP-backed remote discovery is bounded with a 5-second timeout. Stalled
  OpenAI/Anthropic/Gemini or Ollama endpoints now degrade into warnings plus
  `config`/`static` fallback instead of hanging the request indefinitely.
- When a target already has a cached dynamic catalog, refresh failures after
  the TTL window now prefer that stale dynamic snapshot over an immediate
  config/static downgrade. Those responses keep `source: dynamic`, return
  `cache.stale: true`, and add a warning explaining that refresh failed and a
  retained catalog snapshot was served instead.
- `models[].status` is additive runtime metadata. Current values are:
  `running` for models that the runtime knows are already warm/loaded,
  `available` for dynamically discovered but not currently warm models, and
  `configured` when the runtime injected the configured default into the result
  because discovery did not report it.

Catalog provenance and target usability are intentionally separate. `source`,
`cache`, and `models[].status` describe what the runtime knows about model
metadata, not whether the provider target should be shown as selectable on
their own.

`GET /providers/{provider}/models/advanced` accepts the same additive
`?instance=<instance-id>&refresh=1` query semantics and reuses the same
underlying catalog refresh behavior before layering advanced selection/control
metadata on top.

Antigravity CLI catalogs expose seven model families and an applicable
`antigravity.effort` enum. Entry ids use each family's first verified executable
model id. Resolution combines entry and effort into the actual CLI model id (for
example, `gemini-3.1-pro-low` plus `high` resolves to `gemini-3.1-pro-high`).
When no effort is supplied, the first applicable value is used. This is UI/execution
initialization, not a provider default: no default marker or `controlDefaults`
is inferred. See [the evidence note](./research/2026-09-16-antigravity-model-picker-refresh.md).

Advanced `entries[].controlDefaults` contains that model's known control defaults
(for example, `{ "codex.reasoning_effort": "low" }`). `defaultSelection` describes
the target's default model/preset only; it must not be reused for other entries.
Selectors mark `entries[].default` and each selected entry's default enum value
with `(default)`. Switching models starts from the new entry's defaults; explicit
saved choices override defaults when reopening a selection. Preset defaults take
precedence over entry defaults. Missing metadata means no known default.

An optional `basis` says what the listed models were captured against:
`basis.channel` (`{ id, label }`) is the routing channel inside the CLI host
that every entry runs through, and `basis.plan` (`{ label }`) is the account
plan the list depends on. It is display-only: selectors show it read-only and
never send it as a control, and selection and execution ignore it. It is absent
when the catalog records none. See the
[SPEC-031 basis amendment](./specs/SPEC-031-provider-catalog-data-and-local-overrides.md#amendment-2026-09-29-catalog-basis).

A target can hold several captured lists, one per basis
([SPEC-045](./specs/SPEC-045-catalog-bases-per-channel-region-and-plan.md)).
`basis` may then also carry `id`, `region` (`{ id, label }`) and `plan.id`.

- `?basis=<id>` reads that basis. Without it the route returns the target's
  first basis. An unknown id returns `400` with `code: catalog_basis_unknown`;
  it never falls back to another basis.
- When the target has two or more bases, the result carries `basisId` (absent
  for an id-less first basis) and `bases`: one
  `{ id?, label, channel?, region?, plan?, cliVersion?, lastUpdated?, detected }`
  per basis in data order. `label` joins the channel, region and plan labels
  with ` · `. `detected` marks the one basis that matches the CLI sign-in on
  the Runtime's host, read only from CLI output or non-secret markers (never a
  credential). The only source so far is Kimi's `<KIMI_CODE_HOME>/region`
  file, matched against `basis.region.id` for a local native instance. No
  match, several matches or no source marks none. Runtime never applies
  detection itself: a request without `basis` still reads the first basis, and
  Playground and Desktop start a new selection on the detected one.
- Every catalog backed by a scope carries `capture` (`{ cliVersion?, lastUpdated? }`).
- `modelSelection.basisId` names the basis of a structured selection; without
  it the selection means the first basis. A plain `model` string is looked up
  in every basis in data order. `modelResolution.basisId` records the basis the
  entry resolved in. A plan or region basis never changes execution arguments.
  `POST /sessions` and `POST /sessions/{id}/fork` answer a `basisId` the target
  does not have with `400` and `code: catalog_basis_unknown`; other rejected
  selections keep a plain `400`.
- `GET /providers/catalogs` advertises `catalogBases: true`. The MCP
  `provider_advanced_models` tool accepts the same `basis` input.

The same usability warning applies to the advanced route: advanced entries,
presets, and controls are runtime-owned model metadata, not a guarantee that
the underlying target is currently healthy. Selector UIs that must only show
truly usable choices should combine advanced catalog reads with provider
availability truth instead of treating advanced metadata as a liveness check.

Error semantics:

- Unknown providers or invalid instance/target selectors return HTTP `400`.
- Resolution failures include a stable `code` field:
  `provider_not_configured`, `multiple_targets_configured`, `unknown_target`,
  `ambiguous_instance`, or `unknown_instance`.
- Unexpected runtime failures still return HTTP `500`.

The first slice supports:

- dynamic discovery for `ollama`
- dynamic discovery for `pi` via the runtime-owned `pi --list-models` helper,
  normalized into canonical `provider/model` refs
- dynamic discovery for `kilo` via the runtime-owned `kilo models` helper,
  normalized into canonical `provider/model` refs
- dynamic discovery for `opencode` via the runtime-owned `opencode models`
  helper, normalized into canonical `provider/model` refs and forwarding
  runtime `refresh=1` cache-bypass requests to upstream `--refresh`
- dynamic discovery for `agent_sdk_bridge` targets whose adapter exposes
  `listModels()`
- dynamic discovery for `openclaw_gateway` targets via gateway `models.list`,
  normalized into canonical `provider/model` refs
- static compatibility for `kiro`
- config or curated static fallback for the remaining configured providers

`GET /pool/status` returns aggregated runtime status for all active backend
managers, including `cli`, `api`, and `agent`.

`GET /discovery/status` returns background discovery policy/status metadata for
runtime-backed discovery families. It currently reports:

- `wsl`: WSL discovery policy/status for Cursor and Kiro
- `docker`: Docker discovery policy/status for Docker-backed native discovery targets
- `lan`: additive LAN peer discovery status, registry counts, and discovery-adapter state

### LAN Peer Discovery and Execution Routing

```text
GET  /peers
GET  /peers/{peerId}
GET  /diagnostics/peers
POST /peer/executions
```

`GET /peers` returns the bounded peer registry read model. By default it only
returns live peers. `?includeStale=true` adds stale entries. When peer
execution admission control is enabled, the response also includes an additive
`guardrails` summary with current auth-throttling, inbound-capacity totals, and
bounded replay-protection counters. It now also includes an additive `network`
summary describing the local advertised endpoint posture, whether peer
shared-secret auth is configured, and whether discovered peers are TLS,
trusted-LAN plaintext, or externally exposed plaintext endpoints.

Example response shape:

```json
{
  "count": 2,
  "query": {
    "includeStale": false
  },
  "discovery": {
    "enabled": true,
    "status": "running",
    "localPeerId": "desk-a",
    "registry": {
      "total": 2,
      "self": 1,
      "remote": 1,
      "alive": 2,
      "stale": 0,
      "trusted": 1,
      "unknown": 0,
      "rejected": 0
    }
  },
  "network": {
    "summary": "Peer endpoints are plaintext HTTP on loopback/private/LAN addresses; keep peer routing inside a tightly trusted network or add TLS.",
    "auth": {
      "sharedSecretConfigured": true,
      "sharedSecretCount": 1
    },
    "local": {
      "endpoint": "http://127.0.0.1:3110/",
      "classification": "trusted_lan_plaintext",
      "level": "attention"
    },
    "peers": {
      "total": 1,
      "tls": 0,
      "trustedLanPlaintext": 1,
      "externalPlaintext": 0,
      "unresolved": 0,
      "attention": 1,
      "warning": 0
    }
  },
  "peers": [
    {
      "identity": {
        "peerId": "desk-b",
        "displayName": "desk-b",
        "advertisedUrl": "http://10.0.0.9:3110"
      },
      "trust": {
        "state": "trusted",
        "reason": "configured_trust"
      }
    }
  ]
}
```

`GET /peers/{peerId}` returns one peer detail record. Unknown peer ids return
`404`. When peer execution admission control is enabled, the detail response
also includes additive `guardrails.inboundExecutions` plus
`guardrails.replay` state for that peer, including whether a peer-specific
quota override is active. It now also includes `network.summary` plus a
peer-specific `network.peer` posture record so operators can tell whether the
selected peer is TLS-fronted, trusted-LAN plaintext, externally exposed
plaintext, or missing a stable advertised endpoint.

`GET /diagnostics/peers` is the host-facing peer diagnostics summary. It
combines the LAN discovery snapshot, registry summary counts, the current
bounded peer list, and a bounded `guardrails` diagnostics snapshot for peer
auth throttling, inbound execution admission, and replay-protection state
without changing the semantics of `GET /health`. It now also includes a fuller
`network` snapshot with per-peer posture entries for operator diagnostics.

`POST /peer/executions` is the dedicated runtime-to-runtime execution contract.
It is not a general host route and it does not replace the existing session
ownership routes.

Request shape:

```json
{
  "caller": {
    "peerId": "desk-a",
    "sessionId": "session-123",
    "runId": "run-123",
    "traceId": "trace-123"
  },
  "target": {
    "provider": "codex",
    "backend": "api",
    "instance": "main",
    "model": "gpt-5.4"
  },
  "workspace": {
    "mode": "none"
  },
  "turn": {
    "message": "Draft the implementation plan."
  }
}
```

Route semantics:

- supports both `Accept: application/x-ndjson` and `Accept: text/event-stream`
- requires peer auth via `Authorization: Bearer <shared-secret>` plus
  `x-cats-peer-id`
- accepts additive `x-cats-peer-timestamp` and `x-cats-peer-nonce` headers and
  binds them into `x-cats-peer-signature: sha256=<hmac>`
- fails closed when peer auth/trust checks fail
- rejects stale timestamps with `401 peer_auth_stale`
- rejects replayed nonces with `409 peer_auth_replayed`
- rate-limits repeated auth failures per caller key and returns `429
  peer_auth_rate_limited` when the bounded failure window is exceeded
- applies bounded inbound admission control and returns `429
  peer_execution_rate_limited` when a caller exceeds configured peer-execution
  concurrency; rejection details now include `overrideApplied` when a
  peer-specific quota override was responsible for the tighter limit
- returns normalized streamed events, with additive `metadata.peerExecution`
  on the callee and additive `metadata.peerRouting` on the caller relay path
- stays execution-only: the callee does not become owner of the caller-visible
  session, wakeup, browser, or worktree lifecycle

Topology notes:

- the current slice supports a bounded small-LAN mesh shape where multiple
  runtimes can discover one another and route directly peer-to-peer
- there is no central coordinator requirement for direct peer execution
- trust is not transitive, discovery does not imply trust, and there is no
  gossip-based propagation of peer state
- this is not a full cluster manager: no transparent failover, no cross-node
  session ownership transfer, and no remote workspace/browser/wakeup ownership
- request-body integrity and freshness are protected with a shared-secret HMAC
  plus nonce/timestamp replay resistance, but per-peer credentials and
  stronger network transport assumptions are later follow-up, not solved by v0
- operators may also configure additive `CATS_RUNTIME_PEER_LIMIT_OVERRIDES`
  per trusted peer id for tighter auth-failure, inbound-concurrency, or replay
  nonce ceilings without changing the global defaults

Peer-routing failure events are additive. Streamed `error` events may include:

```json
{
  "type": "error",
  "text": "Peer execution failed before completion.",
  "metadata": {
    "peerRoutingFailure": {
      "code": "peer_execution_rejected",
      "message": "Peer execution failed before completion.",
      "retryable": false,
      "peerId": "desk-b",
      "status": 409
    }
  }
}
```

### Native Session Discovery

```text
GET  /auggie/sessions
POST /auggie/sessions/discover
GET  /codex/sessions
POST /codex/sessions/discover
GET  /cursor/sessions
POST /cursor/sessions/discover
GET  /kiro/sessions
POST /kiro/sessions/discover
GET  /kimi/sessions
POST /kimi/sessions/discover
GET  /kilo/sessions
POST /kilo/sessions/discover
GET  /opencode/sessions
POST /opencode/sessions/discover
```

The provider-native endpoints for Auggie, Cursor, Kilo, Kimi, Kiro, OpenCode, and
Codex accept an optional `instance` query/body field so callers can target a
specific configured provider instance. `"default"` is accepted as an alias for
each provider's configured default instance. Unknown instance IDs return `400`.

For manual WSL-backed discovery, `POST /cursor/sessions/discover` and
`POST /kiro/sessions/discover` also accept:

```json
{
  "cwd": "C:/repo",
  "instance": "ubuntu",
  "startIfNeeded": false
}
```

When `startIfNeeded` is `false`, the runtime will skip waking a stopped WSL
distro and return any sessions it can inspect without starting WSL. The default
remains `true`.

`GET /kiro/sessions` and `POST /kiro/sessions/discover` enumerate Kiro's V3
session store (`sessions_dir`, default `~/.kiro/sessions`) inside the
instance's runtime and report V3 sessions only, with each session's title as
`summary`, its recorded `model` and the number of user prompts as
`messageCount`. Deleting a runtime session removes the Kiro session through
`kiro-cli chat --delete-session`.

### Agent Session Discovery

Configured agent instances are listed automatically on startup. By default
later listings are at least one minute apart, because each one starts an agent
process, and grow to 30 minutes apart while idle. Native CLI polling runs at
the five-second base interval and backs off to one minute. The interval
reported by discovery status is the base interval. An explicit positive
`CATS_RUNTIME_NATIVE_DISCOVERY_INTERVAL_MS` sets a fixed interval. Zero
disables both types of background scan.

When adaptive polling is enabled, reset, resume, delete and scheduled wakeup
of a closed external session first check its target if the last complete
listing is older than the base interval. This check never prunes the registry.
For HTTP controls, active or unconfirmed sessions return HTTP 409.
`POST /sessions/discover` performs an explicit scan of every configured agent
instance, including instances that are not the provider's default target.

```text
POST /agent/sessions/discover
```

The agent-backend counterpart to the provider-native routes above. Those read a
CLI's own on-disk session store; this one asks an ACP agent what sessions it
already owns. One route serves every agent family rather than one route per
provider, because the capability is negotiated at the protocol level:

```json
{
  "provider": "devin",
  "instance": "acp",
  "group": "optional-group"
}
```

`instance` defaults to the provider's configured default target, which must
resolve to the `agent` backend — a CLI-backed provider returns `400` and is
directed at its own discovery route.

The runtime calls `session/list` only when the agent's `initialize` response
advertises `agentCapabilities.sessionCapabilities.list`. An agent without it is
reported rather than probed:

```json
{
  "provider": "devin",
  "backend": "agent",
  "instance": "acp",
  "supported": false,
  "summary": "ACP target 'devin/acp' does not advertise session enumeration.",
  "discovered": 0,
  "imported": 0,
  "sessions": []
}
```

When it is supported, each entry is imported into the session registry with
`providerBackend: "agent"`, mapping the agent's `sessionId`, `cwd`, `title`, and
`updatedAt` onto the runtime's `providerSessionId`, `cwd`, `summary`, and
`lastActivity`. Discovery never issues `session/new`, so enumerating sessions
does not create one. Verified against Devin 3000.5.20.

Devin 3000.11.3 model selection offers every family except fusion and the legacy `MODEL_*` UIDs,
with Reasoning Effort and Speed controls that choose the exact variant UID
([full catalog](./research/2026-10-14-shortlists-to-full.md)), plus custom raw model strings.
On its executable ACP stdio target, a selected model is applied with
`session/set_config_option` (`configId: "model"`) after new/load and permission-mode
pinning, before prompting. Effort is encoded in the model UID. A rejected model
stops the turn; an omitted model leaves the provider's current model unchanged.

ACP enumeration follows `nextCursor` until all pages have been read. Failed or
invalid pages do not import/prune a partial result. For agents that advertise
listing but not deletion, `DELETE /sessions/{id}` fails and keeps the registry
entry: closing the agent session alone would make it reappear on the next scan.

File-backed Cline, Grok, and Muse sessions are discovered at startup and on file
changes. Muse history uses transcript parser `muse_native`, with durable
run-start and committed assistant text from the provider's `session.jsonl`.

## Error Responses

Errors use this format:

```json
{
  "error": "Human-readable message"
}
```

Some errors add a machine-readable `code`, for example
`skill_content_profile_conflict` (409), `guardrail_blocked` /
`guardrail_cooldown`, and `provider_session_unavailable` (410, see
[Provider session unavailable](#provider-session-unavailable)).

## Notes

- The public contract is served directly by `cats-runtime`
- The dashboard at `/` is intentionally unauthenticated for local use
- `GET /health` now exposes startup metadata so local supervisors can confirm
  mode, PID, and bound address over the HTTP boundary
- Provider-specific capabilities still differ; not every provider supports
  resume, fork, or permission enforcement in the same way
- API-backed and local-model sessions currently use runtime-hosted local tools
  for filesystem search/read/write and shell execution
- `GET /discovery/status` reports the configured WSL discovery policy plus the
  current background scan state for WSL-backed Cursor/Kiro discovery; when a
  provider has multiple WSL instances, the payload keys are `provider@instance`
- File-scanned providers (`claude`, `codex`, `copilot`, `pi`, `auggie`) now
  discover external sessions per configured provider instance as well
- File-backed provider paths are resolved on the host. On Windows, WSL-backed
  file providers may use Linux-style paths such as `~/.codex/sessions`; the
  runtime translates them to host-readable `\\wsl$\Distro\...` paths
  automatically
- API-key and Ollama execution now live under `src/backends/api` without
  requiring a second inbound service
- External agent runtimes such as OpenClaw now live under
  `src/backends/agent` while preserving the same session API
- Runtime-managed session history now carries reusable bootstrap/output fields
  such as `sessionKey`, `instructions`, `context`, `outputDir`, and surfaced
  `artifacts`

---

*Last updated: 2026-04-20*

## Reference media contract 3

The existing image service additionally accepts immutable references and emits image/video receipts.
See [SPEC-044](specs/SPEC-044-reference-media-generation.md) for source upload, operations,
limits and compatibility; [ADR-053](decisions/053-extend-media-receipts-with-immutable-references.md)
keeps provider execution and capacity in Runtime and post/delivery ownership in Platform.
