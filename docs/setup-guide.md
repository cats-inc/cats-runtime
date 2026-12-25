# Setup Guide

> Environment setup and run instructions for `cats-runtime`.

## Provider model data

To change models on one compatible installation, use the
[catalog soft-patch workflow](provider-catalog-soft-patches.md). Existing schema-1
personal catalogs require explicit conversion. The override is optional; Desktop
does not seed a full factory copy. A custom providers config uses a sibling override.

## Prerequisites

- Node.js 22.12+
- npm 12+
- Installed local CLIs for the providers you want to use (`claude`, `codex`,
  `agy` for Antigravity, `cursor-agent`, `kiro-cli`, `grok`, `cline`, `devin`,
  `muse` for Meta Muse, `kilo`, `opencode`, etc.)

Grok CLI installs with `irm https://x.ai/cli/install.ps1 | iex` on Windows or
`curl -fsSL https://x.ai/cli/install.sh | bash` on macOS/Linux. Its binary is
under `~/.grok/bin`; authenticate with `grok login` (which writes
`~/.grok/auth.json`) or `XAI_API_KEY`. Cats detects only the `grok` binary, not
the installer's generic `agent` alias. Grok 1.0.0 and 1.0.5 can execute through
the fixture-backed native adapter with model `grok-4.5`; other CLI versions are
refused until their lifecycle contract is probed. 1.0.5 was admitted on
2026-08-24 after a `manual_smoke` provider-evolution probe emitted 156 events
across text, tool use, tool result, progress, and final result with no unknown
event type, schema failure, or raw passthrough. That probe does not cover the
error, cancellation, resume, fork, or permission-mode paths the 1.0.0 fixtures
under `tests/fixtures/provider-captures/grok-1.0.0/` record.

Grok model ids come from the CLI's own account-resolved manifest, which it
caches at `~/.grok/models_cache.json` and renders through `grok models`. On
1.0.13 that manifest holds `grok-4.6` and `grok-4.5`; Cats bundles both and
marks neither default, because the `(default)` marker `grok models` prints
reports the per-user `~/.grok/config.toml` `[models] default` rather than an
account or vendor default. Evidence is under
`docs/research/fixtures/grok-1.0.13/`. Both models also advertise a
`--reasoning-effort` menu that the runtime does not yet expose as a control.

Grok writes every conversation to `~/.grok/sessions/<encoded-cwd>/<session-id>/`,
keyed by URL-encoded working directory, with `summary.json` as the index entry
the runtime reads. Sessions appear on the dashboard without any extra step.
Override the location with `sessions_dir` on the instance or
`GROK_SESSIONS_DIR`. When neither override is present, the runtime derives the
sessions directory from Grok's own `GROK_HOME`.

Cline installs with `npm install -g cline` and authenticates with `cline auth`,
which stores credentials under `~/.cline`. Cline 3.0.51 and 3.0.57 execute
through the fixture-backed JSON adapter; other versions are refused until
re-probed. 3.0.57 was admitted on 2026-08-24 after a `manual_tool` probe reached
the tool path and found the one contract change it introduced: tool output now
streams through `content_update` events between the call and the result, which
the adapter normalizes into tool progress
(`tests/fixtures/provider-captures/cline-3.0.57/`). Two
limits are inherent to both versions rather than to Cats: sessions cannot be
resumed, because passing `--id` alongside `--json` fails and the stream never
emits a resumable id; and the runtime's `whitelist` permission mode is
unavailable, because `--auto-approve` is a global boolean with no per-tool form.
Cline sessions are discoverable even though they are not resumable: every run
writes `~/.cline/data/sessions/<id>/<id>.json` plus a messages file, and the
runtime watches that directory like any other file-backed provider, so finished
runs appear on the dashboard. Override the location with `sessions_dir` on the
instance or `CLINE_SESSIONS_DIR`.

Use `skip` to auto-approve tools or `default` to deny them all. On 3.0.57 a
denied tool no longer aborts the turn as it did on 3.0.51: the tool is still
refused and the `tool_result` carries `isError`, but the agent answers without
it and the turn ends with a normal result.

Antigravity runs through the CLI backend as of 2026-08-25. Version 1.1.20 is
pinned exactly; other versions are refused until re-probed. Turns are driven with
`agy -p --output-format stream-json`, whose stdout is pure NDJSON — `init`,
`step_update`, and `result` envelopes — with human-readable warnings kept on
stderr. Resume works through `--conversation <id>` and preserves the
conversation id; there is no fork flag in 1.1.20, so branching is refused rather
than faked.

Two Antigravity behaviors are worth knowing because Cats works around them.
First, `agy` reports the process working directory in its `init` event but does
not treat it as the workspace — left alone it operates inside
`~/.gemini/antigravity-cli/scratch` — so the runtime always passes
`--add-dir <cwd>`. Second, `--mode accept-edits` writes files with no permission
request while still reporting `permission_mode: "request-review"` in the stream,
so Cats never passes `--mode` at all and treats `init.permission_mode` as
descriptive only. Permission mode `default` leaves agy in `request-review`,
which headless auto-denies every tool; `skip` passes
`--dangerously-skip-permissions`; `whitelist` is refused, because agy's
allow-rules live in the shared user `settings.json` rather than in per-invocation
flags. Note that a turn whose only tool was denied still exits 0 and reports
`status: SUCCESS` with an empty response — the failed tool step carrying
`isError` is what the caller sees, since the `jetski:` stderr line is only
classified as a refusal on a turn that streamed nothing at all.
A rejected turn — an unknown `--model`, for instance — does not arrive on
stderr: agy reports it on stdout as a `result` envelope with `status: ERROR`,
an empty conversation id, and the reason in `error`, which the runtime surfaces
as a terminal error rather than an empty successful answer.

Antigravity sessions are discoverable. Every conversation is a SQLite database
at `~/.gemini/antigravity-cli/conversations/<conversation_id>.db`, and the
runtime reads them into the dashboard like any other file-backed provider.
Override the location with `sessions_dir` on the instance or
`ANTIGRAVITY_SESSIONS_DIR`. Two caveats: the reader shells out to python, so
discovery is skipped rather than failed on a host without it; and a conversation
started without `--add-dir` records no workspace anywhere in its database, so it
appears with an empty working directory. The runtime always passes `--add-dir`,
so only conversations created outside Cats can land that way. Note also that
`conversation_summaries.db` is not the index it looks like — agy only writes it
for interactive sessions, so print-mode runs never appear there.

Model ids come from `agy models`, which prints `<id>\t<label>` pairs;
`--model` takes the id (`gemini-3.7-flash-high`), while a rejection lists the
labels back. Cats bundles those ids but marks none of them default, because agy
reads its own default from the per-user `settings.json`.

Evidence is in `docs/research/2026-08-25-antigravity-cli-stream-json-probe.md`
with recorded streams under `tests/fixtures/provider-captures/antigravity-1.1.20/`.

Devin installs with `irm https://static.devin.ai/cli/setup.ps1 | iex` on Windows
(PowerShell only; the installed binary works from any shell) or
`curl -fsSL https://cli.devin.ai/install.sh | bash` on macOS/Linux. Packaged
installs strip the trailing interactive step, so run `devin auth login` once by
hand and check with `devin auth status`. Cats detects and installs Devin but
cannot run sessions through it: version 3000.3.27 has no machine-readable output
mode, so `--print` returns plain prose with no tool, usage, or session data. Its
structured surface is the ACP server (`devin acp`), which belongs to the agent
backend rather than the CLI backend. A fresh generated bootstrap config creates
only this ACP agent target when Devin is selected; it does not expose the
detect-only CLI target. Existing configs can copy the working block from
`config/providers.yaml.example`. The handshake is verified against 3000.3.27:
protocol version 1, `loadSession`
support, and four session modes (Code, Ask, Plan, Bypass Permissions). Re-probed
on 3000.5.20, which also advertises `sessionCapabilities.list` and
`sessionCapabilities.delete`. `POST /agent/sessions/discover` uses the first to
import the sessions Devin already owns — `sessionId`, `cwd`, `title`, and
`updatedAt` — into the dashboard without creating a new one. The second means
deleting one of those runtime sessions also deletes it inside Devin, rather than
only dropping the local record.

