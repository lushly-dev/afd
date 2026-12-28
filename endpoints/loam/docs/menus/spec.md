# Menus specification: an app's entries in the shell's menus

Issue: [#2095](https://github.com/lushly-dev/afd/issues/2095). A standalone step under [#3396](https://github.com/lushly-dev/afd/issues/3396), outside any phase (the owner's answer to [Q1](#q1-which-phase-takes-it)); follow-ups file there too.

| Field | Value |
| --- | --- |
| Area | Loam's `menus` surface ([architecture, surface catalog](../architecture.md#surface-catalog)), deferred out of phase 4 by D127 ([phase 4's section 9](../phases/4-settings/spec.md#9-menus-deferred-d127)) |
| Owner | The owner, who approved it on 2026-12-14 and answered the [questions](#questions-for-the-owner); the session that takes the standalone step under #3396 implements |
| Read first | [STATUS.md](../STATUS.md); the [job](#jobs-and-scenarios) and its [scenario](scenarios/); phase 4's [6.1 to 6.7](../phases/4-settings/spec.md#6-the-overlay-manager-d121) (the overlay manager, the popover's `menu` kind, who may answer), [7.2](../phases/4-settings/spec.md#72-confirm_prompt-and-confirmations) (confirmations) and [8.1](../phases/4-settings/spec.md#81-what-a-binding-is) (`when`); the documents specification's [type registry](../phases/2-documents/spec.md#2-the-document-type-registry) (`instanceCommands`) and its 4.2 (the check on every document command); the [decision log](../decisions.md) (D6, D54, D67, D71, D72, D82, D121, D127) |
| Elevation | Exact shapes, names, codes, files and tests. An implementing agent needs no further design decision; where it finds one, it stops and amends this document by pull request |

## Status

- **State: Implemented** (issue [#6136](https://github.com/lushly-dev/afd/issues/6136), merged in [#6298](https://github.com/lushly-dev/afd/pull/6298)), built from the **Approved** specification (2026-12-14 by the owner, through Trillium, at 19:37:59 UTC, on [#5197](https://github.com/lushly-dev/afd/pull/5197) at `ed705e06`: “Approve the #5197 design as a standalone step under #3396. Limit v1 to document actions with no extra input. Keep implementation separate.”). Written 2026-12-14 against `main` at `9f45e255` and revised the same day after two reviews and a re-check ([Review 2026-12-14](#review-2026-12-14)). The approval decides D245 to D249 ([Decisions](#decisions)) and answers Q1 to Q3, each as recommended.
- **What stays unchanged:**
  - The popover's `menu` kind is unchanged ([section 2](#2-what-this-does-not-change)).
  - Manifest versions 1 to 5 keep refusing `ui.menus` (`VERSION_SIX_KEYS`).
- **Last verified:** 2026-12-28, on the implementing branch of [#6136](https://github.com/lushly-dev/afd/issues/6136) merged with `main` through [#6397](https://github.com/lushly-dev/afd/pull/6397). Evidence read in the repository:
  - **Manifest:** `packages/manifest/schemas/app-manifest.v6.json` (`ui.menus`, `menu` reserved id, plus the connected-document keys from v5); `src/loam-rules.ts` (`VERSION_SIX_KEYS`, `menuRules`); `src/catalogs.ts` (`menus` with D246 wording and `servedFrom: 8`, `SHELL_DOMAINS_V3` adding `menu`); `src/needs-input.ts` and `src/core-rules.ts` (`needsInputBeyondDocument`); `src/types.ts` (`ManifestV6`, `MANIFEST_MENU_LIMIT`, `MANIFEST_MENU_NOT_INSTANCE`, `MANIFEST_MENU_TYPE_UNKNOWN`); `src/refusal-map.ts`; `profile-cases.json` (`ui-menus-served`, `ui-menus-version-five`, `reserved-id-menu`, M-25 refusal cases); Rust mirror in `packages/desktop/src-tauri/src/plugin_validate.rs` and `plugin_validate_ui.rs`.
  - **The kernel:** `packages/kernel/src/late/menu-commands.ts` (`menu-list` and `menu-run` in `late-menus`, measured `3,507` B of `3,600` B ceiling; `appsMinified` `461,380` B of `529,740` B ceiling, no raise); `src/journal-redact.ts` (`menu-list` per-caller journaled beside `notification-list`); `src/late/journal-wrappers.ts` and `src/kernel.ts` (`menu-run` in `JOURNAL_WRAPPERS` and `LATE_WRAPPED_COMMANDS`); `src/identity/identity-commands.ts` (`menu-run` in `HUMAN_COMMANDS`); `src/late/scope-change.ts` (`menu-` in `AT_CALL_SCOPE`, `menu-run` in `acts` for `#5933` replay); `src/late/mcp-options.ts` (`menu` category omitted from MCP).
  - **The popover:** `packages/kernel/src/overlays/commands.ts:399-500`. `popover-open` refuses an inactive app's port first (`OVERLAY_OWNER_INACTIVE`), then any anchor in the `shell` surface from an app (`OVERLAY_ANCHOR_NOT_FOUND`), then a menu item that is not the owner's own (`OVERLAY_ITEM_RESERVED`); its anchor's surface is one of `main`, `sidebar`, `inspector`, `panel` and `shell` (`:114-122`), and a menu holds at most 12 items (`POPOVER_MENU_ITEMS`, `:48`).
  - **The shell's own menus (updated after #6192, #6397, D262 and D265):**
    - `packages/chrome/src/sections/panel-menu.ts` (`#actions`, reading `menu-list` and calling `menu-run` lazily), owned alongside `packages/chrome/src/sections/documents-sidebar.ts` and `packages/chrome/src/sections/tree.ts`: a documents-tree row's menu is Open beside (not in the compact class), Rename, Put in a folder (in a project, since #6078), Move to a project (D265), Links and Trash, or Restore and Links for a trashed document, followed by one separator and one `From <app>` group when `menu-list` returns entries. A folder's row has a menu too, which is the shell's alone.
    - `packages/chrome/src/editor/tab-menu.ts` (lazy chunk loaded by `packages/chrome/src/editor/editor-group.ts` and wired in `packages/chrome/src/editor/editor.ts`): a tab's menu is Pin or Unpin, Close, Close others, Open beside (not in the compact class), Move to a new group, Move to a project (D265) and Copy for an agent (D262), followed by one separator and one `From <app>` group when `menu-list` returns entries. Named "Actions for <title>" before it opens. A menu opened by the keyboard gives focus back to the tab; one opened by a pointer, to what had focus before (APG's menu button). Tab moves to the active tab's editor and Shift+Tab to the tab. No type-ahead. Both menus share `packages/chrome/src/elements/context-menu.ts`.
  - **Documents:** the checklist app (`apps/checklist/loam-app.toml`, manifest version 6) adds `checklist-items-mark` and `checklist-reset` ("Untick every item") with `[[ui.menus]]`. `p4-base` holds `doc_checklist0000001` in `prj_atlas` (`docs/phases/4-settings/scenarios/p4-base.seed.json`).
  - **Issues read:** #2095, #6136 (including the 2026-12-27 comment settling order and grouping against D262 and D265).
- **Done:** manifest v6 (`ui.menus`, `SHELL_DOMAINS_V3`, `needsInputBeyondDocument`, Rust mirror), kernel `menu-list` and `menu-run` (`late-menus`), Chrome row and tab menus (`panel-menu.ts`, `tab-menu.ts`, `editor-group.ts`, `editor.ts`), checklist v6 (`checklist-items-mark`, `checklist-reset`), scenario test (`act-on-a-document-from-its-row.scenario.yaml`), web chunk and budget row (`lateMenusMinified`), Chromium tests (M-1 to M-8, M-19 to M-24), accessibility and Specimen captures (`documents-tree-menu-entries`, `editor-tab-menu-entries`).
- **Not done:** none for version 1 (merged in [#6298](https://github.com/lushly-dev/afd/pull/6298)).
- **Follow-ups:** none yet.

## Jobs and scenarios

The job is written first, as the `afd` skill asks. It is the one case of an app's menu that phase 4 could not find, and the reason menus need more than a popover.

| # | Job | When … I want … so that … | File |
| --- | --- | --- | --- |
| 1 | Act on a document from its row | When I see a document in the documents tree or in its tab, I want the actions its app offers for it in that row's menu, beside the shell's own, so that I act on it where I see it without opening it or switching apps | [`act-on-a-document-from-its-row`](scenarios/act-on-a-document-from-its-row.scenario.yaml) |

**Why a popover cannot serve it.** Steps 3 and 4 of the scenario assert what `popover-open` answers today:

| What the job needs | What the popover's `menu` kind gives |
| --- | --- |
| Entries in the shell's documents tree and tab strip | An anchor in the owner's own surface only: an app's anchor in the `shell` surface is `OVERLAY_ANCHOR_NOT_FOUND`, even while the app is active, and a document-type app such as checklist has no `main`, `sidebar`, `inspector` or `panel` to anchor in |
| Entries on any document's row, active or not | An app is active only while it is the active app or owns the active tab (phase 4's 6.1). For every other row, its port is `OVERLAY_OWNER_INACTIVE` |
| Entries the shell knows before any of the app's code runs | A call the app's code makes after the person's gesture reached it; the shell's tree and tab menus give no app that gesture |
| Entries an agent can list and the shell can check at load | Items an app passes at the moment it opens, which no command lists |

**The scenario runs as a test.** It uses Loam's runner (tag `loam-runner`), on the seed `p4-base`, with phase 4's step directives, executed by `packages/kernel/src/scenarios.test.ts` ([section 12](#12-exit-criterion-and-tests)).

**What writing it decided:**

- **The place is the document,** not the tree or the tab: both show the same entries (D246).
- **An agent lists the entries but does not choose one:** it calls the entry's command, whose name and input `menu-list` gives, at the same scope (D248).
- **A trashed document offers no app's entries:** the shell's Restore and Links stay.
- **The entry's input is the document alone,** so an entry runs without a prompt (D247, [Q3](#q3-entries-that-need-more-input)).
- **The target must be in the call's scope,** as an instance command's is, so the entry's command runs where it was listed (D246). From the review: the scenario's console is active while it lists and runs, so no step depends on checklist being active.

## Terms

Terms follow the [architecture's glossary](../architecture.md#12-glossary) and phase 4's. This specification adds:

| Term | Meaning |
| --- | --- |
| Menu place | A shell-owned menu an app may add entries to. Version 1 has one: `document` |
| Entry | One item an app adds to a place: its own command, run with the place's input |
| Invoker | The element whose menu it is: a documents-tree row or an editor tab |
| Target | The document the invoker shows |

## 1. Scope

**Version 1 serves one place, `document`:** the menu of a documents-tree row and the menu of an editor tab, for a document of one of the app's own types. Both list the same entries, after the shell's own. Both invokers show only documents of the active scope (the tree's rows are `document-list` at the call's scope, and tabs follow the scope), so a person never meets a target outside it.

Not in version 1, each a seam [section 11](#11-out-of-scope-and-the-seams-reserved) reserves:

- other places (an app's `list` or `tree` sidebar rows, the documents list's All projects rows, the title bar, the status bar, a project row);
- an entry on another app's document type;
- submenus, checkable entries, icons, type-ahead, and a chord shown beside an entry;
- an entry whose command needs input beyond the document ([Q3](#q3-entries-that-need-more-input)).

## 2. What this does not change

- **The popover's `menu` kind** (phase 4's 6.4) stays as it is: an app opens its own menu of its own commands, from its own surface, while it is active. Its codes, its limit of 12 items and its paths (6.1) are unchanged.
- **`ui.menus` stays refused** until the step that serves it ([section 13](#13-implementation-plan)) accepts it at version 6, in the same pull request that changes the refusal.
- **The shell's own items** in both menus keep their order, labels, names and keyboard behaviour. The changes this specification makes are listed in [section 6](#6-keyboard-and-focus): the app's group in both menus, and closing the editor tab menu when its tab leaves.
- **The documents check** (documents specification 4.2): an entry's command is an instance command, and every call it makes is checked as any other.

## 3. The manifest (D245)

```toml
[[ui.menus]]
place = "document"                # the one place of version 1
command = "checklist-reset"       # the app's own; an instance command of every type it applies to
label = "Untick every item"       # optional; default: the command's title
types = ["checklist"]             # optional; default: the app's types whose instance_commands list the command
when = "project"                  # optional; `project` or `!project`
```

- **Version:** a key of manifest version 6, `app-manifest.v6.json`. `/ui/menus` joins a `VERSION_SIX_KEYS` table in `loam-rules.ts`, so `versionKeyFindings` refuses it under versions 1 to 5 as it refuses version 5's keys: `MANIFEST_SURFACE_UNAVAILABLE`, "`ui.menus` is a key of version 6, and this manifest says `manifest_version = 5`", suggesting "Set manifest_version = 6". `refusal-map.ts`'s `/ui/menus` row goes, since the schema of version 6 holds the key and `versionKeyFindings` answers below it. Its `surfaceRow` branch for a `menus` surface under `ui.surfaces` stays, saying "`menus` is not a surface: declare entries at `ui.menus`, from manifest version 6", with no phase.
- **Kinds:** native and view apps. A mounted app's `ui.menus` is `MANIFEST_SURFACE_KIND`, as its `ui.new` is.
- **The shell's domain:** `menu` joins the shell's domains (`SHELL_DOMAINS_V3` in `catalogs.ts`, which `refusal-map.ts`, `read-plugin.ts` and `read-pack.ts` read in place of `SHELL_DOMAINS_V2`) and the reserved `plugin.id` values of `app-manifest.v6.json`, the one schema compiled into the validator that reads every version, so no app, whose one domain is its id, declares a `menu-*` command beside the shell's at any version. The older schema files are left as they are. No app in this repository has the id `menu`.
- **Up to 5 entries** per app per place, counted by place in `loam-rules.ts`, so a later place has its own 5.
- **One entry per command** per place.
- **The label** is the given `label`, or else the command's `title`. Either must be plain text of 1 to 40 characters, with no control or bidirectional characters and no "Loam" as a word.
- **The entry's id** is `<instance>:<command>`, stable for as long as the manifest declares it.

**Refused at load,** each with its key and a suggestion, as a profile case in `profile-cases.json`:

| Example | Code | Key | Suggestion |
| --- | --- | --- | --- |
| `place = "sidebar"` | `MANIFEST_INVALID` (the schema's `enum`; its own `/ui/menus/*/place` row in `refusal-map.ts`) | `ui.menus[0].place` | Use `document`, the one place version 1 serves |
| `when = "editor"` | `MANIFEST_INVALID` (the schema's `enum`; its own `/ui/menus/*/when` row) | `ui.menus[0].when` | Use `project` or `!project`; the chrome's focus terms do not apply to a menu |
| `command = "checklist-nowhere"` | `MANIFEST_COMMAND_UNKNOWN` | `ui.menus[0].command` | Declare it in `commands` |
| A declared command that no type's `instance_commands` lists | `MANIFEST_MENU_NOT_INSTANCE` | `ui.menus[0].command` | List it in a document type's `instance_commands`, or remove the entry |
| `types = ["list"]`, a type of the app whose `instance_commands` do not list the command (a kit type lists none) | `MANIFEST_MENU_NOT_INSTANCE` | `ui.menus[0].types[0]` | List the command in that type's `instance_commands`, or leave the type out |
| `types = ["notes"]` from the checklist app | `MANIFEST_MENU_TYPE_UNKNOWN` | `ui.menus[0].types[0]` | Name one of the app's own `ui.documents` |
| `checklist-item-toggle`, which requires `item` too | `MANIFEST_COMMAND_NEEDS_INPUT` | `ui.menus[0].command` | Give the command's other inputs defaults, or remove the entry |
| A sixth entry for `document` | `MANIFEST_MENU_LIMIT` | `ui.menus[5]` | Keep at most 5 entries per place |
| Two entries for `checklist-reset` | `MANIFEST_DUPLICATE` | `ui.menus[1].command` | Keep one entry per command |
| `label = "Open in Loam"`, or no label and a title with "Loam" | `MANIFEST_TITLE_RESERVED` (phase 4's 6.6) | `ui.menus[0].label` | Leave "Loam" out of the label |
| A label, or a defaulted title, over 40 characters or with a control or bidirectional character | `MANIFEST_TEXT_INVALID` | `ui.menus[0].label` | Give a plain `label` of at most 40 characters |
| A mounted app's `ui.menus` | `MANIFEST_SURFACE_KIND` | `ui.menus` | Menus are for native and view apps |
| An app at version 5 declaring `ui.menus` | `MANIFEST_SURFACE_UNAVAILABLE` (`versionKeyFindings`) | `ui.menus` | Set manifest_version = 6 |
| `plugin.id = "menu"`, at any version | `MANIFEST_ID_RESERVED` | `plugin.id` | Choose another id |

**"Needs input"** is a new predicate beside `needsInputShape` in `packages/manifest/src/needs-input.ts`, `needsInputBeyondDocument(schema)`. The command's input schema passes only when all of these hold:

- with `document` taken out of every `required` (at the root and in each `allOf`, `anyOf` or `oneOf` branch), `needsInputShape` says it needs none;
- `properties.document` exists and is `{ type: 'string' }`, with at most `minLength` of 1 or less, `maxLength` of 128 or more, and annotations (`title`, `description`, `examples`);
- any other keyword on `document` (`pattern`, `format`, `enum`, `const`, `$ref`, a composition) fails it closed;
- the root's `additionalProperties` is not `false` without `document` among its `properties`;
- the manifest's validator, `fromJsonSchema` as `needsInput` uses it in `core-rules.ts`, accepts `{ document: <a 128-character id> }` and `{ document: 'd' }`, which catches what the shape cannot see: a `oneOf` met twice, `not`, `if`, `then`, `else`, `maxProperties` or `propertyNames` at the root.

Otherwise the entry is `MANIFEST_COMMAND_NEEDS_INPUT`. **Accepted:** `checklist-reset`, whose input is `checklist-document.input.json` (`document` alone, 1 to 128 characters).

## 4. Which entries a row lists

`menu-list { place: 'document', document }` lists, for the caller, the entries of the target's type, by these rules, first to last:

1. **The target is read under `decideAccess`** on its own project. A document that is missing, or that the actor may not read, is `DOCUMENT_NOT_FOUND`, in the same bytes as a missing id (documents specification 4.2).
2. **The target must be in the call's effective scope,** or it is `SCOPE_MISMATCH`, with 4.2's message and suggestion, for a person or for an agent, as an instance command's is. So `when` and every entry are decided at the scope the entry's command will run in.
3. **A trashed target, or one in an archived project, lists none.** The shell's Restore and Links are not entries; an archived project's instance mutations are `PROJECT_ARCHIVED`, and version 1 keeps no read-only entries apart.
4. **The type's instance must be enabled** in the call's scope, its manifest accepted and its instance discovered. Otherwise its entries are not listed: an app disabled for the project, gated by an experiment that is off for the person (phase 4's 5.3), or whose type is unavailable. No handler frame or surface of the app needs to be running.
5. **An entry is listed for its types only,** given or defaulted (section 3).
6. **`when`:** `project` holds when the call's scope has a project, and `!project` when it is at workspace level.
7. **For the agent interface,** an entry whose command is not exposed to agents (`expose.agent = false`) is left out.
8. **The order is the manifest's.** One app owns a type, so a menu holds one app's group at most.

**Each entry listed** is `{ id, label, command, instance, app, input }`:

- `app` is the instance's title, as `palette-search` rows carry it;
- `input` is `{ document: <target> }`, the exact input `menu-run` calls with.

**Not considered when listing:**

- **Autonomy (phase 4's section 4):** a person's own call is not an agent's, and an agent calls the command itself, where autonomy applies.
- **`confirm_prompt`:** an entry whose command declares it is listed; choosing it raises the confirmation (section 5).

**The active app does not matter.** The `menus` row's "App entries deactivate" means here that an entry goes when its app is disabled or not discovered (rule 4), not when another app becomes active. That is D246's amendment to the architecture.

## 5. Commands

| Command | Input | Result | Category |
| --- | --- | --- | --- |
| `menu-list` | `{ place: 'document'; document: string }` | `{ entries: MenuEntryV1[] }` | `menu`, read-only |
| `menu-run` | `{ place: 'document'; document: string; entry: string }` | `{ command: string; data?: unknown }` | `menu`, mutation |

Both are `late` commands, in a `late-menus` chunk beside `late-editor`, registered by `loadLate`. Both match `AT_CALL_SCOPE` (`scope-change.ts:111` gains `menu-`), so line 4 of a call decides them at the call's scope, and a `workspace: false` agent member lists entries in a project it may enter.

**Who may call them (D248):**

| Path | `menu-list` | `menu-run` |
| --- | --- | --- |
| A human gesture (phase 4's 6.5) | Yes | Yes |
| The agent interface | Yes | **`HUMAN_REQUIRED`**: `menu-run` joins `HUMAN_COMMANDS`, as `palette-run` did, so the middleware refuses it before the handler reads anything, with that list's suggestion. `menu-list`'s description says to call an entry's command with its `input` instead |
| An app's port | `CALL_NOT_GRANTED` | `CALL_NOT_GRANTED` |

- **Not served over MCP:** `mcp-options.ts` leaves out the `menu` category by name, as it leaves out `copilot`, `pack` and `task`. A connected agent calls the entry's command, which is served wherever that app's commands are.
- **The journal:** `menu-list` is the shell's read each time a menu opens, so `journalsCommand` (`journal-redact.ts`) gives it `notification-list`'s per-caller branch (#2105): recorded for an agent, MCP or an app, left out for the shell's own read. It is not added to `UNJOURNALED_COMMANDS`, which would leave every caller's read unrecorded. `menu-run` is a journal wrapper: it joins `JOURNAL_WRAPPERS` and `LATE_WRAPPED_COMMANDS`, and its command's call is nested by `parent`, with the same redaction, as `notification-act`'s action is.

**`menu-run`, in order:**

1. **The path check above,** by the middleware.
2. **List again.** It lists the target's entries again by [section 4](#4-which-entries-a-row-lists), so rules 1 and 2 answer first. If `entry` is not among them now, it is `MENU_ENTRY_UNAVAILABLE`, suggesting "Open the menu again". This covers an app disabled, a document trashed, a project archived, or a manifest changed after the menu opened. Nothing runs. A replay lists again from the replayed store and manifests, guided by the passed checks recorded on the `menu-run` entry (#5933) when its scope or app changed while the nested action was running.
3. **Run the command.** It runs the entry's command with the entry's `input`, as the person, at the call's scope; `menu-run` never calls `applyScopeChange` (D72). The call goes through the whole order of a call: access, `confirm_prompt` and limits.
   - **A `confirm_prompt` command** raises its confirmation in the slot, as a human gesture's does (phase 4's 7.2). While the slot is held, the call is `OVERLAY_MODAL_BUSY` and nothing runs.
4. **The result.**
   - **On success,** it is `{ command, data }`, with the command's `data`. The command's own undo stands, as it does for any call of it.
   - **On failure,** the command's error is passed on unchanged. The chrome shows its message and suggestion as a `danger` toast, except `MENU_ENTRY_UNAVAILABLE`, which is a `warning` toast.

## 6. Keyboard and focus

**What each menu keeps,** as it is today (Status lists where):

| | Documents-tree row | Editor tab |
| --- | --- | --- |
| Opening | Shift+F10 or the context-menu key on the row; a secondary press on the row; a pointer's More button | Shift+F10 or the context-menu key on the tab; a secondary press (on macOS, Control and a press); the tab's More button |
| The menu's name | "Actions for <title>" | "Actions for <title>" |
| Focus on opening | The first item | The first item |
| Up, Down, Home, End | Move, wrapping | Move, wrapping |
| Escape, or a choice | Focus to the row | Focus to the tab when opened by the keyboard; to what had focus before when opened by a pointer |
| Tab | Closes; focus to the row, and the browser's Tab moves on from it | Closes; focus to the active tab's editor |
| Shift+Tab | Closes; focus to the row, and Shift+Tab moves back from it | Closes; focus to the tab |
| A light dismiss | Focus back to the row if it was in the menu; otherwise where it went | The same, to the tab or to what had focus before |

**The two changes,** to both menus (step 3 of the [plan](#13-implementation-plan)):

1. **The app's group.** It joins the single existing menu (no second menu) after all of the shell's own items — including D265 (`Move to a project`) and D262 (`Copy for an agent`), which keep their existing order (row menu: Open beside, Rename, Put in a folder, Move to a project, Links, Trash; tab menu: Pin/Unpin, Close, Close others, Open beside, Move to a new group, Move to a project, Copy for an agent) — separated by one `role="separator"`. It is `role="group"`, named "From <app>" (phase 4's 6.6), and its visible heading is not focusable, like the New menu's `In One-offs` (phase 2's P2-D8). Up, Down, Home and End move through its items as through the shell's, skipping the separator and the heading. `menu-list` is read when the menu opens: the shell's items show at once, and the group is added when the read answers, if the menu is still open, without moving focus. If the read fails, the group is not shown and the failure goes to the console.
2. **When the invoker leaves:** an editor tab menu closes when its tab closes, handing focus that was in the menu to where the editor area puts it (its group's next tab, or the area itself when it was the last). A documents-tree row's menu stays open when its row is trashed or moved into a closed folder — as #6192 built and tested — closing when the project or person changes, handing focus to the nearest surviving row on Escape, and refusing any app entry chosen for a trashed document with `MENU_ENTRY_UNAVAILABLE` (`warning` toast) while running nothing *(staff decision of 2026-12-28 following #6192; the owner's 2026-12-14 approval does not cover this point)*.

**Choosing an entry** closes the menu and gives focus back as Escape does; only then does `menu-run` run. A prompt it opens gives focus back to the same place when it closes (phase 4's 6.7).

## 7. Dismissal

The menu stays a chrome popover (`popover="auto"`), as both menus are today. It is not an overlay record: only `menu-run` is journaled (D249).

| What happens | The menu | Focus | Runs |
| --- | --- | --- | --- |
| Escape | Closes | As section 6's table | Nothing |
| Tab or Shift+Tab | Closes | As section 6's table | Nothing |
| A press outside | Closes | As a light dismiss in section 6's table | Nothing |
| Choosing an entry | Closes | As Escape | `menu-run` |
| Another menu opens | Closes, replaced | Into the new menu | Nothing |
| The tab closes | Closes | Section 6's change 2 (next tab, or the area) | Nothing |
| The document row is trashed or moved into a closed folder | Stays open *(staff decision, 2026-12-28, following #6192)* | Unchanged; Escape returns focus to the nearest row | Choosing an app entry for a trashed document is `MENU_ENTRY_UNAVAILABLE`, a `warning` toast; nothing runs |
| The scope changes, or another section opens | Closes, as its invoker leaves | Section 6's change 2, or where the change put it | Nothing |
| A modal or a prompt takes the slot | Closes | Into the slot | Nothing |
| The app is disabled while the menu is open | Stays as it was | Unchanged | Choosing it is `MENU_ENTRY_UNAVAILABLE`, a `warning` toast |

## 8. Acceptance examples

Each row is a test the step adds ([section 12](#12-exit-criterion-and-tests)). Unless a row says otherwise, the setup is `p4-base` in `prj_atlas` with checklist at manifest version 6 declaring `checklist-reset` as an entry, and console the active app.

| # | Given | When | Then |
| --- | --- | --- | --- |
| **Keyboard and focus** | | | |
| M-1 | Focus on `Launch checklist`'s row in the documents tree | Shift+F10 | "Actions for Launch checklist" opens; focus is on Open beside; after Trash come a separator and "From Checklist", holding Untick every item |
| M-2 | M-1's menu open, focus on Untick every item | Down | Focus wraps to Open beside |
| M-3 | M-1's menu open, focus on Trash | Down | Focus moves to Untick every item, past the separator and the heading |
| M-4 | M-1's menu open, focus on Untick every item | Enter | The menu closes, focus is on the row, `menu-run` is journaled with `checklist-reset` nested, and every item is unticked |
| M-5 | The checklist's tab focused | The context-menu key | "Actions for Launch checklist" opens on the tab, with the same group after Copy for an agent |
| M-6 | M-5's menu open | Escape | The menu closes, focus is on the tab, and the journal holds no new entry |
| M-7 | The checklist's editor focused, then a press on its tab's More button | Escape | Focus goes back to the editor, as before this change |
| M-8 | `menu-list` held unanswered | Shift+F10 on the row, then Down | Focus moves among the shell's items; when the read answers, the group appears and focus stays put |
| **Scope** | | | |
| M-9 | Checklist disabled for `prj_atlas` | `menu-list` on `doc_checklist0000001` | `entries: []`; the menu shows the shell's items alone, with no separator |
| M-10 | The entry declares `when = "!project"` | `menu-list` on the Atlas document | `entries: []`; on a workspace-level checklist, at workspace level, the entry is listed |
| M-11 | The call at workspace level, or in `prj_beacon` | `menu-list` or `menu-run` on the Atlas document | `SCOPE_MISMATCH`, suggesting `scope-set { project: "atlas" }` to a person and `document-get` to an agent; nothing runs |
| M-12 | A person who is not a member of a restricted project | `menu-list` on one of its documents | `DOCUMENT_NOT_FOUND`, the same bytes as a missing id |
| M-13 | `prj_atlas` archived | `menu-list` on the Atlas document | `entries: []` |
| M-14 | The agent interface | `menu-list`, then `menu-run` | The entry is listed with its `input`; `menu-run` is `HUMAN_REQUIRED` before any read; the entry's command called directly at the same scope succeeds |
| M-15 | The entry's command declares `expose.agent = false` | `menu-list` from the agent interface | `entries: []`; from a human gesture, the entry is listed |
| M-16 | Tally's port | `menu-list` | `CALL_NOT_GRANTED` |
| M-17 | The entry's command declares `confirm_prompt` | `menu-run` from a human gesture | A confirmation opens in the slot; Decline runs nothing (phase 4's 7.2) |
| M-18 | The MCP surface of a local deployment | `tools/list` | No `menu-list` or `menu-run` |
| **Dismissal** | | | |
| M-19 | M-1's menu open | Tab | The menu closes, focus moves on from the row out of the tree, and nothing runs |
| M-20 | M-1's menu open | A press on the editor area | The menu closes, focus is where the press landed, and nothing runs |
| M-21 | M-1's menu open | Another tab trashes the document, then the person chooses Untick every item (or presses Escape) | Following #6192 *(staff decision, 2026-12-28)*, the row leaves while the menu stays open; choosing Untick every item closes the menu, returns focus to the nearest row, shows `MENU_ENTRY_UNAVAILABLE` (`warning` toast) and runs nothing (Escape likewise returns focus to the nearest row) |
| M-22 | M-5's menu open | A call of `editor-close` closes the tab | The menu closes, and focus goes where the editor area puts it |
| M-23 | M-1's menu open | An owner disables checklist for Atlas, then the person chooses Untick every item | `MENU_ENTRY_UNAVAILABLE`, a `warning` toast saying to open the menu again, and nothing runs |
| M-24 | M-1's menu open | Mod+Alt+P opens the project switcher | The menu closes, and focus is in the switcher |
| **The manifest** | | | |
| M-25 | Each row of section 3's refusal table | Load | Refused with that code, key and suggestion |

## 9. Accessibility

- **Roles:** each menu is `role="menu"`, named "Actions for <title>". Items are `menuitem`, the separator is `separator`, and the app's group is `group`, named "From <app>".
- **An entry's name** is its label alone. The group carries the app.
- **Checks:** axe WCAG 2.2 AA over both menus with the group open, in three themes and both densities, under forced colors and in the compact class. Specimen captures `documents-tree-menu-entries` and `editor-tab-menu-entries`.

## 10. Security

- **An app adds entries to its own types' documents only** (D247), and only for the types whose `instance_commands` list the command. It cannot put a command in another app's menu, in a shell item's place, or on a document it does not own.
- **No app can shadow the commands:** `menu` is a shell domain for every manifest version.
- **An entry runs only what the app could already run:** its own instance command, on a document the person may read, at the call's scope, with an input the kernel builds. The app supplies no input and no target.
- **Only a person chooses an entry.** An agent's `menu-run` is `HUMAN_REQUIRED` before the handler reads anything. The command itself is open to agents as it is today, so the menu gives no agent a way around autonomy or `confirm_prompt`.
- **Labels are plain text,** rendered as text, at most 40 characters, with no control or bidirectional characters and "Loam" refused as a word, so an entry cannot pass for the shell's own.
- **Listing tells nothing** a person could not already read: rules 1 and 2 answer before any entry is read.
- **The journal** redacts `menu-run`'s nested call as it redacts `notification-act`'s.

## 11. Out of scope, and the seams reserved

| Not here | The seam |
| --- | --- |
| Other places | `place` is an enum; a new place adds a value, its input, its rules and its own limit here |
| An entry on another app's type | Would need a grant and the `calls` rules of phase 5's 9.1 |
| Entries that need more input | [Q3](#q3-entries-that-need-more-input); phase 4's 7.1 input prompt is the path |
| Read-only entries in an archived project | Rule 3 could keep entries whose command only reads |
| Submenus, checkable entries, icons, type-ahead | `MenuEntryV1` can grow optional fields; type-ahead would change the shell's items too |
| A chord beside an entry | `keybinding-list`'s active binding for the command; rendering keys is #1670 |
| Native menus on the desktop host | Phase 6's host; the commands are the same |

## 12. Exit criterion and tests

**The criterion:** the scenario passes in `kernel/src/scenarios.test.ts`, and every row of section 8 passes in its layer on `main`.

| Layer | Where | Rows |
| --- | --- | --- |
| Manifest profile cases | `packages/manifest/src/profile-cases.json`; `later-ui-menus` replaced by `ui-menus-served`, the version case and the refusal cases | M-25 |
| Kernel units | `packages/kernel/src/late/menu-commands.test.ts`; the MCP row in the MCP surface's existing test | M-9 to M-18, M-23's code |
| Chromium | `packages/web/test/browser/documents/menus.test.ts` | M-1 to M-8, M-19 to M-24 |
| Accessibility | `documents/accessibility.test.ts`, `specimen.test.ts` | Section 9 |

## 13. Implementation plan

One standalone step under #3396 (Q1), implemented in one pull request for [#6136](https://github.com/lushly-dev/afd/issues/6136):

1. **The manifest** (`packages/manifest`): `schemas/app-manifest.v6.json` with `ui.menus`; `VERSION_SIX_KEYS` in `src/loam-rules.ts`, with the rules of section 3 and `MANIFEST_MENU_LIMIT`, `MANIFEST_MENU_NOT_INSTANCE` and `MANIFEST_MENU_TYPE_UNKNOWN` in `src/types.ts`; `needsInputBeyondDocument` in `src/needs-input.ts`; `SHELL_DOMAINS_V3` in `src/catalogs.ts`, read by `src/refusal-map.ts`, `src/read-plugin.ts` and `src/read-pack.ts`, and `menu` among `app-manifest.v6.json`'s reserved ids; the `/ui/menus/*/place` and `/ui/menus/*/when` rows and the reworded `menus` surface branch in `src/refusal-map.ts`, and its `/ui/menus` row removed; `profile-cases.json`. `catalogs.ts`'s `servedFrom` for `menus` becomes the phase open when the step lands, since Q1 puts it outside any phase; no message prints it, since the `surfaceRow` branch stays.
2. **The kernel** (`packages/kernel`): `src/late/menu-commands.ts` with `menu-list` and `menu-run` (sections 4 and 5) and its units; `menu-run` in `HUMAN_COMMANDS`, `JOURNAL_WRAPPERS` and `LATE_WRAPPED_COMMANDS`; `menu-list` beside `notification-list` in `journalsCommand`'s per-caller branch, and not in `UNJOURNALED_COMMANDS`; `menu-` in `AT_CALL_SCOPE`; the `menu` category in `mcp-options.ts`.
3. **The chrome** (`packages/chrome`): `src/sections/panel-menu.ts` (owned beside `src/sections/tree.ts` and `src/sections/documents-sidebar.ts` since #6192) and `src/editor/tab-menu.ts` (loaded lazily by `src/editor/editor-group.ts` and wired in `src/editor/editor.ts`) read `menu-list`, render the app's group, and call `menu-run`, sharing `src/elements/context-menu.ts`; `tab-menu.ts` closes when its tab closes (section 6, change 2), while `panel-menu.ts` keeps #6192's row-menu behaviour on trash or folder collapse *(2026-12-28 staff decision)*.
4. **The web build** (`packages/web`): the `late-menus` chunk in `vite.config.ts`'s `STAGED_DOMAIN_CHUNKS`, and its row (`lateMenusMinified`: measured 3,507 B, ceiling 3,600 B) in `scripts/budget.mjs` and `scripts/ceiling-amendments.mjs`, with `appsMinified` measured at 461,380 B of 529,740 B after merging #6397 (no raise needed).
5. **Checklist** (`apps/checklist`): manifest version 6, with two instance commands:
   - `checklist-items-mark { document, done: string[] }`: marks exactly the items whose ids `done` lists as done and every other item not done, ignoring ids it does not hold; undoable, its undo the same command with the ids that were done before. It needs input, so it is never an entry.
   - `checklist-reset { document }`, "Untick every item": marks every item not done; undoable, its undo `checklist-items-mark` with the ids that were done before. Its entry is `[[ui.menus]] place = "document"`, `command = "checklist-reset"`, `label = "Untick every item"`.
6. **The scenario** runs as a test. The architecture's `menus` row, `catalogs.ts`'s `onSwitch` and the glossary take D246's wording.

## Questions for the owner

### Q1. Which phase takes it

The owner's comment of 2026-11-23 leaves this to the owner once this draft is ready.

**Answered 2026-12-14 by the owner, as recommended:** one standalone step under #3396, outside any phase, recorded with D245 in the decision log. No phase epic changes.

- **Recommended:** a step under [#3396](https://github.com/lushly-dev/afd/issues/3396), outside a phase. It is one pull request and depends on nothing phase 8 builds. Confidence: medium.
- **The alternative:** a step of phase 8, whose first consumer, Mail, may want entries on its threads. That would need a place this version does not have.

### Q2. A second place in version 1

**Answered 2026-12-14 by the owner, as recommended:** document actions only, from the documents-tree row and the editor tab; no sidebar place (D246).

- **Recommended:** no. Ship `document` alone, and add an app's own `list` and `tree` sidebar rows (`place = "sidebar-item"`) when an app needs it. Confidence: medium. Those rows are also rendered by the shell, so a popover cannot reach them either, but no job asks for them yet.

### Q3. Entries that need more input

**Answered 2026-12-14 by the owner, as recommended:** no entry whose command needs input beyond the document, and no prompt flow (D247).

- **Recommended:** refuse them in version 1 (`MANIFEST_COMMAND_NEEDS_INPUT`), as `ui.new` does. Confidence: high. Phase 4's 7.1 input prompt could collect the rest later without changing the entry's shape.

## Decisions

Proposed as DM1 to DM5 and decided with the owner's approval of 2026-12-14, numbered D245 to D249 in the [decision log](../decisions.md), the next free numbers then (D244 had been taken by #5195).

| Number (proposed as) | Decision |
| --- | --- |
| D245 (DM1) | `ui.menus` is a key of manifest version 6, for native and view apps: entries of the app's own instance commands, at most 5 a place, with an optional label, types and `when`. `menu` is a shell domain for every version |
| D246 (DM2) | Version 1's one place is `document`: a documents-tree row's menu and an editor tab's menu list the same entries, for a target in the call's scope, whatever app is active. The `menus` row's "App entries deactivate" reads "an app's entries go when it is disabled or not discovered" |
| D247 (DM3) | An entry's input is `{ document }` alone, built by the kernel; an app adds entries only to its own document types whose `instance_commands` list the command |
| D248 (DM4) | `menu-list` is open to a human gesture and the agent interface; `menu-run` is a human command (`HUMAN_COMMANDS`); an app's port gets `CALL_NOT_GRANTED` for both. Neither is served over MCP |
| D249 (DM5) | The menus stay chrome popovers, not overlay records. `menu-run` is a journal wrapper with its command nested, and lists the entries again before it runs (`MENU_ENTRY_UNAVAILABLE`). D127's `menu` popover kind is unchanged |

## Error codes

| Code | Where | Meaning |
| --- | --- | --- |
| `MANIFEST_MENU_NOT_INSTANCE` | Load | The entry's command is not an instance command of a type it applies to |
| `MANIFEST_MENU_TYPE_UNKNOWN` | Load | `types` names a type the app does not declare |
| `MANIFEST_MENU_LIMIT` | Load | More than 5 entries in one place |
| `MENU_ENTRY_UNAVAILABLE` | `menu-run` | The entry is not listed for the target now |
| Reused: `MANIFEST_INVALID`, `MANIFEST_COMMAND_UNKNOWN`, `MANIFEST_COMMAND_NEEDS_INPUT`, `MANIFEST_DUPLICATE`, `MANIFEST_TITLE_RESERVED`, `MANIFEST_TEXT_INVALID`, `MANIFEST_SURFACE_KIND`, `MANIFEST_SURFACE_UNAVAILABLE`, `MANIFEST_ID_RESERVED`, `DOCUMENT_NOT_FOUND`, `SCOPE_MISMATCH`, `HUMAN_REQUIRED`, `CALL_NOT_GRANTED`, `OVERLAY_MODAL_BUSY` | | As their sections say |

Every new code carries a `suggestion`, as section 3's table and section 5 give.

## Review 2026-12-14

Two independent reviews of `712ce440`, Gemini 4 Neon (high) and Opus 5.5 (high), each with the same brief and a read-only checkout; both said revise. What they found, and the answer, in this revision:

- **Refusal codes:** `VALIDATION_ERROR` is not a manifest code. The enums are `MANIFEST_INVALID` with their own rows; the limit is `MANIFEST_MENU_LIMIT`, counted per place; duplicates reuse `MANIFEST_DUPLICATE`.
- **Version and refusal:** `/ui/menus` is a `VERSION_SIX_KEYS` key, refused below version 6 by `versionKeyFindings`; the surface branch stays, with no phase; `servedFrom` is decided per Q1's answer; `menu` is reserved as a shell domain.
- **"Needs input":** the cited file was the kernel's mounted-command check. The rule is now a manifest predicate, with the keywords it decides and those that fail it closed.
- **Types:** an entry applies only to types whose `instance_commands` list its command, by default and when named, so no listed entry meets `DOCUMENT_TYPE_MISMATCH`.
- **Label edge cases, mounted apps and `expose.agent = false`:** each now has a rule.
- **Journal:** `menu-list` is unjournaled for the shell's read; `menu-run` is a journal wrapper; replay lists again from replayed state.
- **`HUMAN_REQUIRED` before any read:** `menu-run` joins `HUMAN_COMMANDS`, so no agent probes a document through it.
- **Scope:** the target must be in the call's scope (`SCOPE_MISMATCH`), as no invoker shows another scope's document; this replaces the per-call scope of the draft, and the agent's direct call then runs where the entry was listed. Both commands join `AT_CALL_SCOPE`. An archived project lists no entries.
- **The menus as they are:** the tab menu is named "Actions for <title>"; neither menu has type-ahead (dropped); the tab menu's pointer focus return, Tab and Shift+Tab are kept. Section 6 now separates what each menu keeps from the two changes: the group, and closing when the invoker leaves.
- **The case against the popover:** an app owning the active tab is active, so the anchor carries the case; the scenario runs the active-app step first and the inactive one second, which leaves console active for the rest.
- **The scenario:** a done item is made by toggling, not by an undo-only field; a step at workspace level proves the scope rule.
- **The plan:** `checklist-reset`'s undo is a named command; the chunk, its budget row, the MCP exclusion and the chrome files are listed.
- **Not taken:** none.

A focused re-check of the revision by a fresh Opus 5.5 (high) found six more, all taken: `menu-list` takes `notification-list`'s per-caller branch in `journalsCommand` rather than `UNJOURNALED_COMMANDS`; the "needs input" predicate also parses with the manifest's validator; `menu` is reserved in the compiled version 6 schema and `SHELL_DOMAINS_V3`'s three readers are named; the tree row's secondary press is listed; M-7 uses the More button, as the existing test does; the scenario's header names the right step.
