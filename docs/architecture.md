# System Architecture

> Current architecture for the embedded `cats-runtime` service.

## Overview

Native provider interactions are owned by a bounded in-memory store per worker
generation. Codex maps native callbacks into typed prompts; Runtime authenticates
snapshot reads and revision/idempotency-checked replies, which write directly to
the same live child without entering its model-turn queue. Abort signals and
deadlines invalidate callbacks. Streams contain redacted receipts only, so hosts
reconcile pending prompts through the authenticated snapshot endpoint. Platform
and Bot remain responsible for their own request UI and ownership checks. See
[SPEC-039](specs/SPEC-039-provider-session-capabilities-and-interactions.md).

Native Codex targets advertise the versioned interaction/policy APIs before session
creation. Opted-in policies either inherit provider configuration under an admitted
ceiling or request explicit access, network and approval settings. Effective cwd,
writable roots and policy are checked before a model turn; later grants are checked
again at delivery. A protected admission sidecar retains only the requirement to
renegotiate after restart, never live callbacks or answers. Same-worker control
requests provide bounded, paginated MCP inventory without starting a model turn.
Catalog discovery does not prove nested tools, browser targets or desktop helpers
are available, and does not count as successful tool invocation.

Managed skill content is bounded by the executing artifact's release/preview
manifest, independent of signing, provider choice or caller-selected catalog
roots. Runtime enforces discovery and delivery policy, journals preview exposure
before handing over content, and stamps host-owned hydration provenance. Release
execution admits only verifiably clean contexts; workspace markers and retained
native aliases cannot silently carry preview instructions across the boundary.
See [PLAN-041](plans/PLAN-041-preview-skill-content-policy.md) for compatibility,
recovery, peer admission and the remaining Desktop staging work.

`cats-runtime` now runs as a single service. The CLI runtime that previously
lived behind the `agent-fleet` HTTP boundary has been ported into this repo and
organized under `src/backends/cli`, while API-key and local-model execution now
live under `src/backends/api`, and external agent runtimes such as OpenClaw now
live under `src/backends/agent`.

Provider execution topology now comes from the resolved `providers.yaml`
config (default `~/.cats/runtime/config/providers.yaml`) when present. That file maps
each provider to one or more named instances, and each instance
maps to an execution environment such as `native` or a specific WSL distro.
File-backed providers still discover sessions from the host process, so their
discovery paths are resolved as host filesystem paths rather than
environment-relative guest paths.

Gateway connection edits use the revision-checked provider-selection boundary. Hosts send
OpenClaw tokens as write-only patches; Runtime stores them with their private instance
configuration, atomically activates the change and uses it for Gateway authentication after
restart. Public setup/diagnostic models expose capability and configured-status booleans,
never the credential. Empty UI input preserves the value, explicit null clears inherited
tokens, and changing the Gateway authority cannot silently forward an old credential.

When no valid `providers.yaml` exists, the runtime enters **bootstrap mode**.
In this mode the runtime starts a provider-first setup surface instead of the
session-centric dashboard, and normal session/execution routes are blocked
until the operator completes provider setup. See ADR-021 and SPEC-017.

The architectural split is:

- `core`: shared runtime config and stable types
- `core/bootstrap`: standalone bootstrap service layer (provider universe,
  machine detection, setup state, config generation)
- `core/workspace`: runtime-owned shared/isolated/worktree workspace lifecycle helpers
- `startup`: process-level startup mode, readiness, and lifecycle helpers
- `backends`: execution implementations for CLI, API/local, and agent targets
- `core/browser`: runtime-owned browser/session/page contracts plus preview helpers
- `backends/browser`: pluggable browser driver implementations
- `core/wakeup`: runtime-owned scheduled wakeup substrate and persistence
- `http`: inbound transport and route wiring

### Usage Versus Account Quota (Cached Snapshot and Manual CLI Queries)

Execution metering currently holds a bounded in-memory view of observed turns,
incidents, and guardrails. It is neither a durable billing ledger nor a complete
provider account balance. Normalized account/window allowance must remain a
separate runtime-owned read model with evidence, freshness, native units, and
explicit unknown/unsupported states. Shared accounts must not be counted once
per configured CLI instance, and token totals must not be subtracted from an
unrelated subscription allowance.

Usage in `cats-apps` consumes sanitized snapshots through the
`cats-platform` App host, not provider credentials or runtime-internal classes.
The stable `/usage/snapshot` API and separate `/usage/refresh` POST for native
Codex/Copilot/Claude/Antigravity/Kiro/Grok/Muse CLI account reads are implemented. Cats never
extracts CLI credentials or calls provider APIs directly; each quota-only CLI
process owns authentication. Kiro credit/date and Muse Windows zero-turn TUI
mapping are live-verified; Grok billing currently lacks numeric allowance and
remains unavailable. Muse uses an existing winpty helper and bounded built-in
input, with no model fallback; native reset text is optional without an invented
instant. See [Grok/Muse evidence](research/2026-10-15-grok-muse-account-quota.md). Scheduled polling,
verified account linkage and durable history described in
[ADR-038](./decisions/038-separate-execution-usage-from-provider-account-quota.md),
[SPEC-029](./specs/SPEC-029-provider-account-quota-and-usage-snapshots.md), and
[PLAN-038](./plans/PLAN-038-provider-account-quota-and-usage-snapshots.md) remain
planned. Quota-only reports are retained separately; normalized quota windows
preserve their observation/reset times and remain unverified account linkage.
Existing execution guardrail behavior remains independent of the dashboard.

### Bootstrap Three-Layer Model

The standalone provider bootstrap separates three concerns:

1. **Provider universe** — runtime-owned knowledge shipped with `cats-runtime`
   (provider families, probe logic, install metadata). Does not depend on config.
2. **Machine detection** — runtime-owned observations, scoped to selected
   targets. Completed results retain their observation times; they are not
   live availability guarantees.
3. **Enabled config** — operator intent about which targets Cats may use,
   independently of detection. Persisted as `providers.yaml` (ADR-039).

`BootstrapService` in `src/core/bootstrap/` orchestrates all three layers
through a single shared service. The provider setup page and future CLI adapter
are thin UI adapters over these services.

Setup artifacts:

```text
<dataDir>/setup/
  setup-state.json
  provider-scan.json
  provider-manual-scan.json
  provider-observations.json
```