Agent sessions are discovered on startup. While the Dashboard is visible, the
Runtime by default checks each agent once a minute and native CLI stores every
five seconds. Idle scans gradually slow to once every 30 minutes per agent and
once per minute for native CLI stores. Each agent check starts the agent, and
Devin keeps a log for every start in `~/.local/share/devin/cli/logs` on Linux.
The Dashboard's Scan action still requests an immediate listing.
Every configured agent instance participates, including non-default targets.
The Dashboard's regular list refresh picks up imported sessions without a
manual scan. Discovery only initializes the protocol and lists existing
sessions; it never calls `session/new`. Slow scans do not overlap, failed scans
retain known sessions, and agents without listing support are skipped until the
discovery controller restarts. Setting the interval to `0` leaves agent
discovery manual-only.

The generated ACP target uses a 15-second startup timeout. Devin 3000.5.20 on
Windows can take more than five seconds to finish `session/new`; the shorter
generic timeout misclassifies a working target as unavailable.
Dashboard light health runs only the bounded command probe and does not create
Devin sessions. Use provider diagnostics with `probe=live` when an actual ACP
initialize/session bootstrap check is needed.

Meta Muse installs with `irm https://dev.meta.ai/install.ps1 | iex` on Windows or
`curl -fsSL https://dev.meta.ai/install.sh | bash` on macOS/Linux. Authenticate
once with `muse login`, which writes `~/.config/muse/auth.json`; there is no
API-key variable that substitutes for that account sign-in.

What the installer places is a launcher, not the agent. It downloads
`muse-bin-<version>` beside itself and records the version in `.muse-version`,
so a run that dies in between leaves a launcher with no binary — which is why
packaged setup treats the launcher alone as "not installed" and reinstalls. The
launcher lives in `%LOCALAPPDATA%\Programs\muse` on Windows (as `muse.cmd`) and
in `~/.local/bin` on macOS and Linux; `MUSE_INSTALL_DIR` overrides both. It also
self-updates in the background unless `MUSE_NO_AUTO_UPDATE=1` is set, so the
installed build moves on its own between runs.

Because the launcher forwards every argument straight to the agent binary, the
packaged setup helpers never execute `muse` at all and read `.muse-version`
instead: a flag the binary does not recognise opens the interactive TUI rather
than failing, which would hang an unattended install. The runtime does run
`--version` for its compatibility probe, but on Windows it resolves `muse.cmd`
to the recorded `muse-bin-<version>.exe` beside it and spawns that directly —
the same treatment npm shims get — so neither the probe nor a session pays the
launcher's roughly 4-second startup or goes through `cmd.exe`. The 20-second
probe floor stays for the half-installed case where only the launcher exists.

The runtime also finds muse when PATH does not. The installer writes the
install directory into the User PATH in the registry, which nothing already
running picks up, so a runtime started before the install (or launched by a
desktop host that was) cannot see `muse` on PATH. Command resolution falls
back to the install directory the runtime already knows from its own setup
knowledge, so muse shows up as ready without a relaunch. That fallback only
ever stands in for the stock `muse` command; a custom `command:` in
`providers.yaml` that PATH cannot see still fails as that command.

Sessions run through `muse exec --json`, and `--session-id` resumes a previous
conversation with its history intact. The prompt goes after a `--` separator
because muse treats a leading `-` as an unknown option rather than as text. Fork is not available — `session/fork`
exists only on the MSP host `muse serve` exposes — so a fork request is refused
rather than silently downgraded to a resume. The stream carries no token usage
at all, so muse turns report none.

Permission modes map to muse's capability switches, not to `--approval-mode`: a
probe on 1.0.3 wrote a file just as readily under `--approval-mode untrusted` as
under `never`, because a headless run has no reviewer to prompt. `default` runs
read-only with `--disable-write --disable-shell --disable-web-tools`, `skip`
leaves every capability on, and `whitelist` turns the requested tools into those
same three switches — refusing an allowlist that names only part of a gated
group, because muse cannot enforce it. Selecting a model is best-effort: an
unknown `--model` id is ignored and the account default answers instead.

Muse sessions appear automatically from
`~/.local/share/muse/sessions/<yyyy>/<mm>/<dd>/<session-id>/session.jsonl`, including
on Windows. The runtime reads the durable logs directly for session metadata and
user/assistant history, without running Muse or accessing its index database.
Override the root with `MUSE_SESSIONS_DIR` or the instance's `sessions_dir`.
Like Cline and Grok, it scans at startup and watches for later changes. A session
directory created after startup is picked up within the watcher's five-second
retry interval. Deleting a discovered session removes its provider-owned session
directory, so a later scan does not restore it. Resume still uses `--session-id`.

The runtime pins Devin's session mode to match its own permission mode, because
Devin's default (`accept-edits`) writes files without asking: `skip` runs as
`bypass`, `default` runs as `ask`, and `whitelist` is refused — no Devin mode can
both permit and constrain an edit tool.

## Quick Start (npx)

```bash
npx cats-runtime
```

If no `providers.yaml` exists, the runtime starts in **bootstrap mode** and
opens a provider setup page at `http://127.0.0.1:3110/`. Choose the providers
Cats may use and save that selection before scanning. Missing installations or
credentials do not prevent selection; an explicit empty selection allows idle
use. The runtime activates the saved config in the same process.

Setup provider rows, configured target lists, and Playground provider menus use
this display order: Codex, Claude, Antigravity, Grok, Muse, Cursor, Copilot,
OpenCode, Kilo, Cline, Auggie, Pi, Kimi Code, Kiro, Junie, Devin, Goose. Ollama and OpenClaw
follow these providers. Availability does not reorder the menus; preset routing
still falls back to a usable configured target when necessary.

Playground starts with a four-agent preset: Codex (CEO), Claude (PM),
Antigravity (Coder), and Grok (Reviewer). The restore button restores those four
agents. The twelve-agent preset assigns Muse through Goose in the order above
to CEO, PM, Researcher, Designer, Architect, Coder, Tester, Reviewer, Security,
QA, Tech Writer, and Marketer respectively. Both presets use Runtime model
metadata rather than hardcoded models.

Validated on 2026-10-13: 61 focused setup, shared UI, and Playground preset and
selection tests passed. `npm run build:ui` and `npm run build:runtime` passed;
all generated HTML pages match their sources. Independent review confirmed
that dashboard and preset availability fallback behavior remains intact.

## Installation (Source)

```powershell
cd cats-runtime
copy .env.example .env
npm install
npm test
```

If you plan to enable API/local provider instances, set the matching secrets in
your real `.env` before startup. `.env.example` now includes placeholders for:

- `ANTHROPIC_API_KEY`
- `OPENAI_API_KEY`
- `OPENAI_ORG_ID` / `OPENAI_PROJECT_ID` when your OpenAI tenant requires them
- `GEMINI_API_KEY`

For a package-style local run:

```powershell
npm run build
node build/runtime/index.js
```

The package is now structured for executable npm distribution:

- `npm install -g cats-runtime` then `cats-runtime`
- `npx cats-runtime` once the package is published

Advanced operators can skip bootstrap by providing a valid config upfront:

