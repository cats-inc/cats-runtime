# 2026-12-26 eight CLI catalog refresh

Mode: refresh. Interaction policy: confirm uncertainty. Scope requested by the owner: Codex,
Claude, Antigravity, Grok, Muse, Kimi Code, Copilot and Cursor. Every other provider, channel, API
and local scope is unchanged. No model table or binding changed. One media profile and the
Antigravity stream parser changed as a consequence; see question 3.

Native Windows 11, Windows Terminal, the machine's existing sign-ins. Account identities,
credentials and endpoints are excluded from fixtures. Private screenshots, step text and scripts
stay outside Git. Observations describe this account and machine only.

## Evidence and delta

The read-only probe (`catalog-probe.mjs probe`, snapshot `20261226-010736`) covered all eight.
Claude, Codex, Antigravity, Muse and Copilot also had an agent-operated `/model` capture.

| CLI | Version | Entries | Evidence and result |
| --- | --- | ---: | --- |
| Codex | 0.167.2 → 0.180.0 | 9 | Picker with every reasoning menu, and `codex debug models`. New GPT-6.3 Astra, GPT-6.2 Astra and GPT-6.2 Sol. GPT-6.3 Astra adds a `persistent` effort. Labels now use a space, as the picker does. GPT-5.6-Sol and GPT-5.6-Terra are gone from the picker and hidden in the listing. |
| Claude | 2.1.325 → 2.1.358 | 14 | Picker, session-only `/status` for rows 2-15, and the CLI's account model catalog. `opus` and `sonnet` now run Opus 5.6 and Sonnet 5.6; Opus 5.5 and Sonnet 5.5 are new entries under their full ids. Sonnet 4.6 is gone. |
| Antigravity | 1.5.9 → 1.6.4 | 8 | Picker and `agy models`. New Gemini Neon, Gemini Carbon, Gemini Helium, Orchestrator (Neon) and Orchestrator (Carbon). Gemini 4 Hydrogen is now labelled Gemini Hydrogen. Gemini 4 Argon, Orchestrator (Argon), Gemini 3.8 Flash and GPT-OSS 120B are gone. The first entry, and so the initial selection, is Gemini Neon low. |
| Grok | 1.0.77 → 1.0.116 | 4 | `grok models` and the CLI-owned cache: nothing changed. Version and date only. |
| Muse | 1.4.20-R8619.1 → 1.5.5-R11585.1 | 5 | MSP `model/list` and the picker. New muse-ember-1.1 (minimal to max). |
| Kimi Code | 2.5.3 → 2.11.0 | 7 | `kimi provider list --json`. New K3.2 Flash. K3 and K3.1 Pro now report 262144 context (was 1048576). Rows follow the listing's new order. |
| Copilot | 1.0.110 → 1.0.129 (Copilot Pro) | 16 | 36-row picker walked both ways with option cycles, and `models.list`. New MAI Code 2, MAI Code 2 Flash, Kimi K3.1 Pro, Claude Sonnet 5.6 and Gemini Helium. The default moved from GPT-5.6 Terra to GPT-5.6 Luna. Gemini 4 Hydrogen gains Extra High. GPT-5.6 Terra, Gemini 3.8 Flash, Grok 4.6, MAI-Code-1.1-Flash and Kimi K3 are no longer selectable. |
| Cursor | 2026.11.13-eacade1 → 2026.12.23-045d656 | 62 | Complete parameterized reply, 59 CLI-filtered families. Fourteen new families. Gemini Carbon, Hydrogen and Argon are relabelled and gain a context parameter, and Claude Opus 4.8 loses Fast, so those four entry ids change. Claude Sonnet 4.5 and GPT-5 Mini are absent. |

Each scope note in `config/curated-model-catalogs.yaml.example` holds the full detail and cites its
fixtures under `fixtures/<cli>-<version>/`.

Left out on purpose: Copilot's MAI Code 2.1 (Early Access). `models.list` returns it, but the picker
says the organization's policy disables it. The gap is acknowledged in
`config/catalog-probe-acknowledgements.json`.

## Questions and answers

The owner answered on 2026-12-26:

1. Remove the fourteen entries that are no longer offered (Claude 1, Codex 2, Antigravity 4,
   Cursor 2, Copilot 5): **remove all fourteen**. Their ids can still be typed as custom input, but
   a CLI may refuse them: agy 1.6.4 rejects `gemini-3.8-flash-high` as an unknown model.
2. Antigravity's Orchestrator, whose picker row now has Planner and Executor fields while
   `agy models` lists two ids: **add both ids** without an effort control. Planner and Executor
   stay in agy's own picker.

3. The `antigravity-generate` media profile still ran the withdrawn `gemini-3.8-flash-high`: **test
   another model**. It now runs `gemini-helium-high`; see
   [the acceptance note](2026-12-26-antigravity-helium-image-acceptance.md).

Earlier decisions still followed: `fable` stays on `claude-fable-5-1`, Claude's `More models` group is
flattened in picker order, and an alias keeps its entry id when the model behind it moves.