The observation archive retains one last completed result per exact target and
a private configuration digest. Setup reads project it as unchanged, changed,
or not selected without probing. Selection edits preserve matching evidence;
changed commands/endpoints require detection, and unselected history cannot
authorize work. Scan snapshots and late-result admission remain revision-scoped.

`SetupDiagnosticService` now also reuses the same shared repair-summary builder
behind `GET /setup-state`, so persisted setup reports and live setup-state reads
carry the same operator-facing preferred-scan, next-action, and action-list
truth instead of drifting into separate bootstrap follow-through models.

Runtime-managed skills now sit at the shared runtime layer rather than inside
product shells or ad-hoc prompt helpers. The runtime:

- validates execution-ready family-organized `runtime-skills/**/SKILL.md` packages
- resolves requested runtime skill ids into session-owned metadata
- chooses a backend-aware delivery mode (`filesystem`, `instructions`, `none`)
- injects instruction delivery into prompt-driven CLI, Pi/API, and agent
  execution paths while preserving session-vs-turn instruction layering
- persists requested/resolved/applied skill state into session inspection and
  history surfaces
- exposes a standalone runtime-owned versioned filterable library read seam at
  `GET /skills/catalog`
- projects compact skill-library diagnostics truth including a catalog
  fingerprint, cache counts, and the active bounded discovery guards through
  runtime diagnostics

## Architecture Diagram

```text
┌──────────────────────┐
│   cats / crew-chat   │
└──────────┬───────────┘
           │ stable HTTP contract
           ▼
┌───────────────────────────────────────────┐
│               cats-runtime                │
│  http routes + auth + streaming          │
│  core contracts + config + tools         │
│  backends/cli session pool + discovery   │
│  backends/api transport + tool loop      │
│  backends/agent adapter runtime          │
└──────────┬────────────────────────────────┘
           │ subprocess / local files / remote APIs / local APIs / agent gateways
           ▼
┌───────────────────────────────────────────┐
│ Claude / OpenAI / Gemini / Ollama APIs   │
│ Claude / Codex / Gemini / Kiro / Cursor  │
│ Auggie / Kilo / OpenCode local runtimes  │
│ OpenClaw / Agent SDK bridge runtimes     │
└───────────────────────────────────────────┘
```

## Protocol Layering

`cats-runtime` now has three distinct integration directions that should not be
collapsed into one transport story:

1. **Client-to-runtime**
   External products or IDEs consume `cats-runtime` through runtime-owned
   transports such as the primary HTTP API and the bounded ACP facade under
   `src/acp/` plus `src/http/routes/acp.ts`.
   Today, the ACP facade has two carrier shapes:
   - HTTP `/acp` for control-plane/session lifecycle methods plus
     `session/prompt` over `Accept: application/x-ndjson`
   - direct stdio ACP for bidirectional `session/prompt` plus `session/update`
   ACP-created sessions still map onto the runtime's own session registry and
   `/sessions/:id/messages` execution path, so any later peer-routing decision
   remains a runtime-to-peer / A2A concern below the ACP layer rather than a
   second client-facing transport. ACP clients can now request that downstream
   runtime-to-peer decision explicitly through `_meta.catsRuntime.routing` on
   `session/prompt`, but the actual peer execution still stays on the separate
   A2A/runtime-to-runtime layer.
2. **Runtime-to-provider**
   `cats-runtime` consumes provider runtimes through `backends/cli`,
   `backends/api`, `backends/local`, and `backends/agent`, including the new
   `agent/acp` path for ACP-compatible external agent runtimes.
3. **Runtime-to-peer**
   `cats-runtime` can route work to peer runtimes over the peer-execution / A2A
   direction. This remains conceptually separate from ACP. ACP is the client
   layer; A2A is the peer/runtime layer.

Current truth:

- ACP is live inside the runtime in both directions:
  - provider-side under `backends/agent/adapters/acp`
  - runtime-facing under `src/acp/`
- the runtime-facing ACP facade is intentionally bounded rather than feature
  complete
- the current repo still documents A2A as a pilot/example layer rather than a
  released public Agent Card surface

## Internal Layout

```text
skills/                    # developer-maintenance packages
runtime-skills/            # shipped product packages, grouped by family
src/
  startup.ts
  core/
    config.ts
    models/
    browser/
    peers/
    providerActiveConfig.ts
    provider-install/
    skills/
      catalog.ts
    dotenv.ts
    providerCatalog.ts
    progress.ts
    runtime/
    workspace/
    tools/
    types.ts
    usage/
    wakeup/
    management/
      adapters/
        github/
        zeabur/
        stub/
      cli.ts
      config.ts
      diagnostics.ts
      operations.ts
      RuntimeManagementService.ts
      types.ts
  backends/
    browser/
    agent/
      adapters/
      runtime/
      types.ts
    api/
      runtime/
      transports/
    cli/
      auggie/
      cursor/
      discovery/
      kilo/
      kiro/
      opencode/
      pool/
      providers/
      runtime/
  http/
    app.ts
    auth.ts
    routes/
    streaming.ts
  mcp/
```

## Components

### `src/http`

- Exposes the public `cats-runtime` HTTP API
- Serves the embedded dashboard UI from `/`
- Serves the embedded multi-agent playground sample from `/playground`
- Injects the shared runtime UI foundation (`src/http/ui/shared.ts` via
  `src/http/uiInjector.ts`) into all three runtime-owned pages (dashboard,
  playground, provider-setup). The shared foundation provides canonical CSS
  design tokens, provider badge styles, and a thin browser-side `CatsUI`
  helper (auth headers, fetch wrapper, badge rendering) so the pages stop
  duplicating theme variables, fetch logic, and provider color definitions.
- Treats `provider-setup` as a workflow surface rather than a prose-heavy
  bootstrap form: the sidebar now carries a compact setup rail (`Providers`,
  `Configured Targets`), while the main workspace owns scan/apply interaction
  and configured-target inspection as distinct operator tasks.
- Injects a scan & repair panel (`src/http/dashboardScanPanel.ts`)
  into the dashboard, allowing operators to trigger `POST /setup-scan`
  with `manual: true` and view provider status inline without editing YAML
- Applies optional bearer auth
- Streams turn output as SSE or NDJSON
- Projects additive runtime-owned `content_block` snapshots on streamed turn
  routes so hosts can render stable live transcripts without parsing
  provider-native raw block schemas
- Applies additive metering observation and execution guardrail preflight on
  streamed message turns
