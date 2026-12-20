# Phase 8 step 6, newcomer trials A and B

- Date: 2026-12-19 to 2026-12-20
- Area: phase 8, guides and the first consumer
- Issue: [#4993](https://github.com/lushly-dev/afd/issues/4993) (epic [#4986](https://github.com/lushly-dev/afd/issues/4986))
- Pull request: [#5475](https://github.com/lushly-dev/afd/pull/5475); the exit check's wiring merged earlier in [#5414](https://github.com/lushly-dev/afd/pull/5414)

Section 6.2 of the [specification](../phases/8-guides/spec.md) runs two newcomer trials, each with two fresh agents on two model families (Opus 5.5 `high` and Gemini 4 Neon `high`), and fixes every stall they find before the exit is recorded. This file holds the transcripts' summaries and the fixes. The exit itself, with the workflow runs on one `main` commit, is recorded once this pull request has merged.

## Trial A, the repository newcomer (guides alone)

Each agent had an empty scratch workspace, the guides under `docs/guides/` and the offline toolchain, and no source. Both built, tested, checked and served an app with zero hints: Opus built "streaks" and Neon built "fieldlog". Their transcripts named gaps the guides left them to guess, all fixed in `quickstart-app.md`, `deploy.md`, `testing-and-affordance.md` and `desktop-store.md`:

- an offline install note, and a note to replace the scaffold's placeholder manifest description;
- `failure({ code, message, suggestion })` from `loam-sdk`, the members of `AppCallContextV1` (`now`, `random` and `store`'s `get`, `put`, `delete` and `list`) and `SURFACE_SCHEMA_COMPLEXITY`'s score;
- a duplicate refusal (`LEDGER_ENTRY_EXISTS`) in the worked command, and a test that matches the scaffold's;
- loading the served bundle in §6 through a `data:` URL, instead of a path inside this repository;
- a recipe for trying a built site on one's own machine (`serve.mjs`: the SPA fallback, the headers and the CSP taken from `index.html`);
- the test kernel's clock and seeded random;
- links into phase specifications, which a newcomer cannot read, removed.

`guide-walk`, `skills-links` and `guide-refs` pass on the result.

## Trial B, the builder newcomer (a running Loam alone)

Each agent had only a browser on a production-profile `loam-host` (TLS on `localhost`, the sandbox on `127.0.0.1`, a mail sink), signed in as the first owner of a fresh workspace, and the brief to build an app with a view and a state-changing command, pass the check, preview it, publish it to themselves, run the command in the published app after writing down the result they expected, and export a `.zip`. Each export then ran the harness's `link-offline-toolchain.mjs`, `vite build` and `loam app check`.

- **Run 1 (Opus, OpenAI `gpt-6.3-astra` as the copilot's model): not counted.** Every copilot request failed, so the newcomer could not reach the copilot's loop. Three causes, found in order: OpenAI refuses `max_tokens` for its current models (fixed: `max_completion_tokens` for `kind = "openai"`, host and desktop); OpenAI refuses a tool whose top-level schema is a union (`popover-open`; fixed: every listed tool's top level is a plain object); and the model refuses function tools on Chat Completions while it reasons, which needs the Responses API ([#5447](https://github.com/lushly-dev/afd/issues/5447)). The run's stalls are folded into run 2's list below.
- **Run 2 (Opus, Anthropic `claude-opus-5-5`):** all six steps done with no hints. Water Log (`waterlog-glass-add`, `waterlog-today-get`); expected `{ day, glasses: 1 }`, saw `{"day":"2026-12-19","glasses":1}`. The export passed the harness (`vite build`, and `loam app check` with no refusal and no warning).
- **Run 3 (Neon, Anthropic `claude-opus-5-5`, on the builder with run 2's fixes):** all six steps done with no hints. Water Log (`waterlog-glass-add` with an optional note, `waterlog-today-get`); the copilot wrote the draft and ran `app-check` itself, and revision 2 passed. Published through the palette's form with the `art_` id the stage showed; the app was in the rail without a reload and opened on its view. Expected "1 glasses today, note cleared, entry `<HH:MM> — Morning hydration`", and saw exactly that. The export passed the harness (`vite build`, and `loam app check` with no refusal and no warning). 83 browser tool calls, about 33 of them presses, typing or keys.

### Stalls and their fixes

| Stall (run) | Fix |
|---|---|
| The copilot stopped after its first tool calls with an empty reply (2) | `MODEL_BODY_REFUSED`: `claude-opus-5-5` returns a signed `thinking` block before its tool calls, which must go back unchanged; both allow-lists refused it. Assistant `thinking` and `redacted_thinking` blocks are now allowed (host `copilot-body.ts`, desktop `models.rs`, phase 5's 10.2.3) |
| A failed turn said nothing (1, 2) | The panel says the run's code and what to do |
| The copilot could not be found from the builder; the palette could not write files (1, 2) | The stage's "Ask the copilot" opens the panel with focus in its message box; the Files hint names it |
| Panel showed pressed after a reload with no copilot in it (1) | The copilot mounts after first paint when the panel is restored open |
| Enter closed the panel: focus stayed on the Panel button (2) | Opening the panel from its button moves focus to the copilot's message box |
| The copilot ended a turn without checking its write (2) | `loam-builder`'s loop: check every write in the same turn |
| "Run with my confirmation" was not read as preview (1) | Renamed Preview (and Preview again) |
| No publish in the builder, and the palette's form asks for an `art_` id the builder never showed (1, 2, 3) | The stage shows the artifact's id, and has Publish: a changelog form that runs `app-publish` of the checked revision shown. `builderMinified` rises from 21,130 to 22,400 for it (owner, D250; phase 8's 7.2) |
| A published app was missing from the rail until a reload (1, 2) | The rail reads its apps again after `app-publish`, `app-install`, `app-uninstall`, `app-revoke*`, `app-artifact-delete` and `app-version-restore` |
| The published app opened on a command console, not its view (2) | An installed artifact's one view resource is its main surface |
| The New menu said "Nothing to create here" above App (1, 2) | Dropped from the menu, which always ends in App |
| Promote was unclear (1) | Renamed "Promotion steps" |
| Export offered the draft first (2) | The newest published version first |
| The copilot showed no sign of work while its turn ran on, and a region named "Waiting for you" held only a taint mark (3) | A status line says the copilot is working while its stream is open or the kernel's turn runs; the region is named "Waiting for you" only while a confirmation or suggestion waits |
| The copilot's message box went below the panel as the conversation grew, inline and maximized (3) | The copilot fills the panel and never grows with its conversation: its thread scrolls, and its cards region is focusable |
| The rail's tooltip stayed over the opened app and took its clicks (3) | A press on a rail entry dismisses its tooltip, as Escape does |
| Preview pressed from Files changed nothing on screen (3) | Preview from Files moves to View, or Console when there is no view; Export keeps its tab |
| New → App was the only way back to an app being built, and reads as making a new one (3) | The palette offers "Open builder" for a start of its name, "build" or "apps" |

## Verification

Each fix has a test that fails without it, proven against the base's source (`report-test-changes --prove-added` in the pull request). The trials' own checks: Trial A's `guide-walk`, `skills-links` and `guide-refs`; Trial B's harness on both exports. The browser suites the fixes touch (`builder`, `builder-guide` P8-G4, `copilot-shell`, `copilot-cards`, `scenarios`, `accessibility`, `inbox`), the host's and the desktop's copilot allow-list tests, and `budget` pass locally; `pnpm verify` ran before the push.

## Left

- [#5447](https://github.com/lushly-dev/afd/issues/5447): OpenAI's reasoning models with tools need the Responses API.
- The exit record: the manual runs of `loam.yml`, `ci.yml` and `loam-desktop.yml` on one `main` commit after this pull request, `node scripts/loam-exit-check.mjs … --phase 8`, and the phase's rows in `STATUS.md` and the specification.
