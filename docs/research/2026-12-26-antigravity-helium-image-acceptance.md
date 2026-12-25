# Antigravity image profile moves to Gemini Helium

Date: 2026-12-26 (Asia/Taipei).

The `antigravity-generate` media profile ran `gemini-3.8-flash-high`, which agy 1.6.4 no longer
lists. The owner asked to test another model. The runs used the Runtime bounded runner
(`executeAntigravityImage`), not Chat or the HTTP server, with the native command and the same
request as the [2026-10-23 acceptance](2026-10-23-codex-antigravity-bounded-image-acceptance.md):
one seated orange cat on a light blue background, no text. Raw streams, images, account data and
local paths stay outside Git.

## Results on agy 1.6.4

| Model | Result |
| --- | --- |
| `gemini-helium-high` | Two of two runs saved one image: `stopped_after_image`, no warnings, 19.3 s each |
| `gemini-3.8-flash-high` | Refused in 2.7 s, before any model turn: "not recognized as a known model or custom model in settings". The old profile therefore failed with `generation_failed` on this version |

| Property | First image | Second image |
| --- | --- | --- |
| Encoding / dimensions | JPEG, 1024 x 1024 | JPEG, 1024 x 1024 |
| Bytes | 532,816 | 554,563 |
| SHA-256 | `70dd59000506dea613d0884beea23f51a22d9967083fb7950a278b87d704aff7` | `fac7e8f464d8400986f9eb03a95aefae465c52589242c42c418a0637ab1c0dab` |

Both images show one seated orange cat on a light blue background without text. The CLI's own
transcript of the first run names `gemini-helium-high` for each model turn. agy's `settings.json`
kept its SHA-256 and no agy process remained.

Gemini Helium was chosen because it is on the 1.6.4 list and keeps the High level. Neon, Carbon and
Hydrogen were not tried, so this does not rank them.

## The delegation has its own step type

agy 1.6.4 reports `invoke_subagent` as `step_type: "subagent"` with `subagent_info`. On 1.4.6 the
parser recognised the delegation, so it arrived as an ordinary `tool` step. The parser passed it through as a raw event, so the runner's
limit of one delegation did not see it, and Chat did not show the delegation as tool activity. The
parser now treats both step types as tool calls, and the runner counts the children one call names. The recorded events of the second run, parsed again
offline, give one `invoke_subagent` call.

## Consequences

- The profile is revision 2 with the agent configuration `gemini-helium-high`. A request built
  against the old configuration is refused, as
  [ADR-047](../decisions/047-generalize-bounded-image-generation-to-provider-profiles.md) requires.
- A Platform cat image policy saved with Antigravity stops with `image_profile_unavailable`. Its card
  keeps the old revision in the draft and already shows Antigravity as selected, so saving again is
  refused too: pick another provider, then Antigravity again, then save. With Antigravity as the only
  provider the card offers no way out. Read from Platform source, not run; the card needs its own fix.
- Studio's "Generate another" on an image made with the old configuration is refused by design.
- An agy older than the one that introduced Gemini Helium refuses the new id. 1.5.9 did not list it.

## Limits of this evidence

Two images on one machine and account, both made before the parser and counting changes, with the model
passed to the runner by a script. The final code was checked offline only. The owner asked to test
another model; the choice of Helium is the agent's and is open to the owner's review.

The runs do not show reliability, quality, cost, live cancellation, or the HTTP server or Desktop
path. The child agent's own calls still do not reach the parent stream, so the bounds remain the
runner's.