- Exposes additive peer registry and diagnostics reads at `GET /peers`,
  `GET /peers/{peerId}`, and `GET /diagnostics/peers`
- Keeps peer guardrail visibility additive: lightweight admission summaries on
  peer read routes and bounded auth-throttle/inbound-capacity/replay detail on
  diagnostics routes, including whether a tighter per-peer quota override is
  active
- Exposes the dedicated runtime-to-runtime `POST /peer/executions` contract and
  additive `routing` handling on `POST /sessions/{id}/messages` while keeping
  caller-visible session ownership local
- Applies bounded peer-only auth throttling and inbound execution admission
  control before handing work to the callee-side execution seam
- Exposes startup/readiness metadata at `GET /health`
- Exposes aggregate runtime + provider health at `GET /diagnostics/health`
- Exposes runtime/host diagnostics at `GET /diagnostics/runtime`
- Exposes additive ACP coexistence summaries on `GET /diagnostics/runtime` and
  `GET /diagnostics/health` so hosts can distinguish the runtime-facing ACP
  facade from provider-side `agent/acp` transports and the separate runtime-to-
  peer A2A layer without inferring those boundaries from other route families
- Exposes provider availability plus CLI compatibility diagnostics at
  `GET /diagnostics/providers`, including live API/local transport-native
  auth/model probes, additive OpenClaw gateway health-snapshot details, and
  Agent SDK provider-registry/model-visibility checks plus bounded probe-session
  lifecycle validation when `probe=live`, plus a loopback-only bounded Ollama
  `GET /api/tags` reachability check during the default `probe=light` path
- Reuses the same agent-backend runtime options for OpenClaw gateway
  `models.list` discovery, so provider model catalogs and diagnostics can
  expose canonical `provider/model` refs instead of config-only fallback data
- Exposes additive backend-neutral `continuity` summaries on
  `/providers/config`, `/providers/{provider}/tools`, and
  `/diagnostics/providers` so hosts can read session ownership semantics
  without inferring them from backend names
- Exposes runtime-owned host-facing `eventCapabilities` truth on
  `/providers/config` so products can choose final-message, event-tape, or
  future content-block rendering without re-deriving provider behavior from
  names or research notes
- Exposes additive agent-target inspection read models on `/providers/config`
  and `/diagnostics/providers` so operators can read adapter family, transport
  semantics, resolved ACP profile/tier identity when applicable, auth surface,
  provider-managed continuity, and bounded capability truth without inferring
  them from provider names; live agent diagnostics also project
  adapter-specific `config.liveProbe` summaries instead of only generic probe
  status text
- Exposes runtime-owned browser session/page routes with pluggable driver
  metadata, normalized `browser_page` preview surfaces, aggregate browser
  summary reads, explicit in-place page navigation/update, and explicit
  cleanup for both closed sessions and idle retained ready sessions whose
  known pages are already closed
- Reuses the same browser summary read model on `GET /diagnostics/runtime` and
  compact `GET /diagnostics/health` aggregates so packaged hosts can inspect
  preview backlog without separately polling `/browser/summary`
- Reuses the retained-worktree maintenance read model on
  `GET /diagnostics/health` so packaged hosts can poll for retained cleanup
  backlog without fetching the full `/diagnostics/runtime` snapshot
- Exposes the standalone runtime-owned versioned filterable skill catalog at
  `GET /skills/catalog`
- Exposes runtime-owned delivery execution routes such as delivery audit,
  artifact publication, repo status, commit, and push without embedding
  product-level delivery governance policy
- Exposes runtime-owned scheduled wakeup routes, including UTC cron-like
  recurrence, without pretending the runtime already owns full product workflow
  or heartbeat scheduling
- Reuses the same wakeup substrate for runtime diagnostics, exposing the
  aggregate summary plus bounded due/failed request samples on
  `GET /diagnostics/runtime`
- Exposes the additive MCP facade with authoritative execution on `POST /mcp`
  plus a repo-local stdio proxy helper at `node build/runtime/bin/mcp.js` for
  stdio-only hosts

### `src/mcp`

- Owns the runtime MCP facade implementation
- Maps JSON-RPC methods such as `initialize`, `ping`, `tools/list`, and
  `tools/call` onto runtime-owned services and read models
- Reuses the same runtime-owned skill catalog read seam for curated MCP skill
  inspection instead of inventing a second skills surface
- Reuses existing session inspection, session mutation, workspace substrate,
  and delivery primitives instead of inventing a second execution stack
- Keeps `POST /mcp` as the authoritative execution owner inside the primary
  runtime process
- Supports Content-Length framed stdio transport through a thin proxy path so
  `node build/runtime/bin/mcp.js` can serve repo-local stdio-only hosts without
  constructing a second runtime core
- Keeps MCP additive so direct HTTP routes remain the primary product boundary

### `src/startup.ts`

- Parses executable startup flags such as `--startup-mode` and `--ready-output`
- Resolves runtime startup state from CLI and environment inputs
- Formats machine-readable readiness, startup-failure, and shutdown lifecycle
  output for local supervisors
- Carries the frozen startup contract version, readiness path, and lifecycle
  phase state shared by HTTP and process outputs
- Keeps standalone and app-managed process startup on one shared binary path

### `src/core/peers`

- Owns bounded peer identity, capability, load, and trust-summary types
- Maintains the peer registry independently from LAN discovery, trust, and
  execution routing policy
- Separates peer discovery (`PeerDiscoveryController`), trust bootstrap
  (`PeerTrustService`), routing (`PeerRoutingService`), caller-side transport
  (`PeerExecutionClient`), peer-only auth replay resistance
  (`PeerExecutionReplayService`), peer-only admission/throttling
  (`PeerExecutionAdmissionService`), and callee-side bounded execution
  (`PeerExecutionService`)
- Supports additive per-peer quota overrides on top of the global peer
  guardrails so operators can tighten auth-failure, inbound-concurrency, and
  replay ceilings for specific trusted peers without changing the shared LAN
  defaults
- Adds a runtime-owned peer network-posture classifier so read-only peer
  surfaces can distinguish TLS-fronted endpoints from trusted-LAN plaintext,
  externally exposed plaintext, or missing/invalid advertised endpoints
- Treats peer execution as an execution-only extension: the caller runtime
  still owns host-visible session ids, history, observe snapshots, wakeups,
  browser state, and worktree lifecycle