```powershell
$runtimeHome = Join-Path $HOME '.cats\runtime'
New-Item -ItemType Directory -Force -Path (Join-Path $runtimeHome 'config') | Out-Null
# Begin idle; use /setup to add targets, or copy only chosen examples.
Set-Content -LiteralPath (Join-Path $runtimeHome 'config\providers.yaml') -Value 'backends: {}'
cats-runtime
```

Supported startup flags:

- `--cleanup-temp-dirs` — remove stale `cats-runtime-*` temp directories and exit without starting the HTTP server
- `--cleanup-temp-age-hours <hours>` — override the stale-age threshold used by `--cleanup-temp-dirs` (default: `12`)
- `--bootstrap` — force bootstrap/setup mode even with a valid config
- `--diagnose-setup` — generate a setup diagnostic report and exit without starting the HTTP server
- `--list-setup-diagnostic-reports` — list retained setup diagnostic reports and exit without starting the HTTP server
- `--read-setup-diagnostic-report <artifactId>` — re-read one retained setup diagnostic report and exit
- `--setup-report-limit <count>` — cap retained setup report listing output
- `--probe-provider-evolution` — run a manual provider-evolution probe and exit without starting the HTTP server
- `--probe-provider <provider>` — required with `--probe-provider-evolution`
- `--probe-instance <instance>` — optional instance override for the selected provider
- `--probe-runtime <native|wsl|docker>` — optional retained-artifact runtime filter for compatibility evidence and provider-evolution list/read flows
- `--probe-profile <manual_smoke|manual_text|manual_tool>` — optional probe profile override. `manual_smoke` (default) splits text and tool observation across two turns; `manual_tool` folds both into one turn for providers that cannot carry a second turn, such as Cline, which declares `resume: false`
- `--probe-model <model>` — optional model override for the probe run
- `--refresh-setup-scan` — refresh the shared setup scan before generating the setup diagnostic report
- `--startup-mode <standalone|app-managed>`
- `--managed-by <host-name>`
- `--ready-output <plain|json|silent>`
- `--host <bind-host>`
- `--port <bind-port>`

## Bootstrap Mode

The runtime enters bootstrap mode when:

- No valid `providers.yaml` exists at the resolved config path
- The config file exists but cannot be parsed
- The operator passes `--bootstrap`

In bootstrap mode:

- `GET /` serves the provider setup page
- Session and execution routes return `409 Conflict`
- `GET /health` reports `status: degraded` with `bootstrapRequired: true`
- `GET /dashboard` and `GET /playground` remain accessible

The bootstrap flow:

1. Open `http://127.0.0.1:3110/` (or the configured host/port).
2. Choose native CLI, Ollama or OpenClaw targets. First-run checkboxes start
   empty; existing settings restore your saved choices. Checkboxes express what
   you want Cats to use, independently of installation or availability.
3. Click `Apply` to save and activate your choices. The adjacent `Detect after
   applying` checkbox optionally detects the selected providers after saving.
   It defaults on for first setup and off when opening an already configured
   Runtime; your checkbox choice is kept during the page visit.
   Missing installations or failed detection do
   not undo the saved selection or keep Runtime in bootstrap mode.
   A progress banner and spinners cover saving and any requested detection. Choices stay
   visibly checked while editing is temporarily locked; results appear when
   the operation finishes. Applying without detection reports only that the
   choices were saved, preserving unchanged providers' last detection results.
   Each recorded result shows `Last detected` with its original time. Newly
   selected targets without history show `Not detected yet`; a changed command
   or endpoint shows `Needs detection` only for that target. Deselected results
   remain historical and are excluded from active counts. The same results
   survive page refresh and Runtime restart when persisted successfully.
   `Skip for Now` saves empty idle scope when no providers are chosen initially.
   `Apply` returns a configured Runtime to idle if all choices
   are removed. The applied selection count and pending additions/removals distinguish active
   settings from unsaved edits. `Discard Changes` restores the saved choices.
4. Follow the installation or repair instructions beside each provider, then
   use `Detect Again` beside `Go to Dashboard` below the provider list. This
   completion group appears when there are no pending checkbox edits; editing
   switches the same footer back to `Apply` and its detection option. While
   detecting again, the button spins in place and Dashboard stays visible but
   temporarily disabled. CLI installation and login status are shown separately;
   detected installation does not verify model execution. This page does not
   yet verify non-CLI endpoint connections and labels those as unverified.
   Missing providers remain selected. `Go to Dashboard` opens the Runtime dashboard.
5. Use `Runtime Targets` to inspect selected target capabilities.
6. Hand-edited YAML is activated with `Reload Edited Configuration`. Reloading
   discards the checkbox draft; the button says so when edits are pending. Conflicting
   edits and busy targets require resolving the conflict before retrying.
   If another Setup or Desktop editor changes the saved selection, this page
   loads the latest choices and asks you to review them. Any interrupted
   detection is reported explicitly; use `Detect Again` for the new selection.

The active config is the resource boundary for standalone Runtime, Platform,
and Desktop. A selected target is a provider/backend/instance tuple. Saving or
reloading reconciles provider services; it does not delete history or uninstall
CLIs. Missing or invalid files start with no provider work. Saving over a file
Runtime could not read first keeps a copy beside it (`providers.yaml.invalid-*.bak`,
the five newest), and refuses the save if that copy cannot be made. The full example
is for reference: copy only the targets you intend to use, or use the editor.

Setup artifacts are persisted under `<dataDir>/setup/`:

- `setup-state.json` — bootstrap workflow state
- `provider-scan.json` — latest scan results
- `provider-manual-scan.json` — latest explicit operator-triggered scan results
- `provider-observations.json` — last completed result and configuration digest
  per target; historical evidence that cannot enable provider work

When you need a shareable operator/debug snapshot after startup, the runtime
now also supports a setup diagnostic report:

```text
POST /diagnostics/setup-report
GET  /diagnostics/setup-report
GET  /diagnostics/setup-report/latest
GET  /diagnostics/setup-report/:artifactId
```

`POST /diagnostics/setup-report` writes a redacted JSON artifact under
`<dataDir>/diagnostics/` and returns both the generated `report` payload and
the local `artifactPath`. Pass `{"refreshScan": true}` or `?refresh=1` when
you want the runtime to refresh the shared setup scan before generating the
report.

When the HTTP server itself cannot start, you can generate the same artifact
from the runtime entrypoint:

```powershell
node build/runtime/index.js --diagnose-setup
node build/runtime/index.js --diagnose-setup --refresh-setup-scan
node build/runtime/index.js --list-setup-diagnostic-reports --setup-report-limit 5
node build/runtime/index.js --read-setup-diagnostic-report setup-report-20260327T010203000Z
```

The CLI path writes the same redacted artifact under `<dataDir>/diagnostics/`
and prints a concise operator summary to stderr plus the machine-readable JSON
payload to stdout with `status`, `artifactPath`, and `report`. Use this path
when port conflicts or other startup failures make the running HTTP action
unavailable.

When you need to clean up stale temp workspaces left by interrupted tests or
helper processes without starting the HTTP server, use:

```powershell
node build/runtime/index.js --cleanup-temp-dirs
node build/runtime/index.js --cleanup-temp-dirs --cleanup-temp-age-hours 24
```

This command scans the system temp root for known transient `cats-runtime-*`
directories, removes stale candidates, prints a concise operator summary to
stderr, and emits machine-readable JSON to stdout.

The same manual CLI seam can now inspect retained setup-report history without
starting the HTTP server:

- `--list-setup-diagnostic-reports` prints newest-first retained report
  summaries to stdout JSON and a concise operator summary to stderr
- `--read-setup-diagnostic-report <artifactId>` re-reads one retained report by
  id and prints the full stored report JSON to stdout
- `--setup-report-limit <count>` narrows the retained listing when operators
  only want the latest few snapshots