## Capture notes

- Settings files kept their prelaunch SHA-256 for Claude, Antigravity, Copilot, Codex and Muse. The
  five windows opened for the capture were closed.
- The catalog capture made no login, prompt, confirmed model choice or quota-using call. Being listed and selectable
  is not an execution check. Codex's `persistent` level ("Keep working on long-running tasks") in
  particular was not run through Runtime.
- Claude marks its account catalog's `max_input_tokens` as the model's limit, not an observed session
  window, so no context limit was added.
- Copilot marks Claude Haiku 4.5 as Retiring, with a planned date of 2026-12-14 that has already
  passed. It was still selectable, so it stays.

## Validation

- `catalog:generate` and `catalog:check`, including the code/data boundary guard, passed. Factory
  sourceDigest: `4360fcd4f997e3e9789b85d43431c987f14f1be5d4b0dfdd1ddd1663bd88cd31`.
- Probe revalidation: Antigravity 8/8, Grok 4/4, Muse 5/5, Kimi 7/7, Cursor 56/62 with the rest
  acknowledged legacy-slug gaps, Copilot 15/16 with two acknowledgements, Claude without enumeration.
  A second probe (`20261226-013337`) after the comparison fix gave Codex 8/9 with one acknowledgement.
  The first snapshot still shows Codex label drift, because a snapshot stores its comparison settings.
- The decision artifact (21 changes) was assessed after the YAML edit: all `ready`, none deferred.
- Vitest: the catalog data, runtime, upgrade and CLI suites, skill sync, `src/core/models`,
  `src/http/ui`, provider diagnostics, runtime server, runtime process, package contract, the image
  and media suites and the eight provider suites passed after their old catalog pins were updated.
- Offline helper tests (Claude picker, row status, Copilot, Codex) and the three Node suites passed.
  `tsc --noEmit` and `git diff --check` passed. An identity scan of the new fixtures found nothing.
- `package-contract` first failed for a real reason: `cats-runtime-catalog preview` now prints
  1.13 MB, over `spawnSync`'s 1 MiB default. The smoke script raises its own limit. A host that calls
  `preview` with Node's default limit would hit the same error; none was found in Platform or Bot.
- `package-contract` rebuilds `build/`, so it must not run beside `runtime-process`; doing so made
  the latter fail until it was rerun alone. On this machine its two slow cases together block the
  Vitest worker for over a minute, so a whole-file run passes all four cases but still ends with a
  worker `onTaskUpdate` timeout; run separately, both exit 0.
- Consumer search for the removed ids in Runtime, Platform, Apps, Bot and Cats One: one live
  consumer, the media profile in question 3. The rest are tests, fixtures, the schema-1 migration
  data, one input placeholder and historical notes.
- No personal `curated-model-catalogs.yaml` exists in the default Runtime profile, so no local scope
  hides this factory there. No full-suite claim.

## Scripts and cost

Kept, with offline tests:

- `scripts/project-claude-model-catalog.mjs` (new): projects Claude's cached account model catalog to
  public fields. Reusable while the cache format holds.
- `scripts/claude-changelog.mjs`: falls back to the cached changelog when the binary has no readable
  notes, and says which source it used.
- `Capture-ClaudePicker.ps1`, `Read-ClaudePickerRowStatus.ps1`: accept the 2.1.358 lowercase footers.
- `Capture-CopilotPicker.ps1`: walks past unavailable rows, records Retiring, Discount and the
  unavailable reason, and matches the Copilot Fusion pane.
- `Capture-CodexPicker.ps1`: reads a scrolling model list.
- `catalog-probe/compare.mjs`, `sources.mjs`: Codex labels are compared without regard to hyphen or
  space, an order-only effort difference no longer hides a default change, and unreadable or lagging
  Claude release notes after a version change go to the agent.

Private, not kept: window drivers that pass this run's titles and paths to the kept helpers (`ui/`),
one-off fixture builders and patch scripts, `edit1.mjs` (this refresh's YAML edit), `show.mjs` (a
catalog printer), and cache and changelog diagnostics whose findings are in the Claude reference.

Images: 6 saved, 0 sent to the agent. `measure-agent-usage.mjs` on this Claude Code session, before
this note was written: 98 calls, 200 uncached input, 770,386 cache-write, 24,796,510 cache-read and
128,839 output tokens. Provider inference usage for the catalog: zero; the media profile test is
counted in its own note.

## Review

Two agents that did not write the change reviewed it before the first push: one the data, the media
profile and the parser, one the scripts and references. The data matched its evidence. Their confirmed
findings were fixed: missing Kimi capability evidence, four imprecise notes, the live media consumer,
a wrong remedy in the image note, and in the scripts the hidden effort default, the lagging changelog
cache, combined Copilot marks, the HTML label highlight, the missing list-end images and the
unmarked repeated pane.

## Not done

- No commit, push, PR, release, personal override or installed Desktop/Bot update.
- Workspace skill mirrors are refreshed after the change merges.