- Preserves SSE and NDJSON as two distinct peer transport paths instead of
  collapsing them into one merged wire format

### `src/backends/cli`

- Manages subprocess-backed sessions
- Tracks session registry, workspace modes, and persisted workspace-isolation metadata
- Resolves `(provider, instance)` into concrete command/runtime settings
- Discovers external native/file-backed sessions from supported tools per provider instance
- Encapsulates provider-specific spawn, resume, fork, and permission logic
- Lets providers compose configured launch arguments around their native
  subcommands. Codex configuration overrides follow `app-server`, with explicit
  session model/control selections taking precedence over instance defaults.
- Confirms Codex's effective bootstrap sandbox mode and approval policy against
  the requested contract before sending any model turn. Start/resume/fork replies
  must match the request ID; notifications cannot make the worker ready. Missing
  or mismatched permission fields fail explicitly without retry or escalation.
  This is not a complete OS/network/writable-root attestation. See the
  [native permission mismatch evidence](research/2026-09-27-codex-bootstrap-permissions.md).
- Bridges explicitly granted Codex `read_file` / `list_files` dynamic tools to
  the shared local tool runtime for native local workspaces. The adapter binds
  requests to an active thread/turn; WorkerProcess binds asynchronous replies
  to the original live child and turn. General shell/file-change approval is
  unchanged. Resume/fork registration and non-native mappings fail explicitly
  until verified; see [ADR-041](decisions/041-bridge-explicit-codex-read-tools-through-runtime.md).
- Hosts runtime-owned CLI model discovery helpers, including Pi's
  `pi --list-models` catalog normalization into canonical `provider/model` refs
- Normalizes provider-native mid-turn updates onto shared `progress` events for
  Junie, Pi, Goose, and Copilot
- Applies policy-aware WSL discovery for Cursor/Kiro and exposes discovery
  status for the dashboard
- Validates and resolves file-backed provider paths on the host before starting
  scanners or file watchers

### `src/backends/api`

- Manages runtime-owned logical sessions for API-key and local-model providers
- Resolves configured remote targets and transport settings per provider instance
- Runs provider-native function/tool calling through a shared local tool runtime
- Keeps resume/fork/history source of truth in runtime-managed transcripts
- Persists provider-native continuation metadata such as OpenAI response IDs,
  Anthropic prompt-caching hints, and Gemini cached-content state as
  optimizations under the runtime-owned logical session
- Hosts the first runtime-owned pluggable execution-strategy substrate for
  runtime-hosted API/local loops, including the compatibility
  `simple_tool_call` wrapper, a bounded `react` loop, a bounded
  `plan_execute` loop, a bounded `pdca` loop, a bounded `reflexion` loop, and
  a bounded `tree_of_thoughts` loop with runtime-owned branch
  sampling/pruning
- Emits normalized `progress` events plus additive incident hints for
  provider-native cache, continuation, rate-limit/quota, and local-model
  warm-state hints so upper layers do not need to consume provider-specific raw
  payloads
- Applies additive `payload_template` request hints for provider-native options
  such as OpenAI background/body flags or Ollama `keep_alive` warm-state hints
- Also hosts the current execution machinery for `local` targets such as
  Ollama. `local` remains a distinct backend kind in config/routing/public

### Adding a Third-Party Agent Adapter

When a future external runtime belongs in `src/backends/agent`, the extension
path is intentionally narrow:

- keep the transport-specific connect/auth/run/event parsing inside a new
  adapter under `src/backends/agent/adapters/<name>/`
- implement the shared `AgentAdapter` contract only:
  `invoke()` is required, while `probe()`, `listModels()`, `listTools()`,
  `inspect()`, and `cancel()` stay optional capability hooks
- register the new transport in
  `src/backends/agent/adapters/registry.ts` instead of branching in
  `RuntimeSessionManager` or HTTP routes
- preserve runtime-owned contracts: `sessionKey`, provider-managed
  `providerSessionId`/`providerState`, normalized `StreamEvent` output, and
  optional `ProviderEvolutionEvidenceObserver` instrumentation
- surface truthful inspection/probe/tool-catalog semantics through the existing
  provider diagnostics/config routes rather than inventing adapter-specific
  host routes
- prove the adapter through focused unit coverage plus
  `AgentBackendManager`/route integration tests before broadening host-visible
  documentation
  payloads because its product semantics differ from pay-as-you-go remote APIs,
  but it does not currently justify a separate `src/backends/local` runtime
  manager

### `src/backends/agent`

- Manages external agent runtimes that own more of the run/session lifecycle
- Resolves configured `backends.agent` targets and adapter settings
- Dispatches through `AgentAdapter` implementations instead of completion/tool
  transports
- Persists provider-managed session continuity state beside runtime-visible
  history, artifacts, and invocation metadata
- Routes close/cancel/delete/reset through adapter-aware remote cleanup hooks
  instead of only dropping local runtime handles
- Reuses the same adapter/runtime-option seam for diagnostics probes and
  dynamic model discovery, including live OpenClaw gateway `health` and
  `models.list` websocket RPCs

### `src/backends/browser`

- Hosts pluggable browser drivers behind one runtime-owned contract
- Keeps the first slice dependency-light and runtime-local
- Ships a persistent metadata-only `manual` driver that validates browser
  session/page lifecycle and preview-surface registration without launching a
  managed browser process
- Now also supports an opt-in Playwright-backed driver, enabled through runtime
  env vars, without changing the public browser HTTP contract

### `src/core/browser`

- Defines runtime-owned browser session/page lifecycle helpers
- Persists runtime-owned browser session/page state under the runtime data dir
  so browser inspection/read models survive restart for the current driver set
- Applies driver-aware restart recovery so non-persistent browser sessions are
  downgraded to `closed` after runtime restart instead of pretending a remote
  browser process survived
- Runs runtime-owned closed-session maintenance sweeps so stale browser records
  can expire on a bounded TTL without waiting for explicit cleanup routes, and
  supports explicit cleanup of idle retained ready sessions once their known
  page set has fully closed
- Supports page-level close without tearing down the owning browser session,
  page-level navigation/update without forcing a new browser-page record, and
  downgraded closed-page preview truth so hosts stop treating closed pages as
  live previews
- Defines browser-page preview-surface normalization aligned with existing
  service/artifact preview contracts
- Keeps browser-driver integration replaceable so additional CDP or
  BrowserOS-style adapters can plug in beside Playwright without rewriting the
  public HTTP contract