When you want to inspect provider event drift manually without opening any
public HTTP surface, use the provider-evolution probe entrypoint:

```powershell
node build/runtime/index.js --probe-provider-evolution --probe-provider codex
node build/runtime/index.js --probe-provider-evolution --probe-provider claude --probe-profile manual_text
node build/runtime/index.js --probe-provider-evolution --probe-provider claude --probe-instance agent/sdk
node build/runtime/index.js --probe-provider-evolution --probe-provider goose --probe-model anthropic/claude-sonnet-4
node build/runtime/index.js --probe-provider-evolution --probe-provider codex --probe-reference release_notes=https://docs.example.com/releases/codex-cli-1-2-3 --probe-reference changelog=https://docs.example.com/changelog/codex-cli
node build/runtime/index.js --list-provider-evolution-artifacts --probe-provider codex --probe-limit 5
node build/runtime/index.js --list-provider-evolution-artifacts --probe-provider codex --probe-runtime docker
node build/runtime/index.js --list-provider-evolution-artifacts --probe-provider claude --probe-instance agent/sdk
node build/runtime/index.js --list-provider-evolution-artifacts --probe-provider claude --probe-parser agent_sdk_http_v1 --probe-transport agent
node build/runtime/index.js --list-provider-evolution-artifacts --probe-provider codex --probe-classification regression
node build/runtime/index.js --read-provider-evolution-artifact artifact-id --probe-provider codex
node build/runtime/index.js --review-provider-evolution-artifact artifact-id --probe-provider codex --probe-classification regression --probe-review-summary "Manual review flagged a regression." --probe-highlight "Removed event types: tool_result" --probe-reference issue=https://docs.example.com/issues/codex-cli-regression
```

The probe path is intentionally manual-first and currently supports the
highest-value CLI families first: `codex`, `copilot`, `pi`, `goose`,
`antigravity`, and `claude`. It now also supports the first agent-backed targets
through the same retained-artifact flow when the selected provider resolves to
an `agent/<instance>` target such as `claude` on `agent/sdk`.

Each probe writes a machine-readable artifact under
`<dataDir>/compatibility/provider-evolution/` and prints a concise stderr
summary plus stdout JSON with:

- the local `artifactPath`
- the captured evidence bundle
- a derived capability snapshot
- optional `reviewContext.references[]` for manually attached release-note,
  changelog, issue, or announcement URLs
- baseline compare output against the latest matching prior artifact, when one exists

The same manual-first CLI flow can now inspect retained probe history without
opening any public HTTP surface:

- `--list-provider-evolution-artifacts` prints a concise stderr summary and
  machine-readable stdout JSON with newest-first retained artifact summaries
- `--read-provider-evolution-artifact <artifactId>` re-reads one retained
  artifact and prints the full stored artifact JSON to stdout
- `--review-provider-evolution-artifact <artifactId>` updates one retained
  artifact's review metadata in place and prints the updated artifact JSON to
  stdout
- `--probe-provider`, `--probe-instance`, `--probe-parser`,
  `--probe-runtime`, `--probe-transport`, and `--probe-profile` can scope the
  retained-artifact listing, and `--probe-limit <count>` caps list output
- `--probe-runtime <native|wsl|docker>` lets retained provider-evolution
  triage stay on one CLI runtime mode without rerunning a probe
- `--probe-classification <classification>` can be repeated during list/read
  flows to focus triage on artifacts whose review already includes
  `baseline`, `stable`, `upgrade`, `regression`, `schema_change`, or
  `semantic_drift_suspected`
- the same `--probe-classification`, `--probe-review-summary <text>`,
  `--probe-highlight <text>`, and `--probe-reference <kind=url>` flags can be
  used with `--review-provider-evolution-artifact` to write back manual review
  decisions without rerunning a probe or opening a public write route
- `--probe-reference <kind=url>` can be repeated during probe generation to
  attach manual release-note or changelog context without mixing that material
  into the runtime-owned evidence bundle

The current agent-backed slice stays manual-first and transport-neutral:

- it reuses the same capability snapshot / baseline-compare artifact contract
  as CLI probes
- it does not add a new public HTTP route
- the first delivered adapter instrumentation is on Agent SDK bridge and
  OpenClaw gateway, which now record ignored, unknown, schema-failure, and
  raw-passthrough transport frames alongside normalized shared runtime events
  such as `text`, `tool_use`, `tool_result`, `raw`, and `result`

`GET /diagnostics/setup-report` lists the retained reports newest-first with
their `artifactId`, `artifactPath`, `generatedAt`, and bounded summary fields.
Use `?limit=<n>` when you only want the latest few retained snapshots.

`GET /diagnostics/setup-report/:artifactId` re-reads a specific retained report
by `artifactId` so operators can compare an older setup snapshot with the
current latest report without digging through the data directory manually.

`GET /setup-state` now also exposes a shared runtime-owned repair read model for
post-bootstrap follow-through:

- `repair.status` / `repair.nextAction` tell operators whether the next step is
  to select providers, scan selected targets, or review remediation
- `repair.providersReady` describes readiness observations and never changes selection
- `repair.providersNeedingAttention` now includes bounded remediation previews
  for providers that still need repair
- `repair.actions` provides ordered runtime-owned follow-up actions using the
  existing `/setup-scan`, `/setup-selection`, and `/diagnostics/setup-report` routes
- `diagnostics.latestReport` points at the latest persisted setup report summary
  when one already exists under `<dataDir>/diagnostics/`

### Discovery Posture

WSL discovery defaults to `if_running` — scan will not start WSL distributions
that are not already running. Docker discovery also defaults to `if_running`.

### LAN Peer Discovery and Execution Routing

LAN peer support is default-off and intentionally bounded to the execution-only
ADR-019 slice:

- discovery/registry state is separate from trust/auth
- the caller runtime keeps ownership of the host-visible session, history,
  observe state, and stream state
- peers may execute a bounded turn, but they do not become owners of the
  caller-visible `/sessions` lifecycle

Minimal peer env example:

```powershell
CATS_RUNTIME_PEERS_ENABLED=true
CATS_RUNTIME_PEER_ID=desk-a
CATS_RUNTIME_PEER_NAME=desk-a
CATS_RUNTIME_PEER_SHARED_SECRET=lan-secret
CATS_RUNTIME_PEER_TRUSTED_IDS=desk-b
CATS_RUNTIME_PEER_STATIC_PEERS=[{"peerId":"desk-b","displayName":"desk-b","advertisedUrl":"http://10.0.0.9:3110","providers":["codex"]}]
```

Relevant runtime-owned peer routes:

- `GET /peers`
- `GET /peers/{peerId}`
- `GET /diagnostics/peers`
- `POST /peer/executions`

The read-only peer routes now also surface additive network-posture diagnostics:

- whether peer shared-secret auth is configured
- whether the local advertised endpoint is TLS, trusted-LAN plaintext, or unresolved
- whether discovered peers are TLS-fronted, trusted-LAN plaintext, externally exposed plaintext, or missing stable advertised endpoints

`POST /peer/executions` is runtime-to-runtime only. It uses the peer shared
secret, not the normal host-facing `CATS_RUNTIME_API_KEY`.

Current auth/trust model:

- host-facing `CATS_RUNTIME_API_KEY` and peer-facing
  `CATS_RUNTIME_PEER_SHARED_SECRET` / `CATS_RUNTIME_PEER_SHARED_SECRETS` are
  separate
- inbound peer execution checks the bearer secret, the caller peer id, and an
  HMAC signature over the raw JSON request body plus
  `x-cats-peer-timestamp` / `x-cats-peer-nonce`, using
  `x-cats-peer-signature: sha256=<64-hex>`