### `src/core/management`

- Owns runtime-owned management adapters for non-session control-plane tools
  such as forge/review CLIs (GitHub CLI) and deployment CLIs (Zeabur CLI)
- Management adapters are architecturally distinct from session providers and
  do not appear in `providers.yaml` or `src/backends/cli/providers`
- Exposes a `RuntimeManagementService` with two domains (`review` and
  `deployment`) and eight actions covering PR and deployment lifecycle
- Authorization inputs are product-neutral (`actorClass` + opaque
  `approvalRef`); the runtime validates metadata presence on mutating actions
  but does not own approval policy
- Deployment actions that yield preview/service URLs construct
  `RuntimePreviewSurface` instances for reuse by existing preview contracts
- Long-running actions such as `wait_review_checks` use bounded long-poll
  with configurable timeout and a resumable operation ID
- Management adapter configuration lives in
  `~/.cats/runtime/config/management.yaml`, separate from model-provider
  routing
- Adapter diagnostics are separate from provider-model diagnostics and
  exposed at `GET /management/diagnostics`

### `src/core/tools`

- Defines the shared local tool set exposed to API/local sessions
- Enforces workspace boundaries and permission policy centrally
- Rejects symbolic-link/junction alias paths and hardlinked mutation targets
  for mutating tool flows so workspace safety stays backend-neutral
- Executes file listing, file read/write, grep, and shell commands
- Exposes policy-neutral workspace substrate operations (`audit-workspace`,
  `init-workspace`, `update-workspace`) as shared headless/local-tool
  primitives together with matching local-tool/HTTP/MCP discovery surfaces,
  including the profile catalog and `/workspace/substrate/*` execution routes
- Returns explicit workspace substrate `contract`, `actions`, `plan`, and
  `approval` payloads so hosts can preview/apply deterministically without
  embedding product policy in the runtime
- Exposes runtime-owned delivery tools (`audit-delivery-target`,
  `publish-artifacts`, `inspect-repo-status`, `create-commit`, `push-branch`)
  for runtime-managed skills with the same machine-readable contract as the
  HTTP layer
- Normalizes tool activity into stream events and transcript records

### `src/core/runtime`

- Hosts backend-neutral runtime primitives that are not owned by any one
  provider backend
- Resolves session branch mode/capability truth centrally so `native_fork`,
  `context_transplant`, and fallback semantics do not live as ad-hoc route
  conditionals
- Keeps session branching helpers policy-neutral while exposing lineage,
  context-transplant metadata, and machine-readable branch result payloads
- Owns deterministic workspace substrate planning/apply logic independently of
  product shells or skills
- Tracks runtime-owned per-session execution/read-model state such as current
  run, last run, wake reason, recent normalized events, and lifecycle state so
  session/history/observe routes can expose a provider-agnostic run inspector
  contract
- Defines backend-neutral execution-strategy request, resolution, and
  strategy-local state contracts so runtime-hosted loops can resolve explicit
  request -> runtime preference -> compatibility fallback without importing
  product task records or task-graph contracts
- Adds runtime-owned maintenance metadata for reset boundaries, compaction
  readiness, pending pre-reset/pre-compaction memory-flush hooks, and
  machine-readable cleanup guidance without implementing the product memory
  pipeline itself
- Reuses `POST /sessions/{id}/compact` as the same public readiness seam for
  both external coordination and runtime-managed transcript compaction when the
  transcript is locally ownable
- Persists the last accepted maintenance trigger request on the logical session
  so Team 4 style flush/compaction payloads can survive past the immediate
  reset/delete response without making runtime the memory owner
- Persists the latest maintenance follow-through outcome plus bounded
  action-scoped request/follow-through history so external hosts can
  acknowledge, retry, or report completion for reset/cleanup/delete/compaction
  hooks without inventing a second contract outside runtime inspection
- Sanitizes persisted maintenance trigger snapshots with bounded
  truncation/redaction/size-cap guardrails so sensitive or unbounded product
  payloads do not become verbatim runtime history
- Enriches current/last-run inspection with per-run preview surfaces derived
  from agent services and artifacts so hosts can render the output of one run
  without diffing whole-session state
- Reuses persisted provider-managed agent session state to expose bounded
  `inspection.agentSession.activity` summaries for remote tool/service evidence
  on the same session/history/observe surfaces
- Reuses that same shared runtime session inspection to project bounded
  `config.sessionEvidence` summaries on session-aware provider diagnostics, so
  host/operator workflows can inspect recent services, artifacts, preview
  surfaces, and browser-session evidence without issuing a second session-read
  call first; those summaries now also preserve source/freshness metadata such
  as `observedAt` plus bounded workspace locators such as `cwd` and
  `outputDir`, bounded semantic run summaries when `resultSummary` exists, and
  bounded open browser-page samples instead of only browser session counts
- Lets provider-only agent diagnostics fall back to bounded
  `config.latestSessionActivity` / `config.latestSessionEvidence` from the most
  recent retained runtime session or retained target-evidence store entry for
  that exact target, so operators can still inspect known bridge activity and
  work-product evidence without already knowing a specific `sessionId`; retained
  target-evidence fallbacks now also preserve `retainedAt` provenance on both
  the config payload and matching diagnostic checks
- Reuses that same bounded latest-session agent evidence read model on
  `/providers/config`, so selector/provider-topology reads can surface recent
  exact-target work products and, for bridge targets, recent remote
  tool/service activity without requiring a second diagnostics-only fetch;
  those summaries now preserve the same bounded workspace locator metadata as
  the diagnostics copy
- Normalizes history provenance metadata, per-source transcript provenance, and
  Pi-native transcript parsing so provider-owned session files plus later
  runtime-managed fallback history can still feed the same runtime-owned
  history route contract
- Keeps `audit-workspace` read-only even when callers request apply, and uses
  `*.bootstrap` review copies instead of blind overwrite for conflicting files
- Owns delivery audit/export/repo primitives and normalized preview-surface
  metadata so artifact-only and repo-backed flows can share one execution seam
- Keeps delivery execution approval-aware (`preview` vs `apply`) without moving
  delivery-governance policy into the runtime
- Requires explicit delivery-side opt-in before `create-commit` stages workspace
  changes; apply otherwise uses the existing Git index only
- Materializes detached runtime-owned worktree sessions onto deterministic
  `cats/runtime/<session-id>` branches at approved commit time so the same
  workspace can continue through push/review adapters; discard/orphan cleanup
  removes those reserved local refs while merge cleanup retains them
- Does not own product-level approval UX, workspace orchestration policy, or
  post-apply delegation behavior
- Provides the minimal "ensure this known session is awake" helper reused by the
  scheduled wakeup substrate

### `src/core/workspace`

- Owns bounded memory-only workspace activity independently of product roots,
  participants and workspace lifecycle. Admitted targets lazily resolve Git
  metadata; an execution-scoped reducer retains last-known identity and exact
  operation evidence with epochs/revisions and strict byte/row/correlation caps.
- Runtime local-tool boundaries and fixture-backed native Claude direct file
  events feed the same state. Selected execution mode supplies path authority;
  peer/guest/unverified modes cannot probe the host. Observation failures never
  grant access or change execution outcomes. Generic commands are not parsed.
- Session inspection and coalesced NDJSON/SSE expose the same snapshots outside
  transcript content. Async probes/results carry execution leases; cancellation,
  replacement and deletion invalidate them. Restart restores no activity state.
- Owns the runtime-side workspace execution layer used by session lifecycle
  routes
- Prepares source, sandbox, and worktree-backed runtime cwd state plus
  `workspaceAccess` (`read_write` / `read_only`) without moving product
  orchestration policy into runtime
- Uses deterministic worktree ids and paths rooted under the runtime session
  base dir so resume/reset/delete can recreate or clean up the same worktree
- Supports explicit worktree cleanup policies (`discard`, `merge`, or
  `preserve`) and returns retained/completed cleanup summaries instead of
  assuming cleanup always succeeds
- Recognizes the reserved `cats/runtime/*` delivery-branch namespace during
  cleanup: discard/orphan cleanup deletes the local ref after detaching the
  worktree, while merge cleanup keeps it as recovery evidence
- Keeps retained worktree sessions pointed at the still-live worktree path so
  later observe/reset/delete flows stay consistent when cleanup is intentionally
  preserved or cannot finish safely
- Provides a conservative snapshot-copy helper for non-shared fork flows,
  including copied file/byte counts plus additive one-shot snapshot planning
  metadata for large-workspace warnings
- Provides shared orphan-worktree cleanup helpers plus background maintenance
  sweeps for abandoned worktrees and conservative TTL cleanup of expired
  preserved retained worktrees
- Projects bounded current retained-worktree summary/counts into runtime
  diagnostics so hosts can inspect cleanup backlog without scraping session
  lists or waiting for the next sweeper pass

### `src/core/wakeup`

- Owns the runtime-managed scheduled wakeup request store
- Persists wake requests across runtime restart
- Runs a bounded in-process timer loop for due wakeups
- Supports UTC cron-like recurring wakeups with automatic re-arming after
  trigger
- Coalesces explicitly keyed duplicates and rejects exact unkeyed duplicates
- Keeps wakeup observability additive by surfacing request state alongside
  existing session/history inspection rather than inventing transcript messages

### `src/core/skills`

- Discovers runtime-owned skill packages from `runtime-skills/`
- Validates `SKILL.md` frontmatter and instruction bodies before runtime use
- Derives stable library metadata (`family`, `slug`, `role`, `packageKind`,
  `capabilityTags`, `deliveryHints`) for runtime-owned packages
- Resolves session-level requested skill ids into runtime-visible metadata
- Exposes `listRuntimeSkillCatalog()` as the runtime-internal contract Team 6
  can consume without coupling to execution/materialization internals
- Backs the standalone versioned filterable `GET /skills/catalog` HTTP read
  surface with the same runtime-owned catalog contract
- Supports explicit clearing of persisted skill state on create/message/fork
- Chooses adapter-aware delivery modes per provider/backend
- Materializes filesystem or instruction-file resources where the target needs
  runtime-owned artifacts (for example Codex isolated workspaces or Pi prompt
  files)
- Compiles resolved skill instructions into live execution paths for
  prompt-driven CLI providers and reuses the same instruction layering for
  API/agent backends
- Rebuilds backend-specific delivery artifacts from persisted requested skills
  during resume/fork/provider switch so runtime-owned skill re-entry does not
  depend on stale materialization state
- Keeps unsupported delivery explicit instead of silently pretending a backend
  consumed the skill package

### `src/core/hydration`

- Owns the shared session hydration seam used by create/resume/fork/message
  paths
- Distinguishes runtime cwd from the authoritative workspace source when a
  sandbox is only a temporary execution surface
- Records runtime-owned `workspace.kind` / `workspace.access`, with
  `workspace.isolationMode` retained only as a legacy compatibility snapshot
- Reuses read-only workspace substrate audit output for additive hydration
  metadata without auto-applying substrate changes
- Re-derives runtime-managed skill delivery per target/backend so session state
  persists requested skills rather than stale provider-specific artifacts

### `src/core/usage`

- Hosts the runtime-owned metering subsystem for usage normalization, incident
  detection, and guardrail aggregation
- Normalizes additive usage facts such as tokens, estimated cost, latency, and
  source-confidence without requiring provider-specific callers
- Derives machine-readable incidents for rate-limit, quota, and concurrency
  failures from API and CLI surfaces
- Records provider-reported account quota snapshots (Claude Code
  `rate_limit_event`, Codex `account/rateLimits/updated`, Copilot premium
  request counts) as a flat `quota` record on usage records and keeps the
  latest one per provider instance, session, and provider target, without
  reading any provider credential file
- Maintains the first execution guardrail slice for warn / block / cooldown
  behavior without embedding product budget policy
- Produces diagnostics-friendly aggregates for `GET /diagnostics/runtime` and
  `GET /diagnostics/health`

### `src/core`

- Loads runtime-wide configuration
- Hosts shared provider-target and provider-model catalog services
  - Advanced entries expose per-model `controlDefaults` from the same knowledge
    used by execution resolution. Hosts and Playground use them for default
    labels and model switches without inferring defaults from shared enum labels.
- Hosts the runtime-owned provider install/check metadata plus shared command
  lookup / package-check runner seam, including copied prerequisite, shell PATH
  persistence, and npm-prefix logic with no runtime dependency on
  `environment-bootstrap`
- Hosts the runtime-managed skill catalog/delivery contract
- Hosts the shared provider compatibility/evidence engine used by setup,
  diagnostics, and CLI execution priming, including `light` vs `live`
  runtime-flag probes, stale-cache-aware summaries, and replay-friendly
  evidence bundles