- `CATS_RUNTIME_PEER_LIMIT_OVERRIDES` can tighten quotas for specific trusted
  peer ids without changing the global defaults; supported override keys are
  `maxAuthFailuresPerWindow`, `maxInboundExecutions`, and
  `maxReplayNoncesPerCaller`
- use a strong random peer shared secret, preferably at least 32 characters
- trust is directional and configured per runtime with
  `CATS_RUNTIME_PEER_TRUSTED_IDS` / `CATS_RUNTIME_PEER_REJECTED_IDS`
- one-way traffic is supported, but not from one-sided config alone:
  for `A -> B`, runtime `A` must trust `B` for routing and runtime `B` must
  trust `A` for inbound execution
- current v0 auth is bearer-secret based; if you run outside a tightly trusted
  LAN, put the runtime behind TLS
- current v0 includes HMAC body signing plus bounded nonce/timestamp replay
  protection, but it still does not include per-peer credentials
- use `/peers`, `/peers/{peerId}`, or `/diagnostics/peers` to confirm the
  runtime sees your local/remote peer endpoints as TLS-fronted versus
  trusted-LAN plaintext before enabling broader peer routing

Current topology boundary:

- yes, the current slice can operate as a small LAN mesh with multiple peers
  discovering and routing directly to one another
- no, it is not a full cluster/gossip mesh: there is no transitive trust,
  no automatic enrollment, no transparent failover, and no remote session /
  workspace / browser / wakeup ownership transfer

## Startup Contract

`cats-runtime` now freezes one startup contract for both supported process
modes:

- `standalone`: direct operator-managed startup
- `app-managed`: child-process startup supervised by a host such as `cats`

Contract version `1` is exposed through `GET /health` and
`GET /diagnostics/runtime`.

Readiness rules:

- process creation is not readiness
- `GET /health` is the authoritative readiness endpoint
- `readiness.phase` and `startup.phase` move through `starting`, `ready`,
  `stopping`, and `stopped`
- `CATS_RUNTIME_PORT=0` is valid when a host wants the OS to assign an
  ephemeral local port; the actual bound port is returned in `runtime.ready`
  and `GET /health`

Shutdown rules:

- in `app-managed` mode, prefer closing child stdin for the most portable stop
  path
- `SIGINT` and `SIGTERM` are also handled when the platform supports them
- app-managed JSON lifecycle output includes `runtime.ready`,
  `runtime.startup_error`, `runtime.stopping`, and `runtime.stopped`

Diagnostics rules:

- `GET /diagnostics/runtime` exposes startup contract, path resolution, and
  runtime listener metadata, including the compatibility evidence directory and
  the runtime-wide wakeup snapshot under `runtime.wakeups`
- `GET /diagnostics/providers` exposes runtime-owned provider availability
  checks plus cached CLI compatibility summaries for host UX and setup flows
- `POST /diagnostics/providers/reprobe` is the explicit write-like refresh seam
  for provider availability/compatibility truth; prefer it over `force=1` when
  the caller is intentionally re-running diagnostics rather than performing a
  read
- when a retained manual provider-evolution artifact exists for a target, the
  same diagnostics surface also exposes additive
  `providerEvolution.latestArtifact` summary data so operators can inspect the
  latest capability snapshot/review without rerunning the probe
- `GET /providers/config` now reuses the same retained artifact summary on
  matching instance entries, so provider-selection flows can fetch topology and
  the latest provider-evolution review in one call
- agent targets now also expose additive `config.agentRuntime` metadata plus an
  `agent_runtime_contract` check so operators can read gateway-vs-bridge
  transport, auth, and continuity semantics without opening a session
- `GET /diagnostics/health` includes polling-friendly wakeup aggregate counts
  under top-level `wakeups`
- CLI targets now also expose a machine-readable `setup` block describing the
  resolved install metadata, command state (`missing_install`, `missing_path`,
  `misconfigured_command`, etc.), install prerequisites, shell PATH
  persistence, npm prefix drift, auth state, version state, and additive
  remediation steps
- `GET /diagnostics/providers?probe=live` enables live probes where the current
  backend supports them; API/local targets now use transport-native model/tag
  probe requests (`/v1/models`, `/v1beta/models`, `/api/tags`) and expose
  redacted `config.liveProbe` request metadata such as the semantic target,
  applied auth mode, and request header names; Agent SDK bridge targets also
  validate provider-registry listing, configured-model visibility, and
  registry-declared streaming support before reporting a live bridge target as
  fully ready
- loopback/local Ollama targets now also get a single bounded `/api/tags`
  reachability check during the default `probe=light` path, so localhost
  dashboards do not stay degraded when the runtime can cheaply verify the
  daemon without a full live fan-out
- `force=1|true|refresh` remains an additive read-path cache bypass for
  compatibility assessments, but explicit host/operator re-probes should prefer
  `POST /diagnostics/providers/reprobe`

## Environment Variables

Keep `.env` for runtime-wide values and secrets:

- `CATS_RUNTIME_HOST=127.0.0.1`
- `CATS_RUNTIME_PORT=3110`
- `CATS_RUNTIME_API_KEY=`
- `CATS_RUNTIME_DIR=~/.cats/runtime`
- `CATS_RUNTIME_MAX_SESSIONS=50` (live CLI workers, idle ones included, plus bounded
  native operations such as Studio images; idle workers are not reclaimed yet)
- `CATS_RUNTIME_NATIVE_DISCOVERY_INTERVAL_MS` defaults to adaptive discovery.
  An explicit positive value selects fixed polling, including `5000` in older
  copies of the example. Remove that setting and the legacy
  `NATIVE_DISCOVERY_INTERVAL_MS` override to enable idle backoff on restart.
  Use `0` to disable automatic native and agent scans. Independent file watchers
  such as Codex still run.