- Hosts backend-neutral provider inspectability helpers such as the shared
  `continuity` summary read model reused by provider config/tooling/diagnostics
  routes
- Defines stable exported runtime types
- Keeps shared utilities out of provider modules
- Owns the shared `progress` event helper and metering/guardrail type contracts
- Carries the shared turn/bootstrap/output contract used across CLI, API/local,
  and agent sessions
- Owns the schema-2 catalog store and exact-scope factory/local replacement.
  Full/shortlist scopes are authoritative; discovery scopes retain dynamic -> config
  -> data fallback. Basic/advanced/execution consume one immutable revision.
  Sessions persist resolved bindings; reload cannot change a resumed session.
- Exports the side-effect-free `@cats-inc/cats-runtime/catalogs` module for local
  informational host reads. Runtime alone activates/persists accepted snapshots.
  See [the operational workflow](provider-catalog-soft-patches.md).

## Data Flow

1. A caller sends a request to `cats-runtime`
2. `src/http` authenticates and routes the request
3. `RuntimeSessionManager` resolves the configured backend target for the chosen provider instance
4. `src/core/workspace` prepares the runtime execution surface for the chosen
   workspace kind (`source`, `sandbox`, or `worktree`) plus access mode
5. `src/core/hydration` resolves workspace provenance and skill re-entry state
   for the target backend
6. `src/core/skills` validates requested runtime skill ids and resolves a
   delivery contract for the target backend
7. CLI targets flow into `WorkerPool`; API/local targets flow into `ApiBackendManager`; agent targets flow into `AgentBackendManager`
8. Provider model-catalog reads resolve through the shared provider target and
   model catalog services in `src/core`, including runtime-owned active-config
   hints when a provider family exposes a readable local default selection,
   auth-ready OpenAI/Anthropic/Gemini remote model-list discovery, local
   Ollama discovery, and agent-backed OpenClaw `models.list` normalization into
   canonical `provider/model` refs
9. CLI setup, diagnostics, and execution priming resolve through the shared
   compatibility service in `src/core/compatibility`, which consumes the
   runtime-owned metadata in `src/core/provider-install`, classifies targets,
   selects degraded profiles, validates runtime flags through `light` and
   optional `live` probes, evaluates prerequisite / PATH-persistence /
   npm-prefix setup state, tracks cache staleness for reprobe flows, and
   writes evidence bundles for non-ready results
10. API/local turns may enter the shared local tool loop in `src/core/tools`,
   including workspace substrate preview/apply operations
11. Agent turns use the shared `TurnInput` contract plus provider-managed session continuity where available
12. Stream events pass through runtime-owned metering observation so usage,
    incidents, and active guardrails are updated before the caller receives the
    final event stream
13. Startup/readiness state is exposed over `GET /health`, while
   `GET /diagnostics/health`, `GET /diagnostics/runtime`, and
   `GET /diagnostics/providers` expose the runtime-owned host integration
   surface, including runtime maintenance snapshots plus transport-native
   API/local auth/model probe requests, additive provider-tooling ownership /
   baseline-profile summaries plus additive runtime-local tool profile catalog
   truth, per-tool capability/access catalog truth for runtime-local tool
   surfaces, and bounded tooling observability truth,
   additive backend-neutral continuity summaries describing runtime-stateful
   versus provider-native versus provider-managed session semantics,
   additive runtime execution-strategy catalog/summary truth for implemented
   versus compatibility-fallback-only families, including per-family
   request-support and strategy-context schema metadata,
   additive HTTP semantic classifications, additive OpenClaw
   `tools.catalog`-backed remote tool discovery plus session-scoped
   `tools.effective` follow-through on `GET /providers/{provider}/tools` and
   session-aware live `GET /diagnostics/providers` reads for agent targets that
   support it, and additive
   model-catalog/configured-model readiness checks for
   API/local/agent targets when requested
14. `POST /mcp` reuses those same runtime-owned services as the authoritative
    additive orchestrator/tool surface, while `node build/runtime/bin/mcp.js` proxies
    stdio JSON-RPC to that same route instead of creating a second competing
    runtime execution owner
15. Optional machine-readable process output emits startup and shutdown
   lifecycle events for app-managed local hosts
16. Session branch inspection is available over session payload `branching`
    metadata plus `GET /sessions/{id}/lineage`
17. Delivery actions resolve through `RuntimeDeliveryService`, which inspects
    repo state, exports artifacts, normalizes preview surfaces, and executes
    Git mutations behind a stable machine-readable contract
18. Session reset/delete lifecycle now routes worktree cleanup through the same
    runtime-owned workspace layer, returning retained cleanup metadata when the
    source repo is dirty or detachment fails, while
    `POST /sessions/{id}/workspace/cleanup` provides a bounded retry seam that
    rehydrates persisted workspace/skill state and auto-settles retained
    reset/delete follow-through once cleanup succeeds; background worktree
    maintenance reuses the same cleanup path for conservative TTL expiry of
    preserved retained sessions, and file-backed delete hydration now prefers a
    registry-owned provider transcript locator cache before falling back to a
    provider scan
19. `POST /sessions/{id}/compact` reuses the same runtime-owned maintenance
    read model as a public compaction route, returning machine-readable
    readiness plus sanitized hook-payload persistence and compacting managed
    transcripts directly when the runtime owns the transcript safely
20. `POST /sessions/{id}/maintenance/follow-through` persists additive
    acknowledgement/retry/completion outcomes for reset/delete/cleanup/compact
    hooks, feeds the same session inspection read model, and now lets
    reset/delete/workspace-cleanup opt into `requireAcknowledgedHooks` gating
    while exposing additive `maintenance.flush` state for pre-flush lifecycle
    orchestration
21. `POST /sessions/{id}/compact/follow-through` remains the compaction-specific
    shortcut over that same follow-through contract
22. Stream events are returned directly to the caller

### Idle session discovery

Each target gets an immediate startup scan and a five-second scheduling tick.
With no interval override, idle scans double their delay to a limit of 60
seconds for native stores or 30 minutes for ACP agents. A visible session
list, a manual refresh or recent activity reported by that target restores
the shortest cadence: every tick for native stores and once a minute for ACP
agents. Listing an ACP agent starts a process, and some agents keep a log file
for every start. Activity is measured from the last successful observation.
An explicit interval retains fixed polling and zero retains manual discovery.
No data migration is required. The scheduler and caches live in memory.

Native Cursor watches the chats and projects roots. File changes are coalesced
until the next tick. Targeted updates read only affected sessions and cannot
prune the registry. Renames, ambiguous changes and periodic reconciliation
use a full listing. Unavailable watches fall back to periodic reconciliation.
The Codex watcher returns a complete snapshot on each scan, reusing metadata
for unchanged files and dropping entries for missing or truncated logs.

For WSL-backed Cursor/Kiro discovery:

1. Background discovery enumerates configured Cursor/Kiro provider instances
2. Background discovery checks the configured WSL discovery policy
3. `always` scans directly, `if_running` only scans already-running distros, and
   `manual_only` disables background WSL scans
4. The runtime records discovery state per `provider@instance` for dashboard
   polling via `GET /discovery/status`, and also projects compact WSL/Docker
   discovery summaries onto `GET /diagnostics/runtime` and
   `GET /diagnostics/health`

For file-backed providers:

1. The runtime resolves instance-specific discovery paths on the host
2. On Windows, WSL-backed file providers may use Linux-style paths such as
   `~/.codex/sessions`; the runtime translates them to host-readable
   `\\wsl$\Distro\...` paths automatically
3. Invalid WSL paths still fail during bootstrap instead of falling through to
   watcher/scanner failures later
4. Docker-backed file providers currently skip host-side file discovery and
   keep using their container-local session paths until Docker file discovery is
   implemented
5. Cline, Grok, and Muse use the same initial-scan and file-watch lifecycle as
   the other file-backed CLIs. Missing/recreated directories are retried every
   five seconds; changes arriving during a scan schedule a follow-up scan.
   Stopped controllers cannot apply late results or reopen watchers.
6. Muse discovery reads dated `session.jsonl` durable logs. Session metadata,
   nested run-start prompts, and committed assistant messages provide the list
   and history; permission frames, tool output, and reasoning are not chat text.
7. Codex and Grok discovery waits for the worker's exact native session ID while
   a runtime session in the same cwd is awaiting identity. Grok may write its
   session files before reporting the ID at turn end. Such scans remain pending
   and cannot attach history or invalidate fresh skill-content provenance by
   cwd alone. Unverified retained contexts still require a fresh session.

For agent-backed providers such as Devin:

1. Each configured agent instance follows its own discovery schedule,
   independent of the provider's default target.
2. Enumeration only negotiates capabilities and lists existing sessions. It does
   not create sessions or block runtime readiness. Unsupported agents stop
   polling until discovery restarts; failed listings preserve the registry.
3. ACP pagination must complete before import/prune. Repeated cursors, invalid
   pages, or page failures discard the listing rather than pruning from a prefix.
4. Scans do not overlap per target. A result is discarded if the controller
   stopped or that target's registry identities changed while it was pending,
   including a user deletion. The next scan reconciles the current provider state.

## Memory Ownership and Exports

`cats-runtime` now needs an explicit boundary between runtime evidence and
higher-level product memory.

- **Provider-native continuity** such as thread ids, OpenClaw session keys, or
  backend compaction state remains runtime/backend-owned.
- **Runtime evidence history** is the runtime's canonical record of execution
  events, tool activity, artifacts, and provider metadata.
- **Durable Cat/owner memory** is not runtime-owned by default; upstream
  products such as `cats` decide what long-lived memory to derive from
  runtime evidence.
- **Archive/RAG retrieval** should consume explicit exports or projections, not
  reach directly into provider-native transcript stores as the only source of
  truth.
- **Maintenance hooks** such as pending `memory_flush` before reset or
  compaction are runtime-owned signals only; upstream products remain
  responsible for the actual durable-memory export/write path.

This keeps agent-native transcripts useful for continuity without making them
the only durable memory surface for the Cats suite.

## Design Rules

- Upper layers should depend on `cats-runtime`, not on provider-specific CLIs
- Product hosts should supervise `cats-runtime` as a separate process and use
  the HTTP boundary for readiness rather than source-importing runtime internals
- Hosts should use runtime-owned diagnostics surfaces rather than rebuilding
  provider availability checks above the runtime
- The embedded dashboard should consume the same runtime-owned diagnostics
  contracts that packaged or host-managed supervisors poll
- Historical `agent-fleet` references should stay confined to ADRs and migration notes
- Inbound transport code should stay in `src/http`, not in backend modules
- New API-key or Ollama integrations should land under `src/backends/api`
- External agent runtimes with their own run/session/event semantics should
  land under `src/backends/agent`
- Shared filesystem, shell, and workspace-substrate tools should stay in
  `src/core/tools`, not inside one backend
- Session branching should stay an execution primitive in runtime; product
  layers own branch policy, convergence, and delegation semantics
- Hosts should consume runtime-owned `branch`/`branching` metadata rather than
  rebuilding native-fork compatibility logic above the runtime
- Delivery policy stays above runtime; hosts should consume runtime-owned
  delivery primitives and machine-readable blocked/degraded states rather than
  reimplementing Git/artifact/preview execution logic above the runtime
- Keep `.env` focused on runtime-wide values; provider topology belongs in the
  resolved `providers.yaml` config (default
  `~/.cats/runtime/config/providers.yaml`)

## Key Decisions

- [001: Use an HTTP adapter around agent-fleet first](./decisions/001-agent-fleet-http-adapter.md)
- [002: Embed the CLI runtime into cats-runtime](./decisions/002-embed-cli-runtime.md)
- [003: Move provider execution topology into file-based provider instances](./decisions/003-provider-instance-config.md)
- [004: Resolve file-backed provider paths on the host](./decisions/004-file-backed-paths-are-host-resolved.md)
- [005: Introduce a backend-neutral runtime facade for CLI and API backends](./decisions/005-backend-neutral-runtime-and-api-backend.md)
- [006: Introduce an agent backend and shared runtime contracts](./decisions/006-agent-backend-and-shared-runtime-contracts.md)

---

*Last updated: 2026-04-20*

## Reference media contract 3

The existing image service additionally accepts immutable references and emits image/video receipts.
See [SPEC-044](specs/SPEC-044-reference-media-generation.md) for source upload, operations,
limits and compatibility; [ADR-053](decisions/053-extend-media-receipts-with-immutable-references.md)
keeps provider execution and capacity in Runtime and post/delivery ownership in Platform.