- `CATS_RUNTIME_WSL_DISCOVERY_POLICY=if_running`
- `CATS_RUNTIME_EXTERNAL_SESSION_LIVE_WINDOW_MS=15000`
- `CATS_RUNTIME_SPAWN_RETRIES=1`
- `CATS_RUNTIME_SPAWN_TIMEOUT_MS=30000`
- `CATS_RUNTIME_MESSAGE_IDLE_TIMEOUT_MS=120000` (silence after the first event of an
  ephemeral CLI turn, reset by each subsequent event; separate from startup and
  equal in duration to Cats Desktop's default HTTP stream idle budget). `0` disables
  this timer. Runtime HTTP heartbeats reset Desktop's byte-idle budget, but do not
  reset this provider-event timer. When the new setting is omitted, an explicitly
  configured `CATS_RUNTIME_SPAWN_TIMEOUT_MS` retains its old meaning for both phases,
  including `0`. An explicit CLI instance `timeout_ms` overrides both global values.
  These are inactivity limits, not total turn limits.
- `CATS_RUNTIME_PEERS_ENABLED=false`
- `CATS_RUNTIME_PEER_ID=`
- `CATS_RUNTIME_PEER_NAME=`
- `CATS_RUNTIME_PEER_ADVERTISE_URL=`
- `CATS_RUNTIME_PEER_ADVERTISE_HOST=`
- `CATS_RUNTIME_PEER_ADVERTISE_PORT=`
- `CATS_RUNTIME_PEER_STALE_TTL_MS=30000`
- `CATS_RUNTIME_PEER_PRUNE_INTERVAL_MS=10000`
- `CATS_RUNTIME_PEER_ADVERTISE_INTERVAL_MS=15000`
- `CATS_RUNTIME_PEER_MAX_TARGETS=16`
- `CATS_RUNTIME_PEER_REQUEST_TIMEOUT_MS=120000`
- `CATS_RUNTIME_PEER_AUTH_FAILURE_WINDOW_MS=60000`
- `CATS_RUNTIME_PEER_AUTH_FAILURE_LIMIT=5`
- `CATS_RUNTIME_PEER_MAX_INBOUND_EXECUTIONS=8`
- `CATS_RUNTIME_PEER_MAX_INBOUND_EXECUTIONS_PER_PEER=2`
- `CATS_RUNTIME_PEER_REPLAY_WINDOW_MS=120000`
- `CATS_RUNTIME_PEER_REPLAY_NONCE_TTL_MS=120000`
- `CATS_RUNTIME_PEER_MAX_REPLAY_NONCES_PER_CALLER=64`
- `CATS_RUNTIME_PEER_LIMIT_OVERRIDES=[{"peerId":"desk-b","maxInboundExecutions":1,"maxAuthFailuresPerWindow":3,"maxReplayNoncesPerCaller":16}]`
- `CATS_RUNTIME_PEER_ALLOW_HEURISTIC_ROUTING=false`
- `CATS_RUNTIME_PEER_SHARED_SECRET=`
- `CATS_RUNTIME_PEER_SHARED_SECRETS=`
- `CATS_RUNTIME_PEER_TRUSTED_IDS=`
- `CATS_RUNTIME_PEER_REJECTED_IDS=`
- `CATS_RUNTIME_PEER_STATIC_PEERS=`
- `CATS_RUNTIME_MCP_PROXY_URL=`
- `CATS_RUNTIME_MCP_PROXY_TIMEOUT_MS=1800000`
- `CATS_RUNTIME_ACP_PROXY_URL=`
- `CATS_RUNTIME_ACP_PROXY_TIMEOUT_MS=1800000`
- `CATS_RUNTIME_STARTUP_MODE=`
- `CATS_RUNTIME_MANAGED_BY=`
- `CATS_RUNTIME_READY_OUTPUT=`
- `AUGGIE_MAX_TURNS=50`
- `PWSH_PATH=...`
- `OPENCLAW_URL=ws://127.0.0.1:18789/ws`
- `OPENCLAW_TOKEN=` (advanced environment-managed deployments; Desktop users can instead
  save the Gateway token in Settings → Runtime → AI tools → OpenClaw without editing dotenv)
- `AGENT_SDK_URL=http://127.0.0.1:8082`
- `AGENT_SDK_TOKEN=`

Legacy provider-specific env vars still work, but new installs should prefer
the resolved `providers.yaml` config (default
`~/.cats/runtime/config/providers.yaml`).

Peer-specific notes:

- `CATS_RUNTIME_PEER_TRUSTED_IDS` and `CATS_RUNTIME_PEER_REJECTED_IDS` accept
  either comma-separated values or a JSON array
- `CATS_RUNTIME_PEER_STATIC_PEERS` accepts a JSON array of bounded peer seeds
- `CATS_RUNTIME_PEER_ALLOW_HEURISTIC_ROUTING` only enables additive opt-in
  routing heuristics; existing callers still stay local by default
- the runtime now supports secret overlap windows: keep the current outbound
  secret in `CATS_RUNTIME_PEER_SHARED_SECRET` and list older inbound-only
  secrets in `CATS_RUNTIME_PEER_SHARED_SECRETS` during mesh-wide rotation
- auth failure throttling and inbound execution admission control now exist as
  bounded hardening defaults, but replay resistance, per-peer credentials, and
  stronger mutual auth are still later follow-up work
- advertise values should point at a host/port reachable by other LAN runtimes

## Provider Instances (`providers.yaml`)

The resolved `providers.yaml` config defaults to
`~/.cats/runtime/config/providers.yaml`
and defines provider topology:

- `environments`: named execution environments such as `native` or a WSL distro
- `routing.providers.<name>.default_target`: default backend and instance for that provider family
- `backends.cli.providers.<name>.instances.<id>`: command, runner, runtime, and provider-local storage
- `backends.api.providers.<name>.instances.<id>`: API-key backed instances where the provider family
  stays product-facing (`claude`, `codex`, `gemini`) and `transport` names the vendor API
- `backends.local.providers.<name>.instances.<id>`: local-model runtimes such as Ollama without
  mixing them into CLI instance maps
- `backends.agent.providers.<name>.instances.<id>`: external agent runtimes such as OpenClaw that
  own more of the run/session lifecycle than CLI or completion APIs

`backends.local` is intentionally a public config/routing distinction, even
though today's implementation still runs local HTTP model targets through
`src/backends/api`. In other words:

- `local` means "local-model semantics" in provider topology and UI
- `src/backends/api` is currently the shared execution machinery for both
  remote completion APIs and local HTTP model runtimes
- there is no separate `src/backends/local` yet because Ollama does not
  currently need a second runtime manager

Minimal example:

```yaml
version: 1
environments:
  native:
    kind: native
  ubuntu:
    kind: wsl
    distro: Ubuntu
routing:
  providers:
    codex:
      default_target:
        backend: cli
        instance: native
    claude:
      default_target:
        backend: api
        instance: sonnet
    cursor:
      default_target:
        backend: cli
        instance: ubuntu
    ollama:
      default_target:
        backend: local
        instance: local
    openclaw:
      default_target:
        backend: agent
        instance: gateway
backends:
  cli:
    providers:
      codex:
        instances:
          native:
            environment: native
            command: codex
            runner: auto
            sessions_dir: ~/.codex/sessions
      cursor:
        instances:
          ubuntu:
            environment: ubuntu
            command: cursor-agent
            runner: auto
            chats_dir: ~/.cursor/chats
          native:
            environment: native
            command: cursor-agent
            runner: auto
            chats_dir: ~/.cursor/chats
  api:
    providers:
      claude:
        default_instance: sonnet
        transport: anthropic
        connect:
          api_key_env: ANTHROPIC_API_KEY
        request:
          system_prompt: You are the default Claude worker.
          max_output_tokens: 8192
        instances:
          sonnet:
            model: claude-sonnet-4-20250514
  local:
    providers:
      ollama:
        instances:
          local:
            transport: ollama
            base_url: http://127.0.0.1:11434
            model: qwen2.5-coder:7b
  agent:
    providers:
      openclaw:
        default_instance: gateway
        transport: openclaw_gateway
        connect:
          url_env: OPENCLAW_URL
          auth_token_env: OPENCLAW_TOKEN
        client:
          id: cats-runtime
          role: operator
          scopes:
            - operator.admin
        request:
          payload_template:
            mode: agent
          wait_timeout_ms: 45000
        instances:
          gateway:
            # Use a model id exposed by your OpenClaw deployment.
            model: openai-codex/gpt-5.4
      claude:
        default_instance: sdk
        transport: agent_sdk_bridge
        base_url_env: AGENT_SDK_URL
        auth_token_env: AGENT_SDK_TOKEN
        instances:
          sdk:
            model: claude-sonnet-4-20250514
```

This lets one provider expose multiple independently logged-in environments,
such as several WSL distros on one Windows host or dedicated Docker-backed
instances for providers that run inside containers.

For remote API providers, shared settings belong at the provider level. Put
`transport` once under `backends.api.providers.<name>`, keep auth and endpoint
metadata grouped under the nested `connect:` block, and keep shared
request-shaping defaults such as `system_prompt`, `payload_template`, common
limits, or `tool_profile` under the nested `request:` block. Then let each
instance override only what actually differs, usually `model`. That avoids
copying the same API key across `claude.sonnet`, `gemini.flash`, and similar
instance variants.

If a remote API target also needs organization- or project-scoped env names,
prefer the nested `connect:` block for those connection metadata fields such as
`organization_env` and `project_env` so the connection/auth surface stays
grouped together.

Keep the actual secret values in `.env` or your host environment. The
`providers.yaml` should only reference env names such as
`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY`.

Agent backends follow the same pattern. Put shared gateway/auth settings such as
`transport` at the provider level, keep connection/auth metadata together under
`connect:`, use a nested `client:` block for agent identity fields such as
`id`, `mode`, `version`, `role`, and `scopes`, and keep request defaults such
as `payload_template`, timeouts, token/tool limits, and `tool_profile` under
`request:`. The older flat forms remain backward-compatible. Keep each instance
block focused on the fields that actually vary, usually `model`.

For ACP-backed agent targets, prefer the dedicated nested blocks that match the
runtime's current parser contract:

```yaml
backends:
  agent:
    providers:
      codex:
        default_instance: acp-local
        transport: acp_stdio
        launch:
          command: codex-acp
          args: [serve]
          startup_timeout_ms: 15000
        instances:
          acp-local:
            launch:
              cwd: /workspace/project
            connect:
              auth_token_env: CODEX_ACP_TOKEN
            model: gpt-5.4
```

That keeps subprocess launch metadata under `launch:` and connection/auth
metadata under `connect:` instead of scattering ACP-specific fields across the
provider root.

That means one provider family can expose multiple backend targets at once. For
example, `claude` can keep its default target on `cli/native`, still offer
`api/sonnet` under `backends.api.providers.claude`, and additionally expose an
external `agent/sdk` target through `backends.agent.providers.claude`.

Currently supported agent transports are:

- `openclaw_gateway`: WebSocket-backed OpenClaw execution
- `agent_sdk_bridge`: HTTP/SSE bridge to an external Agent SDK service such as
  `genai-gateway-agent`

Path semantics matter:

- File-backed providers (`claude`, `codex`, `copilot`, `auggie`, `pi`,
  `cline`, `grok`, `muse`, `antigravity`) use
  host-side discovery paths. `projects_dir` / `sessions_dir` must point to a
  path that the `cats-runtime` host process can read directly.
  Antigravity is the one whose files are not JSON: each conversation is a SQLite
  database at `~/.gemini/antigravity-cli/conversations/<conversation_id>.db`, so
  its scanner shells out to python the same way the Cursor service does.
  Discovery is therefore skipped rather than failed when python is unavailable.
- On Windows, if one of those file-backed providers is configured as
  `runtime: wsl`, Linux-style paths such as `~/.codex/sessions` or
  `/home/user/.codex/sessions` are accepted. `cats-runtime` translates them to
  host-readable `\\wsl$\...` paths automatically for discovery. Explicit UNC
  paths still work when you want to pin an exact WSL location.
- Docker-backed file providers are different: host-side file discovery is
  currently skipped for `runtime: docker`, so `sessions_dir` may remain the
  container-local path that the CLI itself uses. The tradeoff is that routes
  which inspect provider-owned files from the host may return no sessions until
  Docker-backed file discovery is implemented.
- Pi can additionally define `instructions_file` on an instance. When present,
  `cats-runtime` passes that file through Pi's `--append-system-prompt` flag and
  rewrites/materializes the file path for WSL or Docker runtimes when needed.
- Cursor `chats_dir` and Kiro `sessions_dir` are different: they are consumed by
  runtime-aware native services inside the selected runtime, so `~/.cursor/chats`
  and `~/.kiro/sessions` remain valid for WSL-backed Cursor/Kiro instances.
- Cats runs Kiro's V3 engine headless: `kiro-cli chat --no-interactive
  --agent-engine v3 --output-format stream-json`, with the prompt on stdin and
  `--resume-id` for a later turn. V3 applies `--model` and `--effort`, streams
  its ACP session updates as JSON Lines and resumes any session from any
  directory. Sessions, their transcripts, recorded models and message counts
  are read from the V3 store under `sessions_dir` (`~/.kiro/sessions`,
  override with `KIRO_SESSIONS_DIR`), because `kiro-cli chat --list-sessions`
  only covers its current directory and `--all-cwds` spans the V1/V2 stores
  alone. Deletion goes through `kiro-cli chat --delete-session`, which also
  maintains Kiro's session index. V1 and V2 sessions are neither listed nor
  resumable.
  Headless Kiro cannot ask for tool approval: a `default` permission mode lets
  Kiro deny any tool that would need it, `skip` passes `--trust-all-tools` and
  `whitelist` passes `--trust-tools=<ids>` with Kiro's internal tool ids such
  as `fs_write`.

The embedded dashboard reads `GET /providers/config` and uses it to populate the
provider-instance selector in the create-session modal. Providers configured in
`backends.cli`, `backends.api`, `backends.local`, or `backends.agent` all
appear there.

For CLI instances, `compatibility` remains `null` until the runtime has probed
or executed that target. Once primed, the cached summary includes the
classification, selected profile, version/runtime fingerprint, warnings, and
optional evidence artifact metadata surfaced by the shared compatibility engine.
Even before a probe runs, CLI instances expose static `install` metadata so
dashboards or packaged hosts can render install/auth/PATH guidance without
maintaining a second provider matrix. That metadata now includes copied
runtime-owned prerequisite, PATH-persistence, and npm-prefix knowledge, so
removing `environment-bootstrap/` does not break runtime setup diagnostics.
When the runtime can inspect provider-owned local config directly, the same
route may also expose additive `activeConfig` metadata. The first slice reads
Goose's local config file and reports the inferred upstream provider/model so
dashboards or playground samples can start from the runtime-owned default
selection instead of a hardcoded guess.
Agent-backed instances now also expose additive `agentRuntime` metadata so the
selector and operator tooling can distinguish gateway-vs-bridge targets, read
their resolved endpoint/probe shape, and see whether remote cancel is supported
without learning adapter internals.
The same `/providers/config` instance entries now also expose a bounded
`modelCatalog` summary (`source`, `defaultModel`, `modelCount`, `warnings`,
`statusCounts`, and optional cached-dynamic metadata) so selectors can show the
best-known model availability truth without forcing a full live model-catalog
fan-out on page load. When the UI or operator explicitly needs the full catalog
or a manual refresh, use `GET /providers/models`,
`GET /providers/{provider}/models`, or `GET /providers/{provider}/models/advanced`.

When a degraded or failed CLI compatibility assessment captured redacted
evidence under `<dataDir>/compatibility/<provider>/`, the same runtime CLI now
supports manual-first retained inspection without starting the HTTP server:

```powershell
node build/runtime/index.js --list-compatibility-evidence --probe-provider codex --probe-limit 5
node build/runtime/index.js --list-compatibility-evidence --probe-provider codex --probe-classification probe_failed
node build/runtime/index.js --list-compatibility-evidence --probe-provider codex --probe-parser codex-json-rpc --probe-profile codex-cli-best-fit
node build/runtime/index.js --list-compatibility-evidence --probe-provider codex --probe-runtime docker
node build/runtime/index.js --read-compatibility-evidence artifact-id --probe-provider codex
```

These commands reuse the runtime-owned retained artifact store and keep stdout
machine-readable while printing concise stderr summaries, similar to setup
diagnostic reports and provider-evolution artifact inspection. The same
`--probe-classification` filter used by retained provider-evolution triage can
also narrow compatibility evidence list/read flows to one or more runtime
compatibility classes such as `probe_failed` or `unsupported_version`, and the
same `--probe-parser` / `--probe-profile` selectors can narrow retained
compatibility evidence to one parser/profile family without rerunning a probe.
`--probe-runtime <native|wsl|docker>` can further narrow retained evidence to
one CLI runtime mode such as `docker` when operators are triaging mixed local,
WSL, and container-backed installs.
When those retained artifacts exist, the latest bounded summary is also reused
by `GET /diagnostics/providers` and `/providers/config` under
`compatibilityEvidence.latestArtifact`, so hosts can inspect recent degraded
compatibility evidence without starting the CLI helper flow.
The runtime also owns retention for these stores: compatibility evidence and
provider-evolution artifacts are pruned automatically to the newest 50 entries
per provider whenever a new artifact is written, so operators do not need a
separate manual GC loop just to keep the retained store bounded.
The same bounded summary now also flows into setup diagnostic report artifacts
under `report.references.compatibilityEvidenceArtifacts[]`, so one generated
setup/debug bundle can point operators at the most recent retained degraded
compatibility evidence without embedding the full raw bundle.

## Running the Project

### Manual start

```powershell
npm run dev
```

Then open `http://127.0.0.1:3110/` for the embedded dashboard, or call the HTTP
API directly. For the embedded multi-agent sample, open
`http://127.0.0.1:3110/playground`.

### Built executable start

```powershell
npm run build
node build/runtime/index.js
```

This is the same entrypoint that the npm `bin` command uses for package-style
execution.

The supported production boundary is still the executable plus HTTP contract.
The package root JavaScript export remains a runtime construction helper for
tests/dev embedding, not the recommended host integration path for product apps.

### App-managed local start

For host-supervised local startup, run the same binary in app-managed mode:

```powershell
node build/runtime/index.js --startup-mode app-managed --managed-by cats --ready-output json
```

In that mode:

- `app-managed` startup requires an explicit host identifier via
  `--managed-by <name>` or `CATS_RUNTIME_MANAGED_BY`; startup now fails fast
  if that metadata is missing
- stdout emits single-line JSON lifecycle events when the runtime changes state
- `GET /health` remains the authoritative readiness endpoint
- `GET /diagnostics/runtime` and `GET /diagnostics/providers` give hosts a
  machine-readable integration surface beyond raw stdout parsing
- the process stays a separate HTTP service rather than being source-imported
  into the host app
- the published `cats-runtime` binary remains the supported package entrypoint;
  root-module imports and `build/runtime/bin/*` helpers are still treated as
  internal/dev-oriented surfaces
- `node build/runtime/bin/mcp.js` remains available as a repo-local stdio MCP proxy to
  the primary runtime's `POST /mcp` route; it does not start a second
  independent runtime core
- stdio-only MCP hosts should either set `CATS_RUNTIME_MCP_PROXY_URL`
  explicitly or keep `CATS_RUNTIME_HOST` / `CATS_RUNTIME_PORT` aligned with the
  primary runtime
- graceful shutdown may be triggered by `SIGINT`, `SIGTERM`, or by closing the
  child stdin stream from the host process

By default, runtime metadata persists under `~/.cats/runtime/data`, runtime
session workspaces/transcripts persist under `~/.cats/runtime/sessions`, and
provider topology persists under `~/.cats/runtime/config/providers.yaml`.
Override the runtime root with `CATS_RUNTIME_DIR` if you need to relocate local
state.

### Restart helper

```powershell
.\scripts\windows\Restart-Server.ps1
```

The restart helpers now run the same stale-temp cleanup seam before rebuilding
and relaunching the runtime. That cleanup is best-effort and only targets known
transient `cats-runtime-*` temp directories.

### Stop only

```powershell
.\scripts\windows\Restart-Server.ps1 -Stop
```

### Linux restart helper

```bash
./scripts/linux/restart-server.sh
```

### macOS restart helper

```bash
./scripts/macos/restart-server.sh
```

## Windows auto-start

Install startup shortcut:

```powershell
.\scripts\windows\Setup-AutoStart.ps1 -Install
```

Verify setup:

```powershell
.\scripts\windows\Setup-AutoStart.ps1 -Verify
```

Remove setup:

```powershell
.\scripts\windows\Setup-AutoStart.ps1 -Remove
```

## Linux auto-start

Install systemd user service:

```bash
./scripts/linux/setup-autostart.sh --install
```

Verify setup:

```bash
./scripts/linux/setup-autostart.sh --verify
```

Remove setup:

```bash
./scripts/linux/setup-autostart.sh --remove
```

## macOS auto-start

Install launchd agent:

```bash
./scripts/macos/setup-autostart.sh --install
```

The generated launchd runner prepends the managed Node binary directory plus
common user CLI locations such as `~/.npm-global/bin` and `~/.local/bin`,
because launchd does not inherit your interactive shell PATH.

Verify setup:

```bash
./scripts/macos/setup-autostart.sh --verify
```

Remove setup:

```bash
./scripts/macos/setup-autostart.sh --remove
```

## Verify Installation

```powershell
npm run build
npm test
Invoke-WebRequest http://127.0.0.1:3110/health -UseBasicParsing
```

The health payload includes startup metadata:

```json
{
  "service": "cats-runtime",
  "status": "ok",
  "version": "<package-version>",
  "startup": {
    "mode": "standalone",
    "readySignal": "http",
    "ready": true
  }
}
```

For host-side setup or Settings surfaces, use:

- `GET /diagnostics/runtime` to verify runtime contract, port binding, and
  resolved state paths, including where compatibility evidence bundles are
  written, plus the full runtime-owned wakeup snapshot
- `GET /diagnostics/providers` to read the latest runtime-owned availability,
  compatibility, and retained evidence truth for each provider target
- `POST /diagnostics/providers/reprobe` when the host/operator intentionally
  wants a fresh compatibility/availability assessment after install, auth, or
  upgrade work
- `GET /diagnostics/health` when a lighter host poll also needs aggregate
  wakeup counts/status without fetching `/wakeups`; this path now skips the
  heavier install/path/npm diagnostics and retained-artifact hydration so it
  stays suitable for polling
- `GET /providers/config` to read the runtime-owned static `install` metadata
  for each configured CLI target before or between probes, plus any additive
  runtime-owned `activeConfig` hints such as Goose's detected local
  provider/model selection, plus bounded `tooling` summaries showing whether a
  target uses runtime-managed local tools or provider-owned tooling
- `GET /providers/{provider}/tools` when a setup or operator flow needs the
  standalone bounded tooling view for one resolved target without fetching the
  full provider topology
- `GET /providers/{provider}/models` when a setup or repair flow needs the
  runtime-owned resolved model catalog; auth-ready API targets now use remote
  vendor model listing before falling back to configured/default metadata
- `GET /providers/models` when a host or repair flow wants the same resolved
  model-catalog contract for every configured provider default target in one
  read instead of fanning out per-provider requests

To inspect the publish payload locally without using the global npm cache:

```powershell
$env:npm_config_cache = "$PWD/.npm-cache"
npm pack --dry-run
Remove-Item -Recurse -Force .npm-cache
```

## Common Issues

### Port 3110 already in use

Use:

```powershell
.\scripts\windows\Restart-Server.ps1 -Stop
```

Then restart, or change `CATS_RUNTIME_PORT` in `.env`.

### Native provider discovery logs errors

`cats-runtime` can discover native sessions from local CLIs. If a provider is not
installed or not executable in the current environment, that provider's discovery
scan may log an error. Fix the provider path or disable discovery with:

```powershell
CATS_RUNTIME_NATIVE_DISCOVERY_INTERVAL_MS=0
```

On Windows, WSL-backed Cursor/Kiro discovery can also be made more conservative:

```powershell
CATS_RUNTIME_WSL_DISCOVERY_POLICY=if_running
```

Available values:

- `always`: background discovery may start WSL if needed
- `if_running`: scan only when the configured WSL distro is already running
- `manual_only`: do not run background WSL discovery for Cursor/Kiro

If you define multiple WSL-backed provider instances, `GET /discovery/status`
will report them separately as `cursor@ubuntu`, `cursor@debian`, `kiro@ubuntu`,
and so on. The same endpoint also reports Docker discovery policy/status for
Docker-backed native discovery targets. When peer discovery is enabled, the
same route also exposes an additive `lan` block describing peer discovery
status, registry counts, and discovery adapters.

---

*Last updated: 2026-10-13*
