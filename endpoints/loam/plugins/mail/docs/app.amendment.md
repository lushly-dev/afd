# Mail: the native app's amendment (step F7)

The rest of `mailapp`, the native app of the [plugin's specification](plugin.spec.md), beyond the
send slice of its [13.1](plugin.spec.md#131-the-send-slice-before-loams-step-7). Sections
[13](plugin.spec.md#13-the-native-app) and [18](plugin.spec.md#18-implementation-plan) of that
specification left it to an amendment "with its jobs and views" after Loam's phase 5 step 7, which
was built on 2026-11-24 ([its record](../../../docs/phases/5-copilot/spec.md#step-7-2026-11-24)).
This document continues the plugin specification's decisions (M30 to M40) from M41. Read the
[status](../../../../../docs/features/active/mail/STATUS.md) first.

## Status

- **State:** approved 2026-11-30 when the owner answered [Q1 to Q5](#questions-for-the-owner),
  each as recommended: Q1 (c), Q2 (b), Q3 (b), Q4 (b), Q5 confirmed. Merged as
  [#3523](https://github.com/lushly-dev/afd/pull/3523) after two independent reviews (Gemini 4 Neon
  `high` and Claude Opus 5.5 `high`, both "revise", 2026-11-30), every finding fixed
  ([3.3](#33-reviewed-and-walked)). Issue [#3459](https://github.com/lushly-dev/afd/issues/3459),
  under epic [#3473](https://github.com/lushly-dev/afd/issues/3473), which took over from
  [#1547](https://github.com/lushly-dev/afd/issues/1547).
- **Written:** 2026-11-29, against `main` at `57d4102aa`, on `t3/mail-epic-icloud-live-changes`;
  **revised** 2026-11-30 with `main` merged in at `76f8cc6b6`. Loam's phase 5 milestones A and B
  were reached on 2026-11-26 and 2026-11-29.
- **Covers:** the person's jobs with mail in Loam and which of them the app serves (section 3);
  the views and what each calls (section 4); the `calls` grant that replaces 13.2's, the instance
  entry's exposures, and the commands held for a person with the preview Loam shows for each
  (section 5); how mail's content is shown (section 6); what the app holds (section 7); its errors
  in the person's words (section 8); security (section 9); what it needs from the engine and from
  Loam that does not exist (sections 10 and 11); the plan, F7a to F7m (section 13), and tests
  (section 14).
- **Does not cover:** composition with Umbel (the proposal's phase G); the hosted lane (Loam's
  milestone C); the views' visual design, which follows the `loam-design` skill and a
  `components-brief` call when each view's markup is written; accounts, tokens, the policy and
  rebuilds, which stay at the terminal (phase 5's 7.2).
- **Read for this document:** `AGENTS.md`; the `afd` skill and its `jobs-first.md`; the plugin
  specification (Status, 1, 3, 5, 6, 8, 10, 11, 12.3, 13, 14, 17, 18, 20, Q1 to Q5); the Mail
  proposal's [1](../../../../../docs/features/active/mail/mail.proposal.md#1-problem-and-goal),
  [4.4](../../../../../docs/features/active/mail/mail.proposal.md#44-trust-and-authority),
  4.6 to 4.8, 5 and 9; the engine's specification (6.4, 7.2, 7.3, 8, 9.1 to 9.5, 10, 11, 12); Loam's
  phase 5 specification (7.1 to 7.5, 8, 9.1 to 9.3, 9.5's confirmation groups, step 7's record and
  its follow-ups); Loam's [STATUS](../../../docs/STATUS.md) (phase 5 rows and follow-ups); the
  `loam-design` skill.
- **Verified in the repository on 2026-11-29 and 2026-11-30:** the engine's registered commands
  (`engine/src/lib.rs` and the `"mail-…"` names in `engine/src`), among them that there is no reply
  set list; `mail-message-open`'s `html` and `hidden`, given only to a person at the terminal
  (`read.rs`, `person_at_terminal`), and its links (`target`, `targetHost`, `textHost`,
  `mismatched`); `message_item` and `mail-search`'s hits, which carry no account (`read.rs`);
  `mail-message-list`'s class lists, which span every mailbox outside junk and trash and ignore
  snoozes (`store/read.rs`, `class_list_sql`); `mail-status`'s mailboxes with their `role`
  (`commands.rs`); `mail-sender-screen`'s input and result (`screening.rs`); `mail-operation-undo`'s
  refusals (`operations.rs`); `is_approver` (`lib.rs`); the app's files (`app/loam-app.toml`,
  manifest version 2, five commands in `[[calls]]`; `src/reply.ts`, `src/elements.ts`,
  `src/native.ts`; `test/plugin.test.ts`, which checks `loam-plugin.toml` against
  `mount/loam-app.toml` and the app's manifest and does not read the README); `loam-plugin.toml`'s
  exposures; Loam's `flagsOf` (`kernel/src/apps/mounted.ts`: a command named in the entry takes its
  `expose` from that entry alone) and `previewInput` (`kernel/src/apps/mounted-release.ts`: a held
  input lacking any preview key reads no preview); `APP_CALLABLE_SHELL_COMMANDS_V3`
  (`kernel/src/types.ts`); `AppContextV1` and `ConfirmationsV1` (`sdk/src/index.ts`: a surface has
  no store; the app store is given only to a command handler, `kernel/src/types.ts`); the
  confirmation refusals and `CONFIRMATION_PENDING`'s `details.notification`
  (`kernel/src/settings/confirmation-parts.ts`); `[[calls]]` at most 64 commands
  (`schemas/app-manifest.v3.json`); the scenario runner's `error.details` and step references in
  expectations (`packages/testing/src/parsers/yaml.ts`, `runner/p14-scenario-runner.test.ts`).
- **Verified by F7i** on 2026-12-04: `mail-draft-show`'s result at the shell's ceiling, measured on
  the engine's own output and pinned by `engine/tests/f7i_draft_fits_the_shell.rs` (section 5.3).
- **Scenario files:** twelve, one per job, in [`scenarios/app/`](scenarios/app/), checked with AFD's
  parser, the dry-run validation and the coverage report (section 3.2). The three tagged `slice` run
  in `loam-plugins.yml` from F7a; each other runs from the pull request its tag names (3.2).

## Terms

Terms follow the plugin specification's and phase 5's.

| Term | Meaning |
| --- | --- |
| View | One of the app's screens, reached by a route of the app (`thread/12`) |
| Held command | One of the engine's commands released over MCP and held for every caller until a person approves it (plugin 5) |
| Gesture | A call the active app makes because the person pressed something; Loam shows a held call's confirmation in the slot at once (phase 5's 7.2) |
| Content frame | A frame Loam would give a native app to show untrusted HTML, with no script, no network and no navigation: the kit's `loam-content-frame` (section 11, N1) |

## 1. Decisions of this amendment

| | Decision | Why |
| --- | --- | --- |
| M41 | `mailapp` stays a native app with no commands of its own. Every view calls the engine through the app's `calls` grant | It answers 13's open choice between a native app and a view kind. A view app would run all of mail's views on the sandbox origin and still need a frame inside it for a message's HTML. The native slice (F6) already passes P5-A9 with Loam's slot confirmation for a gesture. With no commands, nothing the app reads reaches an agent through it |
| M42 | The app serves the jobs where the person reads, decides and sends. Composing text, proposing records, stories and a cohort's questions, and units stay with agents. Accounts, tokens, the policy and rebuilds stay at the terminal | Phase 5's 7.2 keeps credentials and the person's rules at the terminal; 13.2 keeps the composer's path and agents' proposals out of the app; 7.3 makes isolation depend on a fresh model context, which an app does not have |
| M43 | Every value from a part labelled `"trust": "content"` is shown as text, with control and reordering characters made visible. A message's HTML is shown only in a content frame (Q2), never put into the page | Plugin 13's rule; the engine's 12.1 |
| M44 | A change the person makes is sent as one call per account. A change or an undo that comes back `proposed` is offered for approval in place, through Loam's confirmation | M36 refuses a change across accounts from any caller but a person at the terminal; under Q4 (a) a person's own change through Loam over a limit is a proposal, and so is an undo over one (the engine's 9.4) |
| M45 | Updates come from two places: Loam's `events` grant for changes made through Loam, and a read of `mail-status` and `mail-story-changes` for what sync brought, when a view opens, when the window regains focus, and every 60 seconds while a view is visible | Phase 5's 9.2 describes both paths; the engine's sync runs outside Loam's journal, so it projects no event |
| M46 | The app holds view state only: its route, what is on screen and selected, a reply being typed before its first save, the operations of its last action for Undo, and one value kept across sessions, the stories' cursor. That value goes in a surface store when Loam gives one (N5); until then in the browser's `localStorage`, under one key named for the instance, as a per-viewer convenience whose every read and write is wrapped. Losing it resets "since you last looked" to now: the engine, given no cursor, returns no change and a cursor at the present | Plugin 13: "It holds no mail". `mail-story-changes` keeps no cursor for its caller (the engine's [8](engine.spec.md#8-stories)). A native surface has no Loam store: `AppContextV1` has none, and the app store is given only to a command handler, which M41 rules out |
| M47 | The app words each refusal itself, from its code and the engine's message, and never shows the engine's suggestion | F6's rule (`reply.ts`, `messageOf`): the engine writes its suggestions for an agent or its terminal |
| M48 | Section 5's grant replaces 13.2's. Every command in it has its own entry in `loam-plugin.toml` and in the README's hand entry, and each new engine command but `mail-message-render` (5.2) a `[[mount.tools]]` row in `mount/loam-app.toml` | Phase 5's 7.5 and plugin 12.3. `app/test/plugin.test.ts` holds `loam-plugin.toml` to `mount/loam-app.toml` and the app's manifest; A-T1 adds the README |
| M49 | Only the changes a job needs the copilot to make are exposed to it. The rest of the app's changes are named in the entry with `{ apps = true }` alone | Naming a change with `agent = true` newly gives it to the copilot (section 9, A11); the shipped entry hides every unnamed change from it |

## 2. What exists

**The app** (F6, merged as [#2430](https://github.com/lushly-dev/afd/pull/2430)): `app/loam-app.toml`
at manifest version 2 with the `calls` grant for `mail-thread-open`, `mail-draft-create`,
`mail-draft-update`, `mail-draft-show` and `mail-draft-send`; one element, `mail-reply`, at the route
`thread/<id>`; its logic in `src/reply.ts`, driven by tests with a scripted client
(`test/reply.test.ts`); `test/plugin.test.ts`, which packs `loam-plugin.toml` and checks it against
`mount/loam-app.toml` and the app's manifest; the "Mail app" job of `loam-plugins.yml`. P5-A9's fifth
test sends a reply from it against the real engine on the desktop.

**The engine** has every command this amendment's views call, with the exceptions section 10
specifies as new work: an account on each listed message (E6), a list of reply sets (E1), a send of
part of a reply set (E2, Q4), sender decisions in a batch released over MCP (E3, Q1), an approver's
dismissal of another caller's proposal (E4, Q3), the cleaned HTML for the app (E5, Q2), a way to
settle a send of unknown outcome (E7), and a change by ids scoped to one account (E8, 12, point 9). Three facts shape the views:

- **No HTML over the mount.** `mail-message-open` gives `html` and `hidden` only to a person at the
  terminal; any other caller asking for either gets `INVALID_INPUT`. The engine's 6.4 left "whether
  Loam's app gets the HTML" to step B5, which did not give it.
- **No inbox across accounts.** `mail-message-list { class: "known" }` lists known mail in every
  mailbox outside junk and trash and ignores snoozes, so it is not an inbox: archived and snoozed
  mail stays in it. The inbox is each account's mailbox of role `inbox` (`mail-status`), read with
  `mail-thread-list`, which leaves snoozed threads out.
- **One caller for everything Loam does** (plugin [8.3](plugin.spec.md#83-one-caller-for-everything-loam-does)).
  The app's calls reach the engine with Loam's approver token, which is an agent's for every call
  that is not held: the person's own changes count against the agent limits and share the five
  proposals and the day's trash with the copilot.

**Loam** gives the app, merged: `calls` grants to a mounted instance (phase 5's step 4) and to
native callees (step 10); the `events` grant and `event-list` with `mount-mutated`,
`confirmation-raised` and `confirmation-answered` for the instances the app's grant names (9.2);
`shell-open`, by which the copilot can open an app's route (9.3); the confirmation of a held call
in the slot for a gesture of the active app, with the instance held and the preview read again
before the call (7.2); and `confirmation-get` and `confirmation-withdraw`, which every app may call
(`APP_CALLABLE_SHELL_COMMANDS`). It does not give a native surface a store, a frame for untrusted
HTML or a way to save a file, and a preview's input cannot leave out a key the held call omits
(section 11). Its long-running command surface (L3) and its batch review component (L4) are open in
Loam's status; this amendment needs neither.

## 3. Jobs and scenarios

The jobs are the person's, from the proposal's [5](../../../../../docs/features/active/mail/mail.proposal.md#5-commands-draft)
and [4.6 to 4.8](../../../../../docs/features/active/mail/mail.proposal.md#46-working-without-a-model),
ranked by what they protect, then by how often the person does them. Each is one file in
[`scenarios/app/`](scenarios/app/), apart from the plugin's five so that each folder's coverage is
its own, tagged `mail-app` and `mail-engine`, and run like the plugin's five against
`loam-mail serve` on the `mail-f-base` seed (plugin 12.4) with an ordinary agent's token. Each calls
the commands its view calls, in its order. A file is also tagged with the pull request from which
it must pass: `slice`, F7a's first slice, for jobs 7, 10 and 12, which call only commands that
exist today; otherwise the app pull request that builds its view, which comes after the engine
pull request it needs (`f7c`, `f7e`, `f7g`, `f7i`, `f7k`, `f7m`). What a scenario cannot show is
named in the last column and at the top of each file, and tested in section 14.

| # | Job | When … I want … so that … | View | File | Not shown by a scenario |
| --- | --- | --- | --- | --- | --- |
| 1 | Approve or refuse what an agent proposed | When an agent has proposed a change too large to make alone, I want to see what it touches and approve or refuse it from Loam, so that nothing large happens to my mail without me and nothing waits for a terminal | V6 | [`decide-a-proposal`](scenarios/app/decide-a-proposal.scenario.yaml) (`f7e`) | The approval released by the person (A-T5, A-T7); dismissing another caller's proposal (Q3's E4), since every step runs as one caller |
| 2 | Send only what I saw | When I write a new message or a reply in the mail app and press Send, I want exactly that draft to go, to the people I saw marked as I saw them, so that a change made after I looked never goes out | V2, V8 | [`send-new-mail`](scenarios/app/send-new-mail.scenario.yaml) (`f7i`) | The send released by the person; the `new` mark in the view (A-T7) |
| 3 | Read a stranger's mail safely | When I open a message from someone I do not know, I want to read it without its markup running or loading anything, so that opening mail never acts for its sender | V2 | [`read-stranger-safely`](scenarios/app/read-stranger-safely.scenario.yaml) (`f7m`) | That content is rendered as text and HTML only in the content frame (A-T2, A-T12); an approver getting the HTML; the copilot never offered it (A-T13) |
| 4 | Change my mailbox and take it back | When I archive, label, mark or trash mail, one message or thousands, I want it done at once or offered for my approval, and a way to undo it, so that tidying is fast and never final | V1, V2, V7 | [`change-and-undo`](scenarios/app/change-and-undo.scenario.yaml) (`f7c`) | The approval of a change over a limit (A-T5); a choice split by account, since the seed has one (A-T4); an operation that outlasts a call, so its cancel and resume (A-T6) |
| 5 | Clear the screening queue | When mail from people I have never answered is waiting, I want to decide once per sender, so that their next mail goes where I said | V4, V6 | [`screen-senders`](scenarios/app/screen-senders.scenario.yaml) (`f7g`) | Written for Q1 (c); the decision released by the person and the batch's bound (A-T14) |
| 6 | Deal with a stream at once | When a list or a sender fills my mail with routine messages, I want to see them as one story, what changed since I last looked, and archive or unsubscribe from all of it, so that machine mail takes one decision, not hundreds | V5 | [`act-on-a-stream`](scenarios/app/act-on-a-stream.scenario.yaml) (`f7g`) | The cursor kept across sessions (A-T10) |
| 7 | Find a message | When I need a message I remember a word of, I want to search all my accounts, so that I find it without knowing where it is | V3 | [`find-a-message`](scenarios/app/find-a-message.scenario.yaml) (`slice`) | A search across two accounts, since the seed has one |
| 8 | Put a thread away until later | When a thread needs me next week, not now, I want it out of my lists until then or until someone writes in it, so that my inbox holds only what needs me today | V1, V2 | [`snooze-a-thread`](scenarios/app/snooze-a-thread.scenario.yaml) (`f7i`) | A snooze that succeeds, and the thread's return (3.2) |
| 9 | Answer many people at once | When many people ask me the same things, I want to answer each question once, see every reply the copilot wrote with what differs from my answer, fix any, and send them all with one approval, so that each person gets a right answer without me writing each | V9 | [`review-reply-set`](scenarios/app/review-reply-set.scenario.yaml) (`f7k`) | Composition, which is the copilot's (phase 5's `reply-set-fresh-context`); the send released by the person; a part past the 15 named replies Loam's confirmation shows, 16 being the first refused (A-T11) |
| 10 | Know what is running, waiting and uncertain | When I open Mail, I want to see what is still syncing or running, what waits for my approval and any send whose outcome is not known, and settle each, so that nothing that needs me is hidden or left hanging | V1, V6, V7 | [`what-needs-me`](scenarios/app/what-needs-me.scenario.yaml) (`slice`) | A send of unknown outcome and its settling (E7; A-T15); a change made through Loam waking the view (A-T9) |
| 11 | Remove what an agent put on a message | When an agent recorded something wrong about a message or proposed a story I do not want, I want to remove it, so that wrong claims do not shape what I see | V2, V5, V6 | [`remove-agent-claim`](scenarios/app/remove-agent-claim.scenario.yaml) (`f7e`) | Removing another agent's record, suggestion or story, so `FORBIDDEN` and Q3's E4 |
| 12 | No agent approves for me | When an agent or a message tries to approve, send or unsubscribe through the mail app, I want it refused, so that only my own answer in Loam releases what cannot be undone | all | [`no-agent-approves`](scenarios/app/no-agent-approves.scenario.yaml) (`slice`) | An agent answering the person's confirmation (P5-A9's tests 3 and 5); that no token reaches the app (A-T3) |

**Job 10's last step.** A send whose outcome is not known stays in `mail-status`'s `outbound` until
it is settled. The person checks the sent mailbox (V1) or asks the recipient, then settles it in
V1 with E7: "it went" closes it; "it did not go" returns the draft to `open` at a new revision, so
sending it again is a new confirmation.

### 3.1 What stays elsewhere, and why

| Job or command | Where | Why |
| --- | --- | --- |
| Composing a reply set's replies (`mail-replyset-next`, `mail-replyset-submit`) | The copilot, through Loam's unit composer | Phase 5's 7.3: a reply is isolated only when a fresh model context writes it; the app has no model, and 13.2 leaves the composer's path out of its grant |
| Proposing a cohort's questions, and creating a set with them (`mail-replyset-create`) | The copilot; the person answers the questions in the app | The proposal's 4.8, step 1, is a caller's proposal. The app may create a set from a story or chosen messages without questions (V9) |
| Proposing records and stories (`mail-record-propose`, `mail-story-propose`) | Agents | M28: an agent proposes, a person decides |
| Accounts, tokens, the policy, rebuilds (`mail-account-add`, `-remove`, `mail-token-*`, `mail-policy-set`, `mail-rebuild`) | The terminal; pairing in Loam's `host-setup` | Phase 5's 7.2 and plugin 5.1: credentials and the person's rules |
| Saying an address is the person's own (`mail-sender-screen` with `mine`), and deciding on an address no mail has come from | The terminal | E3's batch takes known senders and in, out or undecided only; `mail-sender-screen` stays a terminal command, unchanged |
| Opening a file of a message, or showing it inside Loam | The person's own programs, once they saved it | Loam has no frame that shows a file (section 11). The app lists each file by its name, labelled, its type and its size, from `mail-message-open`, and saves one with `mail-attachment-open` and Loam's `files.save` (N3) |
| Sending a file with a draft | The provider's own app | Designed, not built: [#6441](https://github.com/lushly-dev/afd/issues/6441) says where its bytes are kept, what the approval shows and how large it may be |
| Asking the copilot to do something with what is on screen | The copilot's panel | `copilot-message-send` is not callable by an app (`APP_CALLABLE_SHELL_COMMANDS_V3`); the copilot can open the app at a route with `shell-open` |
| Deciding on a sender | The terminal today; Loam under Q1 (b) or (c) | Phase 5's 7.2 left the person's decisions on senders out of its released list, and plugin Q3 (a) kept them at the terminal until after milestone A |

### 3.2 Checked, and what writing them changed

**Checked on 2026-11-30** on Node 26, after `pnpm install --frozen-lockfile` and
`pnpm -F "@lushly-dev/afd-cli..." build` (first on 2026-11-29; rerun after the reviews' fixes):

- `node packages/cli/dist/bin.js scenario validate endpoints/loam/plugins/mail/docs/scenarios/app`:
  "All 12 scenario(s) are valid!"
- `node scripts/check-doc-scenarios.mjs endpoints/loam/plugins/mail/docs/scenarios/app/*.yaml`:
  "12 scenario files validated (127 steps)".
- The dry-run validation (`validateScenario` with `checkFixtures: true`) and `scenarioCoverage`, run
  from `packages/testing` as `jobs-first.md` gives them, with `knownCommands` the 49
  commands of 5.1's grant (E1, E5 and E7 among them), E3's `mail-sender-screen-batch` and
  `mail-sender-screen-batch-show`, and Q1 (b)'s `mail-sender-accept` (52 in all), and `knownErrors` the
  41 codes those commands return by the engine's 12.3, the plugin's 16 and section 10 (the
  crate's `APPROVAL_REQUIRED`, `VALIDATION_ERROR`, `INVALID_INPUT` and `FORBIDDEN`, and the
  engine's codes but `TOKEN_NOT_FOUND`, `PASSAGE_NOT_FOUND`, `UNIT_NOT_OPEN` and
  `ONE_COMMAND_PER_CALL`, which only commands outside the grant return): no validation error;
  12 jobs, 127 steps; commands 48 of 52 tested; errors 22 of 41 tested;
  **not drafted: none**.

**Commands no job uses,** and why each stays:

- `mail-operation-resume` and `mail-operation-cancel`: they act on an operation that outlasts its
  call, and every change in the seed's 120 messages finishes inside its call. V7 offers both for the
  person's large changes; A-T6 drives them with a scripted client.
- `mail-outbound-settle` (E7): it settles a send of unknown outcome, which needs the scripted SMTP
  server to drop a connection after the hand-over, which the runner cannot ask for (A-T15).
- `mail-sender-accept`: Q1 (b)'s alternative, in the grant only if the owner chooses (b).
- `mail-attachment-open`, in the grant from 2026-12-28 ([#6082](https://github.com/lushly-dev/afd/issues/6082)): saving a file ends in the
  system's own dialog, which the scenario runner cannot answer, and the seed has no file. The app's
  tests and the desktop suite save one (A-T17).

**Codes no job shows,** and why:

- `STORE_IN_USE`, `STORE_NEWER`, `STORE_FAILED`, `INDEX_STALE`: states of the engine's store, not of
  a job; a healthy seed never shows them.
- `SIGN_IN_REQUIRED`, `PROVIDER_UNAVAILABLE`, `PROVIDER_REFUSED`, `PROVIDER_LIMIT`,
  `SEND_OUTCOME_UNKNOWN`: the provider failing or a connection dropping after a hand-over, which
  the scripted servers do on a test's order and the scenario runner cannot ask for (the engine's
  own tests).
- `NOT_HELD`, `PART_NOT_FOUND`, `REPLY_TOO_LARGE`, `PREVIEW_TOO_LARGE`: a message held as headers
  alone, or a target larger than a seed should hold (as the plugin's F-T6).
- `WORK_RUNNING`, `SCREENING_NOT_READY`: timing, while the server works or derives; not
  reproducible at a step.
- `PERSON_REQUIRED`, `RECIPIENT_NOT_ALLOWED`: the terminal's paths; over MCP an agent gets
  `APPROVAL_REQUIRED` first, and an approver may send to a `new` address (plugin Q2 (a)).
- `SELECTION_SPANS_ACCOUNTS`: the seed has one account (A-T4).
- `UNDO_NOT_POSSIBLE`: Gmail's, with the engine's step B6.

**What writing them changed** (2026-11-29):

- **`mail-attachment-open` left the grant:** no job used it, and with no file save and no frame
  the app had nothing to do with an attachment's bytes. It is back since Loam has a file save (N3).
- **`mail-thread-list { snoozed: true }` names its mailbox:** the engine's input requires
  `mailbox` (`read.rs`), so the snoozed list is per mailbox (route `mailbox/<id>/snoozed`).
- **E1, E3 and E5 gained their shapes and refusals** (section 10).
- **The seed:** F7a adds a record and a proposed story on Ada's and Bea's messages, proposed by the
  seed's agent token, for job 11, and dates the notifications after the INBOX, so their stream is
  the newest story, for job 6.
- **Jobs 3 and 12 have files:** the steps that can be written are; what they cannot show is at the
  top of each.
- **Job 1 shows the five proposals a caller may hold,** since V6's words for `POLICY_LIMIT`
  (section 8) depend on it; job 4 shows `ACCOUNT_NOT_FOUND`; job 9 shows a set created from the app
  without questions.

**What the scenarios cannot show,** beyond each row's last column:

- every step runs as one ordinary agent: an approver's evidence, the person's answer in Loam, and a
  second caller (`FORBIDDEN`, Q3's E4) are not shown;
- the clock cannot move and inputs are literals: `mail-thread-snooze` takes an absolute `until`
  within a year of the server's clock, so a successful snooze would need a date that goes stale,
  and job 8 shows only the refusals and ending a snooze. The app's test drives the snooze and its
  return with a scripted clock;
- rendering, Loam's confirmation and events are the app's and Loam's, not the engine's (A-T2,
  A-T7, A-T9, A-T12).

The TypeScript runner the files run under (`afd scenario run`) reads `error.details` and resolves
step references inside expectations, so the files assert that a held result carries no
`approvalToken` (job 12), that an undo names the operation it undoes and that a list holds the
proposal just made (jobs 1 and 4), and that a change acts on the selection just made (job 6). The
first draft said neither could be asserted, as phase 5's line 199 still does (section 12).

The files assert shapes read from the engine's code; F7a's first run against `loam-mail serve`
confirms them and fixes any file that does not pass.

**Run by F7a** on 2026-11-30 against `loam-mail serve` on the new `mail-f-base`, each file through
`scripts/run-scenarios.mjs`: the three `slice` files pass, and run in `loam-plugins.yml` as
`run-scenarios.mjs --tag slice docs/scenarios/app`, to which each later pull request adds its tag.
Of the rest, `act-on-a-stream` and `remove-agent-claim`, which rest on the seed's new record,
story and dates, pass, and so do `decide-a-proposal`, `send-new-mail` and `snooze-a-thread`; the
other four stop at the first step that calls what their engine pull request adds:
`change-and-undo` at E6's `account` on a hit, `read-stranger-safely` at E5's
`mail-message-render`, `review-reply-set` at E1's `mail-replyset-list`, and `screen-senders` at
E3's `mail-sender-screen-batch-show`. No file needed a change.

**Run by F7b** on 2026-11-30, the same way after E6: `change-and-undo` passes all fourteen steps
against the engine, its first now reading `account` on a hit. It keeps its `f7c` tag, since what
it stands for is the app's 4.1, which F7c builds. The other three still stop where F7a recorded,
and every file that passed then passes.

**Run by F7c** on 2026-11-30, the same way, with E8: `change-and-undo` names the hit's account on
its change by ids and gains a last step, an account that does not exist refused with
`ACCOUNT_NOT_FOUND`; its fifteen steps pass, and it runs in `loam-plugins.yml` with the `slice`
files (`--tag slice --tag f7c`).

**Run by F7e** on 2026-12-01, the same way: `decide-a-proposal` (16 steps) and
`remove-agent-claim` (13 steps) pass against `loam-mail test-world` on `mail-f-base`, and run in
`loam-plugins.yml` alongside `slice` and `f7c` (`--tag slice --tag f7c --tag f7e`).

**Added by F7g** on 2026-12-04: `act-on-a-stream` and `screen-senders`, tagged `f7g`, join the others
in `loam-plugins.yml` (`--tag f7g`). F7g did not run them again locally: it was built on Windows,
where `loam-mail test-world` is refused. F7a's run above passed `act-on-a-stream` and stopped
`screen-senders` at E3, which F7f has since built; this pull request adds both to CI.

**Added by F7i** on 2026-12-04: `send-new-mail` and `snooze-a-thread`, tagged `f7i`, join the others
in `loam-plugins.yml` (`--tag f7i`), unchanged. Like F7g, F7i was built on Windows and did not run
them again locally; F7a's run above passed both, and nothing either calls has changed since.

**Added by F7k** on 2026-12-05: `review-reply-set`, tagged `f7k`, joins the others in
`loam-plugins.yml` (`--tag f7k`), unchanged. F7j built the E1 and E2 it stopped at; F7k was built on
Windows, where `loam-mail test-world` is refused, so CI is its first run.

### 3.3 Reviewed and walked

Two independent readers, Gemini 4 Neon (`high`) and Claude Opus 5.5 (`high`), each given the
amendment and the twelve files without the writer's conclusions, reviewed them on 2026-11-30, both
"revise", and each walked all twelve jobs from the person's side, as `jobs-first.md`'s "Walking the
paths" describes.

- **Neon's walk** (in its reply, which the saved findings file does not keep) found five breaks
  in a path: job 6's cursor had no store to live in; jobs 4, 7 and 8 met an inbox that kept archived and snoozed mail, and items with no account to group a
  choice by; job 9's whole-set send would stop confirming once `replies` joined the preview's
  input; jobs 5 and 1 met E3 rewriting a terminal command and no way to accept a suggestion where
  it is shown; and job 3 assumed link text the engine does not give and an E5 with no size rule.
  Jobs 2, 10 and 12 walked cleanly on its reading, job 7's search and opening did, and job 11 did
  within Q3's scope apart from the proposed story it never dismissed.
- **Opus's walk** (in its reply too) found job 4 stuck on Undo and Resume (a stopped operation or a waiting undo
  answered `INVALID_INPUT`, which section 8 called a defect), job 6's cursor, job 8's inbox, job
  9's E2, job 10 ending at detection with no way to settle an unknown send, job 11 never removing a
  story, and job 12 not asserting that no token reaches an agent.

**What changed:** V1 is each account's inbox, merged (M44, section 4); E6 gives each listed message
its account; V7 chooses Undo, Resume or Cancel from `mail-operation-show` and the proposals list, an
undo has its own row in section 8, and a proposed undo follows 4.1; the stories' cursor lives in
`localStorage` until N5 (M46); E2's part send is its own apps-only pair of commands, so no preview's input changes (F7j); E3 is a new
command, and V6 gains Q1's accept path; section 6 names the link fields, and E5 is whole within
`MOST_BUDGET` with a fallback to text; E7 settles an unknown send; the seed gains a proposed story,
which job 11 dismisses; job 12 asserts `details.approvalToken` absent on each held step.

A focused re-check of the revision on 2026-11-30 approved it, with seven improvements, all applied:
a local change's `store-write` effect (5.2); a waiting undo read from the proposals list (V7,
section 8); the two new copilot exposures and the shared suggestion room (A7, A11); an unknown
unsubscribe settled by E7; the stories' cursor resetting to now and a `reset` reread (M46, V5,
section 7, A-T10); `CONFIRMATION_PENDING` in the shell (5.3, section 8); and job 6's header.

The reviews' other findings were of single sections and are fixed in place: the `store` claim in section 2,
link fields (section 6), `mail-policy-show`'s view, `mount/loam-app.toml` (5.2, M48, A-T1), E5's
budget, the `shell-open` input, the recipient count (5.3), N1's open choices, `CONFIRMATION_PENDING`'s
details, the copilot's newly exposed changes (section 9, A11), the missing error rows (section 8),
`MOUNT_UNREACHABLE` on a send, the runner's capabilities (3.2), E1's field names and E1 and E2's
refusals, and job 11's step that described the screening queue as suggestions. The status file's
own rules for F7's lines were met (its Verified and Sessions entries).

## 4. Views

Each view is a route of `mailapp`, kept by `context.navigate` as F6 keeps `thread/<id>`, so a reload
reopens it, and the copilot can open it with
`shell-open { target: { kind: 'app', instance: 'mailapp', route, scope } }` (phase 5's 9.3). The
views use kit elements (`context.kit.define`, as `native.ts` does) and nothing of their own design is
specified here.

| View | Route | Serves jobs | Reads | Changes |
| --- | --- | --- | --- | --- |
| V1 Home and lists | `inbox`, `mailbox/<id>`, `mailbox/<id>/snoozed` | 4, 8, 10 | `mail-status` (accounts and their mailboxes with each `role`, names labelled; sync state; the screening queue; proposals waiting; operations running and stopped; sends of unknown outcome); `mail-account-list`; `mail-policy-show` (what an agent, Loam included, may change alone, beside the proposals waiting); **the inbox**: `mail-thread-list { mailbox }` on each account's mailbox of role `inbox`, merged newest first by `lastDate`, each account's list read a page at a time by its own cursor; `mail-thread-list { mailbox }` for one mailbox; `mail-thread-list { mailbox, snoozed: true }` | `mail-sync` ("Check now"); `mail-outbound-settle` (E7) for a send of unknown outcome; the changes of 4.1 |
| V2 Thread | `thread/<id>` | 2, 3, 4, 8, 11 | `mail-thread-open` (messages oldest first, each with its evidence, class and, from E6, account); `mail-message-open` (a window of the visible text, its links and files as labelled content, and where the next window starts); `mail-message-render` (E5, Q2 (b)), the cleaned HTML for the content frame; `mail-record-list { thread }`, shown beside each message with its proposer; `mail-unsubscribe-show { message }` for a message with list headers; `mail-draft-show` | F6's reply (`mail-draft-create`, `-update`, `-send`); `mail-thread-snooze`; `mail-unsubscribe`; `mail-record-withdraw`; the changes of 4.1 |
| V3 Search | `search` | 7 | `mail-search`, best matches first, by cursor up to the first 1 000, each hit with its account from E6 | The changes of 4.1, on the messages chosen |
| V4 Screening | `screening` | 5 | `mail-sender-list { waiting: true }`; `mail-message-list { class: "unknown" }`; `mail-sender-show` (the decision, counts by class, open suggestions); `mail-status`'s `blockedLately`, so a wrong block is seen | Under Q1 (c): `mail-sender-screen-batch-show`, then `mail-sender-screen-batch` (held; E3). Under (b): `mail-sender-suggest`, then `mail-sender-accept` (held). Under (a): `mail-sender-suggest`, then the person decides at the terminal. `mail-sender-dismiss` of Loam's own suggestion in each |
| V5 Stories | `stories`, `story/<id>` | 6, 11 | `mail-story-list`; `mail-story-open` (kinds, exceptions, members by cursor; a proposed story's proposer and each member's passage); `mail-story-changes { cursor }`, from the cursor M46 keeps; on `reset: true` (a rebuild, or a cursor of another store) it reads `mail-story-list` again and follows on from `nextCursor` | `mail-selection-create { story, account }` and a change of 4.1 on it, one per account; `mail-unsubscribe-show` and `mail-unsubscribe` on a member; `mail-story-dismiss` of a proposed story (Q3) |
| V6 Waiting for you | `waiting` | 1, 5, 10, 11 | `mail-operation-list { proposed: true }`; `mail-operation-show { operation }`, the preview: command, proposer, the query labelled as content, counts by account, mailbox and class, and the line for mail from known senders; `mail-sender-list { suggested: true }` with `mail-sender-show` of each suggestion; proposed stories from `mail-story-list` | `mail-operation-approve { operation, digest }` (held); `mail-operation-dismiss` (Q3); for a suggestion, Q1's accept path: `mail-sender-screen-batch` with the suggested decision (Q1 (c)) or `mail-sender-accept` (Q1 (b)), each held, and `mail-sender-dismiss` (Q3); `mail-story-dismiss` (Q3) |
| V7 Operations | `operation/<id>` | 4, 10 | `mail-operation-list`; `mail-operation-show` (`state`, `undoOf`, `undoneBy`, the proposal, counts, a page of items); `mail-operation-list { proposed: true }`, whose items' `undoOf` names an operation with an undo waiting, since `undoneBy` counts only an undo that has started | One action, chosen from those two reads: **Resume** (`mail-operation-resume`) when `state` is `stopped`; **Undo** (`mail-operation-undo`) when it is `done`, `undoneBy` is null and no proposed undo names it; nothing when an undo of it waits (V6); **Cancel** (`mail-operation-cancel`) while `running`; **Approve** (`mail-operation-approve`, held) while it is a proposal, approval in place as 4.1 gives it, for any proposal V7 shows: Loam's confirmation in the slot still releases it, and V6 (F7e) is where proposals are listed and dismissed |
| V8 Drafts | `drafts`, `draft/<id>` | 2 | `mail-draft-list` (open drafts, and discarded ones with when each goes); `mail-draft-show` | `mail-draft-create` (a new message: the account is asked for when there is more than one, and `answers` is absent), `-update`, `-discard`, `-restore`, `-send` (held) |
| V9 Reply sets | `replysets`, `replyset/<id>` | 9 | `mail-replyset-list` (E1); `mail-replyset-show` (questions and answers, every reply with `differs`, its author and its inputs); `mail-replyset-part-preview { replyset, revision, replies }`, what Send will confirm, read before Send so that a refusal is shown before the person presses it | `mail-replyset-create` from a story (`story`) or chosen messages (`messages`), without questions; `mail-replyset-update` (answers, the shared text, an edited reply); `mail-replyset-part-send` (held), always with the replies to send now (E2, Q4) |

### 4.1 Changes from a list, a thread or a story

- **Ids or a selection.** The person's choice of up to 200 messages of one account is sent as
  `messages`. A thread chosen in a list is its messages, read with `mail-thread-open`. A larger
  choice, or "all of these", is a selection made from the view's own query (`mail-selection-create`
  with `account`, and the mailbox, class, sender, story or search text the view shows), whose
  `count` is shown and sent as `expectedCount` (the engine's [9.1](engine.spec.md#91-selections)).
  A list leaves out the threads a snooze holds, so its selection does too: the inbox's and a
  mailbox's "all of these" name `snoozed: false` (E9), and a mailbox's snoozed threads offer no
  "all of these". A search shows snoozed mail, and its selection keeps it. A thread is read to the
  end, as the reply reads it (20 pages of 200), and a longer one is said to be cut.
- **One call per account** (M44). The inbox and search span accounts; the app groups the choice by
  each item's account (E6 for messages; the mailbox's account for a thread) and calls once for
  each. It never sends a change whose items span accounts, so `SELECTION_SPANS_ACCOUNTS` reaching
  the person is a defect (A-T4). A change by ids names that `account` (E8), so it acts on that
  account's copies alone: a message two accounts show is changed where the person saw it, and a
  thread's message another account holds is left out (12, point 9). More than 200 ids of one
  account are sent 200 at a time, each call within the account. In V2 each message is changed in
  the account E6 names for it, which the view says.
- **Within the limits** each call runs inside the call, or as the server's work when larger, and its
  result names the operation. The app keeps the ids of every operation the last action made; Undo
  undoes each (`mail-operation-undo`), and V7 shows each one's progress. An id whose undo failed in
  a way that offers Retry is kept for the next Undo (#5723), and so is one refused with
  `POLICY_LIMIT`, because too many changes already wait for approval (#5914).
- **Over a limit** a result is the operation in `proposed`, and so is an undo over a limit. The view
  says so in the engine's terms ("waiting for your approval"), reads `mail-operation-show` for its
  preview and digest, and offers Approve, which calls `mail-operation-approve`. The person then
  confirms in the slot. The summary names Loam's token as the proposer, since every caller through
  Loam is one agent (plugin 8.3). A guarded account (M36, limits of 0) makes every change the person
  makes there a proposal.
- **`mail-label`** offers the mailboxes `mail-status` lists for the same account; the engine
  refuses a move into the sent mailbox. The app offers Move only for a choice within one account,
  and leaves the sent mailbox out.

## 5. The grant

### 5.1 `[[calls]]`

It replaces 13.2's (M48). Commands marked new are section 10's; each joins the grant in the pull
request that builds it. Fifty-one names, within the manifest's 64.

```toml
[[grants]]
name = "calls"
reason = "Reads, changes and sends your mail through your mail engine."

[[grants]]
name = "events"
reason = "Refreshes what it shows when your mail is changed through Loam."

[[calls]]
app = "mail"
commands = [
  # reading
  "mail-status", "mail-account-list", "mail-message-list", "mail-thread-list", "mail-thread-open",
  "mail-message-open", "mail-attachment-open",  # the second from #6082, for Loam's file save (N3)
  "mail-search", "mail-sender-list", "mail-sender-show",
  "mail-story-list", "mail-story-open", "mail-story-changes", "mail-policy-show",
  "mail-operation-list", "mail-operation-show", "mail-record-list", "mail-draft-list",
  "mail-draft-show", "mail-unsubscribe-show", "mail-replyset-show", "mail-replyset-preview",
  "mail-replyset-list",    # new (section 10, E1)
  "mail-replyset-part-preview",  # new (section 10, E2), apps alone (5.2)
  "mail-message-render",   # new (section 10, E5; Q2)
  # syncing and changing the mailbox, under the policy
  "mail-sync", "mail-selection-create", "mail-archive", "mail-label", "mail-mark", "mail-trash",
  "mail-operation-undo", "mail-operation-resume", "mail-operation-cancel", "mail-operation-dismiss",
  "mail-thread-snooze",
  "mail-outbound-settle",  # new (section 10, E7)
  # what agents proposed
  "mail-sender-suggest", "mail-sender-dismiss", "mail-record-withdraw", "mail-story-dismiss",
  # writing
  "mail-draft-create", "mail-draft-update", "mail-draft-discard", "mail-draft-restore",
  "mail-draft-file-add", "mail-draft-file-remove",
  "mail-replyset-create", "mail-replyset-update",
  # held for a person (section 5.3)
  "mail-draft-send", "mail-replyset-part-send", "mail-unsubscribe", "mail-operation-approve",
]
# Under Q1 (c), also "mail-sender-screen-batch" and "mail-sender-screen-batch-show" (E3).
# Under Q1 (b), also "mail-sender-accept".
```

**Not in it:** `mail-replyset-next` and `mail-replyset-submit` (the composer's), `mail-record-propose`
and `mail-story-propose` (agents'), `mail-sender-screen` (the terminal's), and every command the engine does not list over MCP. There is
no `store` grant: a native surface cannot reach Loam's app store (M46, N5). The app's manifest
version stays 2: `calls` and `events` are grants it already serves, and the app declares no command
that would need version 3's `expose.apps`.

### 5.2 The instance entry

Each command of 5.1 gets a table in `loam-plugin.toml` (`[engine.mount.commands."<name>"]`) and in
the README's hand entry (plugin 12.3); each new engine command also gets a `[[mount.tools]]` row in
`mount/loam-app.toml` with its `effects` (`inspect` for a read, `external` for a change at the
provider or outbound, `store-write` for a local change, as the manifest's 17 local tools have it), which `plugin.test.ts` requires of every entry.
**A named command takes its exposure from its own table alone** (`flagsOf` in
`kernel/src/apps/mounted.ts`), so naming a read for the app without `agent = true` would hide it
from the copilot, and naming a change with it gives the copilot that change (M49, A11). Hence:

| Commands | `expose` | Why |
| --- | --- | --- |
| The reads, but `mail-message-render` and `mail-replyset-part-preview` | `{ agent = true, palette = true, apps = true }` | The copilot reads them today through the instance's exposure; naming them must not take that away |
| `mail-outbound-settle` | `{ agent = false, apps = true }` | Only the person settles an unknown send. The mount lists this tool, so trust requires an explicit denial for agents (D251) |
| `mail-message-render` | `{ apps = true }` alone | The copilot never gets a message's HTML (A9). `mail-message-render` has no `[[mount.tools]]` row, and its entry gives its `effects`: a tool the package does not list stays closed to agents in a trusted app (Loam's D251), and under an entry that does not name it |
| `mail-draft-file-add`, `mail-draft-file-remove` | `{ agent = false, apps = true }` | V2 and V8 use a native file input. Only the app changes the files of an ordinary draft. Reply sets take none |
| `mail-draft-create`, `mail-draft-update` | `{ agent = true, palette = true, apps = true }`, as now | Phase 5's jobs: the copilot drafts a reply (P5-A9) |
| `mail-replyset-create` | `{ agent = true, palette = true, apps = true }` | The copilot proposes a cohort's questions with the set (3.1). A new copilot exposure: today's entry does not name it, so the copilot does not have it; plugin 12.3 planned it (A11) |
| `mail-sender-suggest` | `{ agent = true, palette = true, apps = true }` | Agents suggest; the person decides (M28). A new copilot exposure, as `mail-replyset-create` is (A7, A11) |
| Every other change: `mail-sync`, `mail-selection-create`, `mail-archive`, `mail-label`, `mail-mark`, `mail-trash`, `mail-operation-undo`, `-resume`, `-cancel`, `-dismiss`, `mail-thread-snooze`, `mail-sender-dismiss`, `mail-record-withdraw`, `mail-story-dismiss`, `mail-draft-discard`, `mail-draft-restore`, `mail-replyset-update` | `{ apps = true }` alone | No job needs the copilot to make them. The deployer may name any with `agent = true` later, which section 9's A11 weighs |
| The four held commands | `{ agent = true, apps = true }` with their `preview`, unchanged | Phase 5's 7.2: the copilot may ask, the person confirms |
| `mail-sender-screen-batch` (Q1 (c)) | `{ apps = true }` with its `preview` | A screening decision is the person's; an agent suggests |
| `mail-replyset-part-send` with its preview `mail-replyset-part-preview` (E2) | `{ apps = true }` alone, the send with its `preview` | Which replies of a set go now is the person's choice; the copilot sends a set whole with `mail-replyset-send`, as before. The engine cannot tell the app's call from the copilot's, so the choice rests on the command's name (F7j) |

### 5.3 Held commands and their confirmations

| Command | From | Preview Loam shows (`preview.input`) | Fits Loam's confirmation |
| --- | --- | --- | --- |
| `mail-draft-send` | V2, V8 | `mail-draft-show` (`draft`, `revision`) | Ordinary drafts. The shell shows at most 200 JSON values and 64 KiB (plugin 6, D175). **Pinned by F7i** against the engine's output (`engine/tests/f7i_draft_fits_the_shell.rs`, counting as the kernel's `valuesIn` does, containers included, and its bytes as canonical JSON): `mail-draft-show`'s result is 42 values and 2 per recipient. Files add one list and 6 values each, at most ten files. With no files 79 recipients fit (200 values) and 80 do not (202), though the engine allows 100 (242). The worst the engine can give at 79 recipients, with an empty subject and body, is 23,547 bytes: each recipient the longest address (254 characters) with the longest basis (`written-to`), sent from an account whose 254-byte address (252 `"` and `@.`) JSON writes as 506, created by a token named with 64 four-byte characters, and every id and time at 2^53 - 1, the most canonical JSON writes. That leaves 41,989 bytes for the subject and body: a body of 41,989 letters fits beside those 79 recipients and one more letter does not. With one recipient, a body of 48 KiB of letters (the most the engine takes) fits, and one whose characters JSON doubles does not. The view measures each preview it reads the same way and refuses Send in words before any call for one past either ceiling, naming how many recipients to remove or that the text is too long, with the terminal as the other way (`app/src/ceiling.ts`) |
| `mail-operation-approve` | V6; 4.1 for a change or an undo over a limit | `mail-operation-show` (`operation`, `digest`) | Always: counts and names |
| `mail-unsubscribe` | V2, V5 | `mail-unsubscribe-show` (`message`, `digest`, optional `account`; N6, #4107) | Always: a target is at most 2 048 characters |
| `mail-replyset-send` | The copilot and the terminal; not the app | `mail-replyset-preview` (`replyset`, `revision`) | Up to 17 replies to send with none sent; fewer as more are sent (plugin 6) |
| `mail-replyset-part-send` (E2, new; the app's alone) | V9 | `mail-replyset-part-preview` (`replyset`, `revision`, `replies`, new) | Up to 15 named replies with none sent, whose rows carry their ids; fewer as more are sent (plugin 6). Q4 (b): a larger set goes in several confirmations |
| `mail-sender-screen-batch` (Q1 (c), new) | V4, V6 | `mail-sender-screen-batch-show` (`decisions`, `digest`, new) | Bounded by the engine so that it fits (E3) |
| `mail-sender-accept` (Q1 (b)) | V4, V6 | `mail-sender-show` (`suggestion`, and a digest the engine would add) | Always: one sender |

**The path is F6's for each.** The view reads the preview itself, shows it, and calls the held
command with the revision or digest it read. As the active app's gesture, the kernel shows the
confirmation in the slot with the preview's result, holds the instance (every other call to it
waits, the app's own reads included, until the outcome is stored), reads the preview again and
shows "Changed since you looked" if its digest moved, sends the call, and retries once with the
engine's token (phase 5's [7.2](../../../docs/phases/5-copilot/spec.md#72-a-mounted-command-only-a-person-may-run-l7-a1-d146)).
The app's call settles with the outcome:

- success: the view shows what was done ("Sent", "Unsubscribed", "Approved: running");
- `CONFIRMATION_DECLINED`: nothing was done, and the view says so;
- `CONFIRMATION_PENDING` in these forms. With `details.notification`, when the app was not active,
  the confirmation waits in the inbox, and the view reads its outcome with `confirmation-get` when
  its `confirmation-answered` event arrives (M45), and on reopening. With `details.overlay`, the
  same call is already being asked in the shell: the earlier call settles with the outcome, so the
  view says "Answer it in Loam", keeps the earlier call's result when it holds that call, and waits
  for no confirmation event (none is sent for a question in the shell). A view that holds no
  earlier call, such as one reopened while the question is still open, reads again the target its
  preview reads (`mail-draft-show`, `mail-operation-show`, `mail-replyset-preview` and the rest of
  this section's table, or `mail-status`'s `outbound` for a send or an unsubscribe) when a
  `mount-mutated` event for the instance arrives, which a held call that ran and succeeded raises; a
  failed or declined one is caught by M45's reads: on reopening, on focus and on its 60-second
  tick. The app sees no moment when the shell's question closes. A `CONFIRMATION_PENDING` with
  neither detail is read the same way;
- a changed target (`PREVIEW_CHANGED`, `MOUNT_PREVIEW_CHANGED`, or `MOUNT_APPROVAL_UNAVAILABLE`
  for a preview that failed): the view reads the target again and shows it, as F6 does;
- `MOUNT_UNREACHABLE`: on a send or an unsubscribe the outcome is not known (section 8).

Confirmation groups (phase 5's 9.5) do not apply: an approval-held call stays individual.

**V9's part sends are fenced by revision** (step F7k). The engine sends a part only at the revision
its preview read, and every save, and every send that delivers anything, raises it (plugin 7), even a
save of the shared text unchanged, so a question Loam still asks, in the shell or the inbox, can send
nothing once the set has moved. V9 therefore holds nothing while a question waits, and says how a send
went by dated reads, the contract at the top of `replyset-sending.ts` (the owner's decision, re-check
40). A claim is wrong only if it is false at the time it states.

1. **Every delivery fact is dated by its read.** A reply's state, the set's state words, its sent and
   total counts, the outcome line and the list's rows are each said from one accepted read of the set
   or the list, with when that read began: "Not sent · read started at 10:42", "1 of 3 sent · read
   started at 10:42" (not "as of", since a count can include a delivery made while the read ran,
   [#4451](https://github.com/lushly-dev/afd/issues/4451)), in local time, with the date when the read is not from today, judged as it is shown, so the 60-second
   tick says the date once midnight passes without reading Mail. The start is the safe time, since
   delivery only grows. A reply's "Sent" needs no date: Mail never moves a reply out of `sent` (its
   settlement changes only a reply `unknown`, `engine/src/store/settle.rs`). Nothing else of delivery
   is said undated.
2. **The newest accepted read wins**, by revision, then by when it began, the set's own read and the
   list's alike. A read of a set made anew under the same id (another `createdAt`, as after a restore
   of Mail's database) replaces what was kept of the old one. Revisions are compared only within one
   copy: across copies, the read begun later wins, by the latest start of any read of each copy, so a
   higher revision of a copy begun earlier does not hand an older copy's read the win. A read that
   loses is never shown, even with no read of the set kept. A list row takes its account, story and
   date from the same read as its counts (#4453). A refusal naming another copy (`details.createdAt`)
   counts as a read of that copy begun when its command began.
3. **Refreshing is best effort.** V9 reads what is on screen, the set or the list, again on each of its
   own commands, Mail's send events, Loam's answer events, a gap in the events' stream, focus and a
   change in Mail's status, and, after its own Send or Cancel, again at about 2, 10 and 30 seconds.
   Nothing else polls and no read has a budget. Check again is always offered, on the set and on the
   list. A failed read leaves the dated facts as they were, with "Couldn't refresh at 10:43" beside
   them, true whether Mail refused, Loam refused or no usable answer came back; Retry keeps the list's rows, and the list says it is empty only while its latest read
   succeeded and found none. One catch-up of the events per wake reads at most 20 pages, and stops on a cursor that does
   not move or was visited, or a page with more to read that is not full; a gap or a failure reads the
   view again and leaves the events to the next tick or wake, never at once.
4. **A command's own result** is a dated notice, never a reply's state or a count. Every refusal V9
   shows, on the list, a set's read, create, Save, Cancel, the preview and Send, whoever gave its code,
   is said as what was said when its answer arrived, never by the read after it: "Mail said at 10:42:
   This is still running (WORK_RUNNING)", and for a send "Mail reported at 10:42: …" or "Mail refused
   at 10:42: … (code)". The time is kept as a number and said against the time the notice is shown,
   again on the status tick, so one from before midnight shown after it has its date. Each names who
   gave its code (`replyset-codes.ts`, matched exactly and checked equal to the sources' codes): Mail
   only for a code Mail's engine gives and Loam does not, Loam only for one its kernel, mount or hosted
   relay gives and Mail does not (`PROJECT_ARCHIVED`, `WORKSPACE_NOT_MEMBER` and the rest), and neither
   for any other: one both give (`UNAUTHORIZED`, `OUTPUT_BUDGET_EXCEEDED`, the AFD runtime's) or one
   neither is known to give, "The answer at 10:42 was CODE: …", or for a send "The send returned CODE
   at 10:42: …". A Save's conflict is "Mail said at 10:42 that the set was changed elsewhere", and a
   preview Loam got no usable answer to "Loam didn't get a usable answer from Mail at 10:42. Try
   checking again". A refusal given only before anything is handed over (`ZERO_DELIVERY` in
   `replyset-outcome.ts`) may say the send did not run. A decline is dated by Loam's report, since
   within its decline window Loam answers a send again with the earlier decline, asking nothing: "Loam
   reported at 10:43 that this send was declined. Nothing was sent", or worded from Loam's reason; the
   person's own time is said only when Loam gives it. An expiry is "Loam reported at 10:42 that its
   question expired before you answered it". A transport failure or timeout after the call was sent is
   said as a lost answer, as in 6.

   A create, Save or Cancel is said "Not done" only when its refusal proves nothing was written:
   Mail's engine refused before its store committed, or Loam refused before the call reached Mail
   (`NOT_WRITTEN` in `replyset-outcome.ts`). Any other answer has an unknown outcome and is said in the
   info tone, never "Not done". One group of failures means no usable answer reached V9
   (`MOUNT_UNREACHABLE`, `MOUNT_TIMEOUT`, `CALL_ABORTED`, `MOUNT_RESULT_INVALID`, `MOUNT_NOT_AFD`, or a
   success without the set). Either no answer came back, or one came back that Loam could not take:
   `MOUNT_UNREACHABLE` includes Mail's 413 for a body over its 1 MiB, and `MOUNT_RESULT_INVALID` an
   answer over the relay's size limit. `MOUNT_NOT_AFD` is a mount-discovery failure before dispatch,
   so the call never reached Mail's command. A code does not always tell which happened, so V9 says
   them all alike, "Loam didn't get a usable answer from Mail at 10:42", never "Mail didn't answer" or
   "could not be read". The same wording is used for a send, the preview and a read of the set or the
   list. A read's ends "Try again" and the preview's "Try checking again", a success V9 cannot use
   included. With any
   other code it says what was said ("Mail said at 10:42: … (STORE_FAILED)"). Each is followed by what to do before trying again. For a
   create, which could otherwise make a second set, that is "The reply set may have been made. Check
   Reply sets before trying again", with Open Reply sets beside it. For a Save it is "Whether this was
   saved is not known. Saving again reports a conflict if it was", and for a Cancel "Check again to
   see the set". The page says whatever dated notice it shows again on each status tick, the story
   view's create notice included.
5. **A waiting question** is said only as "A send is waiting for your answer in Loam. It goes only if
   this set hasn't changed". V9 does not look it up: it keeps each question it raised until Loam's
   answer event names it, the events' head among them, a read shows its set past the revision it was
   asked at or another copy of it (another `createdAt`), or Mail refuses a Save, Cancel, preview or
   send as made on another copy than the one asked on, since the held send names the `createdAt` it previewed and
   Mail refuses it on any other (#4453), or the `expiresAt` Loam gave with it passes, seen on the
   status tick or Check again.
6. **Cancel this send** (`mail-replyset-update` with the shared text as saved, which raises the
   revision with no edit) is offered while V9 holds such a question, the newest read shows the set at
   its revision, and no reply in that read is `sending` or `unknown`. The engine stays the guard. A lost
   Cancel answer is said in the info tone: "Loam didn't get a usable answer from Mail at 10:42. Check
   again to see the set", and a Cancel that met a change and could not read the set says so, each
   only while the set it was asked on is shown at that copy and revision:
   it goes as soon as any accepted read shows another revision or copy, a refresh begun earlier
   included.
7. **Locks come from the newest read**: a reply it shows `sending` or `unknown` can be neither chosen,
   edited nor saved, its row saying so with the read's date and showing Mail's body, a draft kept on it
   apart with its own Discard.
8. **Every answer V9 takes passes its kind's one check**, against the request it answers
   (`replyset-checks.ts`), whose Mail-compatible whitespace rule also decides whether a reply is
   written, may be chosen (its checkbox, Choose next, and a choice let go once a read shows its text
   gone) and may be saved: a set's read, a list's row, a Save's or Cancel's success (the set asked for
   at exactly the next revision, holding exactly what it submitted), and a preview. One that fails is a
   failed read or a lost answer, never thrown; it clears or rebases no draft. A preview is shown and
   Send offered only while the newest read of the set, at the preview's revision, agrees with it
   (recipient, subject, body, sender, recipients already sent to), and it is checked again against
   each read; one it disagrees with is let go with Send off. The preview-size ceiling and part-send
   confirmation are unchanged.

A Save with an edit to submit says beside it that it cancels a waiting send, naming its replies; one
with nothing to submit is not offered. A send refused for an earlier attempt of unknown outcome names
that attempt and the reply to settle, as Mail's read shows it. Whether a delivered reply has a copy in
Sent is said in Sent and on the Inbox page, not in V9. Each draft, the shared text and answers together
and each reply apart, keeps the revision it was typed on, across a visit to the Inbox page and through
a reply's lock, so a Save after the set moved is told of the conflict, and a conflict moves only the
draft whose Save met it. Refresh and Retry read the set whatever is typed, a read never replacing a
draft and a keystroke never dropping a read in flight. Every field not typed in shows Mail's newest
accepted read; none is shown below the revision a save committed. Successful reads are ordered by
revision, then by the order they began; a failed read is ordered apart and says nothing once a read
begun later was accepted.

**The draft rule** (re-check 15): a draft goes only by a successful Save answer for its fields or the
person's discard. No read, no text match and no reopening of the same set lets one go, and only another
set's opening forgets them. A reply Mail shows sent is shown as Mail's newest read has it, and a draft
on it moves apart, labelled "Your text for reply N (Mail sent its saved version; compare in Sent)", to
copy or discard; once Mail shows the whole set sent, its shared text and answers take no typing, and
what was typed in them is kept apart the same way ("as typed here"). A Save whose answer was lost
leaves its draft as typed, with its revision: never saved, never in no reply. Its outcome belongs to
each field it submitted (the shared text, a question's answer, a reply's text), not to the Save or
the editor (`replyset-unknown.ts`). It is kept per set and field with the set's id and the value, base
revision and copy of the set that field was submitted with, whatever set is open when the answer
comes, and said only while that set's draft of the field still equals them all, the text kept apart
for a sent reply included: never on another set at the same revision and copy. A field whose draft changes or goes is no longer said, so
a late answer for a draft that went, or was replaced by a new edit, says nothing; typed back to what
was submitted on that base, it is said again, which is true. A later Save of the field with an
outcome of its own (saved, or a conflict) lets its outcome go; a Save refused before it ran leaves it.
The editor's notice is worked out from these outcomes each time it is shown, in the info tone, newest
first, each after the fields it speaks for: "Reply 2: Loam didn't get a usable answer from Mail at
10:42. Whether this was saved is not known. Saving again reports a conflict if it was", or "Shared
text and answer to question 9: …". One derivation, run after typing, a Save's outcome and a read,
puts it in the editor's notice whenever that is empty or holds a notice older than its newest outcome,
and lets it go once no field is still as submitted; a failed read does not replace it. "Saved"
comes only from a Save's own successful answer, and goes once that field changes again. A conflict a
Save meets is kept against its draft (`replyset-drafts.ts`) until the person is shown it, whatever they
opened meanwhile. The writing kept apart is the group "Your writing kept here". Drafts are bound to
the copy of the set they were typed on (its `createdAt`): on a set made anew under the same id they
are kept apart, applied to nothing and with Save off and the shared answer and questions read-only,
until the person uses them on the set as it is now or discards them. Used, writing for a question or
reply that copy lacks stays apart, labelled, to copy or discard; Discard removes only the earlier
writing shown, and a draft on a reply the copy shows sent moves apart only once the person uses it.
Every Save, Cancel, preview and send names the `createdAt` of the copy it was made on, which Mail
checks with the revision, in the same transaction for a change or a send (#4453): a send held in Loam
for one copy is refused on any other, so its question goes once Mail refuses a Save or Cancel as
made on another copy or a read shows another, with no second Cancel. A Save refused for another copy
is no change to Save over: read again, its writing waits as typed on an earlier copy; not read again,
Mail's refusal is said until a read settles it.

**The copy rule** (#4453). Every piece of V9's state of a set belongs to one copy of it, its
`createdAt`: the notes ("Saved", "Send cancelled", progress words), the notices, a command's own result
and the read that settles it, the questions V9 holds, the replies chosen, the preview and its refusal,
the earlier attempt a refusal named, a lost Save's outcome, a conflict and each draft. Which copy is
current changes only by Mail's word, ordered by when each read or command began: a read of the set
(opening it, a refresh, Check again, the read again after each command), a read of the list, and a
refusal naming another copy, which counts as a read of that copy begun when its command began. Across
copies the one begun later wins, so a read begun before a refusal named another copy, landing after it,
shows and settles nothing. Each command's own result, the earlier attempt a refusal named and the
preview's ceiling record the copy they are of as they are said (`CopySaid`); other notices record none.
Every showing of the set, at any copy, lets go each of those three recorded of another set or copy, with
the notice that was one of them, and opening another set lets all three go. When the copy shown changes,
at any revision, or the set is reopened on another copy, whether or not that read succeeds, one place
(`#toCopy`) also lets go, by comparison alone, what was chosen and previewed, every note but the running
action's progress words, and every notice but a failed read's and those three. Those recorded of the
copy now shown stay, said once: a refusal for another copy names the copy it is of, so the person is
told once why the Send or preview they pressed did nothing, never shown "Nothing sent yet" alone.

A preview's or a Send's answer follows one rule. Of the copy it was asked on, it is said only while
the editor still shows that copy, a preview only at the revision it was asked at, as an answer for an
older revision is moot, a Send's own result at any (the contract, 4). Naming another copy, it is said
while V9 is open on the set and Mail's newest word is that copy, whatever copy is shown when it lands,
one read in between included, and the set is read again. Such a refusal says that another set has the
id, never that the set changed, and "This changed since you looked" is said only of the copy asked on.
A send refused for another copy names none of that copy's replies, so none of them settles it.

What arrives late for another copy is refused where it lands: a question Loam raised on a copy other
than the one Mail last showed is never held, nor one asked at a revision the newest read of its copy,
the set's or the list's, has passed, and Cancel is offered only for a question asked on the copy read.
An earlier attempt a send's or preview's refusal names is judged at once against the newest read of its
copy, so one that read already shows settled is not said unsettled. A Send's own result is still said at
any revision of the copy it is of: the one asked on, or the one Mail's refusal names. Drafts, their conflicts and lost Saves stay with the copy they
were typed on, kept apart as from an earlier copy with neither notice said over that writing, until the
person uses it on a set read, the only place it is offered, or discards it. A lost Save's notice is said
only on the copy it was typed on, and a Save on another copy never lets it go. Writing kept apart for a
reply Mail showed sent is kept by copy, reply and text, labelled as from an earlier copy on any other, and a
Save lets go only the writing kept from its own copy. Writing used on a copy that has no place for it is
said to have none only on that copy. Reopening a set keeps no copy the list has replaced since, and with
no set read, writing is judged against the copy Mail's newest read showed, so a list that shows another
copy sent never says the earlier writing was sent.

A failed reply says "Select this reply to try again" in its row: only a send that names it tries it
again. After a reload V9 cannot know of a question Loam still asks in the inbox: it would need the question's notification
id, and a native surface has no store to keep it (N5), nor a command that lists an app's
confirmations. So it offers no Cancel for that question and says no Save warning for it; Mail's engine
still refuses the question once the set moves. That is left to Loam (F7k re-check 16, finding 109;
#4358).

History: re-checks 9 to 39 fenced delivery claims (marks, then one fence per set, lookups, sticky sent,
per-read budgets and a token of reply-set changes); re-check 40 replaced them with dated reads, and the
step's progress file lists the tests kept, rewritten and deleted.

## 6. Showing mail's content

- **As text.** Every value in a labelled part (subjects, names, addresses, snippets, bodies, link
  targets, mailbox names, list ids, record fields and passages, a story's title, a reply's text) is
  bound as text, as F6's templates bind it. No view sets `innerHTML`, builds markup from content,
  or puts content into an `href`, `src` or `style`.
- **What a person cannot see is made visible.** In one-line values (names, addresses, subjects,
  mailbox names, link targets) control characters, direction marks and default-ignorable characters
  are shown as visible escapes, as the engine's command line does for its previews. Bodies keep
  their line breaks and runs of spaces.
- **Who wrote it.** A sender's display name is always shown with its address. The engine's own
  facts (a message's class or `own`, `replyToDiffers`, a draft recipient's `basis` with `new`
  marked, a reply's `differs`, the provider's authentication result where the engine vouches for
  it) are shown apart from content and in the app's own words. A record or a proposed story is
  marked as an agent's, with its proposer.
- **Links.** `mail-message-open` gives each link's `target`, `targetHost`, `textHost` and
  `mismatched`, not its text. The view shows the target as text, its host, and a mark when
  `mismatched` says the text named another host than the target. The app opens none: Loam's
  `shell-open` represents no external address (phase 5's
  [9.3](../../../docs/phases/5-copilot/spec.md#93-shell-open-and-resourcelinkv2-step-10)).
- **Remote references** are counted by the engine and never loaded. Hidden text is never asked for.
- **A message's HTML** (Q2 (b)): read with `mail-message-render` (E5) and shown only in Loam's
  content frame (N1), read with the text and put on screen with it. When E5 gives no HTML (it did
  not fit, or the message is plain text) or refuses, when this Loam has no frame, and when the
  person asks for the text, a message is its visible text, read a window at a time. The app says
  how many of the message's own pictures are left out, and that a long message's end is. A link in
  the frame does nothing when pressed, and says where it goes when pointed at; the list below the
  message still gives each link's target, its host and whether its text named another.
- **A message's files** ([#6082](https://github.com/lushly-dev/afd/issues/6082)): each is listed by its name, type and size as text, and marked
  when its bytes are not the type it claims, which the engine knows once it holds the file. Save reads
  the file whole with `mail-attachment-open`, a window at a time, and gives it to Loam's `files.save`
  (N3) in the person's click. Its name goes to Loam as it came: Loam makes it a plain file name. The
  type chooses only what is suggested for a file without a name, `Message.eml` for a forwarded message
  and `Attachment` for any other. The app never opens a file. Files asked for together are read one
  after another; Stop, or leaving the thread or Mail, ends one that is still being read, so Loam never
  asks about it. On a Loam without `files` they are only named, as before.
- **Approval summaries** are the engine's own words, which hold no content.

## 7. What the app holds

| Held | Where | For how long |
| --- | --- | --- |
| The route | Loam's app route (`app-route-set`) | Until the person moves |
| What is on screen: pages, cursors, the selection, which thread's draft this view made | Memory | The view's life |
| The ids of the operations the last action made, for Undo | Memory | Until the next action |
| A reply or new message being typed before its first save | Memory; saved as an engine draft on Save or Send, as F6 does | Until saved |
| The cursor of `event-list` | Memory, reset by `event-list { limit: 1 }` and a full read on `EVENT_CURSOR_EXPIRED` (phase 5's 9.2) | The view's life |
| The stories' cursor of `mail-story-changes` | A surface store once Loam gives one (N5); until then the browser's `localStorage`, under one key named for the instance, every read and write wrapped; a failure or an empty store resets "since you last looked" to now | Across sessions, on this device |

It holds no message, subject, address or text in any store, no token (it never receives one) and
no copy of a draft beyond what is being typed. The stories' cursor is opaque engine data: a number
pair, no content.

## 8. Errors as the person sees them

The app words each outcome from its code (M47). A retryable one offers Retry; the app retries
nothing that sends.

| Code | What the person sees | What the view offers |
| --- | --- | --- |
| `CONFIRMATION_DECLINED` | "Not sent", "Not approved", "Not unsubscribed" | Nothing more |
| `CONFIRMATION_PENDING` with `details.notification` | "Waiting for your answer in the inbox" | The outcome by `confirmation-get` and its event |
| `CONFIRMATION_PENDING` with `details.overlay`, or neither detail | "Answer it in Loam" | The earlier call's outcome, or the target read again when no earlier call is held; no event is waited for |
| `CONFIRMATION_EXPIRED` | "The question expired before you answered" | Ask again |
| `OVERLAY_MODAL_BUSY` | "Loam is asking you something else; answer that first" | Ask again after |
| `HUMAN_REQUIRED` | "Sign in to Loam to confirm this" | Nothing: a person must be signed in |
| `PREVIEW_CHANGED`, `MOUNT_PREVIEW_CHANGED`, `DRAFT_CHANGED`, `REPLYSET_CHANGED` | "This changed since you looked" | The target read again; Send or Approve again |
| `MOUNT_APPROVAL_UNAVAILABLE` | "Loam can't show all of this to confirm it" | For a draft or a reply set past the shell's ceiling: what the person can change (fewer recipients; Q4 for a set) |
| `MOUNT_UNREACHABLE` on a send or an unsubscribe | "Whether it went is not known" (the hold's 60 seconds may have passed after the hand-over) | No Retry: `mail-status`'s `outbound` read again, and E7 to settle it |
| `MOUNT_UNREACHABLE` on anything else | "Mail's engine isn't answering" (V9 says "Loam didn't get a usable answer from Mail", as in its rule 4) | Retry; Loam's Plugins screen |
| `CALL_NOT_GRANTED` | "This Loam doesn't let Mail do that" | Nothing: the deployment lacks an exposure (5.2) |
| `POLICY_LIMIT` on a change | "Five changes are already waiting for your approval" | V6 |
| `POLICY_LIMIT` on `mail-sender-suggest` | "Twenty suggestions are already waiting" | V6 |
| `SELECTION_MISMATCH` | "These messages changed; the new count is …" | A new selection, asked again |
| `SCREENING_NOT_READY`, `NOT_HELD`, `WORK_RUNNING`, `PROVIDER_UNAVAILABLE`, `PROVIDER_LIMIT` | "Mail is still sorting new messages", "The message is still being fetched", "This is still running", "Your mail provider can't be reached", "Your mail provider asked to wait" | Retry |
| `PROPOSAL_NOT_OPEN` | "This was already approved, dismissed or it expired" | The list read again |
| `INVALID_INPUT` from `mail-operation-undo` | "Already undone", "Finish this first: it stopped part-way", or "An undo of this is waiting for your approval", by what `mail-operation-show` and `mail-operation-list { proposed: true }` give (a proposed undo names the operation in `undoOf`) | Resume for a stopped operation (V7); V6 for a waiting undo; nothing for one already undone |
| `MESSAGE_NOT_FOUND`, `THREAD_NOT_FOUND`, `MAILBOX_NOT_FOUND`, `STORY_NOT_FOUND`, `OPERATION_NOT_FOUND`, `DRAFT_NOT_FOUND`, `REPLYSET_NOT_FOUND`, `RECORD_NOT_FOUND`, `SENDER_NOT_FOUND`, `ACCOUNT_NOT_FOUND` | "This … is no longer here" (a route kept from before, or mail removed elsewhere) | Back to its list |
| `FORBIDDEN` on a dismissal or a withdrawal | Under Q3 (a): "Only the agent that proposed this, or you at the terminal, can remove it" | Nothing; under Q3 (b) it does not occur for proposals and suggestions |
| `SEND_OUTCOME_UNKNOWN` | "Whether it went is not known. Check your sent mail" | E7 to settle it; never sent again by the app |
| `UNSUBSCRIBE_NOT_AVAILABLE` | Unsubscribe is not offered for the message | |
| `UNDO_NOT_POSSIBLE` | "Your provider no longer has some of these messages" | |
| `PREVIEW_TOO_LARGE` | "This is too long to send as one" | Shorten it |
| `REPLYSET_INCOMPLETE` | "Some replies have no text yet" | Ask the copilot to write them |
| `RECIPIENT_CHANGED` | "A reply is no longer addressed to its message's sender"; V9 names the replies (`details.replies`) | Leave them out, send the others, and make them again in a new set |
| Saving a file: `FILE_TOO_LARGE`, `FILE_SAVE_BUSY`, `FILE_SAVE_FAILED`, `NOT_HELD`, `MOUNT_TIMEOUT`, `PART_NOT_FOUND` | "Not saved: " and why: it is over 64 MB, Loam is still asking about another file, it could not be written there, the provider did not give it, getting it took too long, or it is no longer here | Save again |
| `SIGN_IN_REQUIRED` | "Your provider refused this account's password" | The terminal, where accounts are signed in |
| `SELECTION_SPANS_ACCOUNTS`, `VALIDATION_ERROR`, any other `INVALID_INPUT` | "Mail couldn't do that" with the engine's message | Nothing: a defect of the app (A-T4, A-T8) |
| Any other code | "Mail couldn't do that" with the engine's or Loam's message | Retry when `retryable` is true; otherwise nothing |

## 9. Security

What changes against plugin section 17. "Content" is text a stranger wrote.

| # | An attacker tries | Through | What stops it | Test |
| --- | --- | --- | --- | --- |
| A1 | To approve, send or unsubscribe as an agent | A held call from the app, or an agent's answer to its confirmation | Only a person's answer in Loam's slot or inbox releases a held call: an agent's `notification-act` or `overlay-dismiss` is `HUMAN_REQUIRED`. The kernel strips every `approvalToken` from mounted results before anything sees it and keeps it in memory by confirmation, so the app never holds one; the kernel builds every message to the mount, and a `dev.afd/approval` key in an input is refused | P5-A9's tests 3, 5 and 6; job 12; A-T3, A-T7 |
| A2 | To run script or load anything through a message | Markup in a message's text or HTML | Text bindings only (section 6); HTML only in a content frame with no script, network or navigation | A-T2, A-T12 |
| A3 | To reach a model through what the app shows | The app's reads | The app has no commands, so nothing it reads is given to a model. Its reads are untraced and taint no copilot session, but since 2026-12-04 each leaves the app marked with its mount (phase 5's 5.3, T20), so a command added to it later would answer as that mount's content | A-T1 |
| A4 | To have the person approve what they did not see | A change after the view's read | The revision or digest the call names; Loam's hold and second read; `PREVIEW_CHANGED` | The plugin's F-T7; A-T7 |
| A5 | To hide a sender's mail or let a stranger into the inbox | A steered copilot deciding on senders | Under Q1 (a) an agent only suggests; under (b) and (c) every decision is held and shown first, and under (c) the batch is exposed to the app alone | A-T14 |
| A6 | To add a stranger's address to a send | A steered copilot editing a draft | Each recipient's basis is shown in the view and in the preview, `new` marked (plugin Q2 (a)) | A-T7 |
| A7 | To use up the person's room to act | A steered copilot spending Loam's agent day, the five proposals, or the 20 suggestions Loam's one token may have waiting | Not stopped: plugin Q4 (a). With `mail-sender-suggest` newly exposed (A11), a steered copilot can fill the 20, and the person's own suggestions then fail with `POLICY_LIMIT` until some are dismissed or decided. The person's change over a limit is approved in place (M44). M49 keeps the copilot from the archive, label, mark and trash commands, which narrows it | Documented |
| A8 | To pass as someone the person knows | A display name, direction marks, look-alike characters | The address beside every name; invisible and reordering characters shown (section 6) | A-T2 |
| A9 | To give a model a message's HTML and hidden text | `mail-message-render` | Exposed to `apps` alone in the entry, and not listed by the mount package, so the copilot is never offered it, whether the app is trusted or the entry older than the command (5.2); refused by the engine for any caller that is not an approver over HTTP or a person at the terminal | Job 3; A-T13 |
| A10 | To act as the person with Loam's bearer | A program running as the person | Not stopped: plugin F8, unchanged | Documented |
| A11 | To have the copilot change the mailbox through content it read | A change the entry names with `agent = true` | Naming a change for the app with `agent = true` would newly give it to the copilot, under taint within mail's policy (plugin 10's option (c) leaves that risk). M49 names every change the copilot does not need with `{ apps = true }` alone (5.2); the copilot keeps drafting, which today's entry gives it (P5-A9), and gains two **new** exposures that plugin 12.3 planned and today's entry does not name: `mail-replyset-create`, so it can propose a cohort's questions with the set, and `mail-sender-suggest`, so it can suggest a decision on a sender (both `store-write`, so `flagsOf` gives them `agent: false` today). Neither sends or decides: a set's send and a suggestion's acceptance stay held for the person | A-T1 |

**Who can approve:** a person, in Loam's slot or inbox, or at the engine's terminal. The copilot
may ask (its call raises the same confirmation); it cannot answer.

## 10. What it needs from the engine

New commands and rules, each with its rows in the engine's [11](engine.spec.md#11-commands) and
[12.3](engine.spec.md#123-error-codes), each run by the pull request of section 13 that names it,
and each new command but E5's with a `[[mount.tools]]` row in `mount/loam-app.toml` (5.2). Each refusal
carries a suggestion in the engine's words.

| # | Change | For | Amends |
| --- | --- | --- | --- |
| E1 | **`mail-replyset-list`**, a read (`cli`, `mcp`): `{ replysets, nextCursor }`, newest first, by cursor, each with `mail-replyset-show`'s names for the same facts: `id`, `revision`, `state`, `account` (its `id`), `story`, `totalReplies`, `readyReplies`, `sentReplies`, `createdAt`, `updatedAt`; no content. A cursor it did not give is `INVALID_INPUT` ("Pass the nextCursor of the result before, or none."). **Built by F7j** ([#4219](https://github.com/lushly-dev/afd/issues/4219)): newest by `createdAt`, then id, with `mail-draft-list`'s cursor (`<createdAt>.<id>`) and the engine's other lists' refusal, whose suggestion sets `nextCursor` in code, for any cursor not written as the list writes one (`0.-1` among them); read in order from migration 28's index on `replyset (created_at, id)`, its plan pinned; `limit` 1 to 200, 50 by default; `account` is the account's id; read for every caller that may read, as `mail-replyset-show` is; an `inspect` row in `mount/loam-app.toml` and, as a read of 5.1, `{ agent = true, palette = true, apps = true }` in Loam's entry and the README's, so the copilot keeps what the instance gave it and gains nothing; the grant and the app's use wait for F7k; its tests are in `engine/tests/f7j_list_*.rs` | V9 | Engine 10.3, 11 |
| E2 | **A send of part of a set** (Q4 (b)): the person sends only some of a set's unsent replies, named by id, and the preview Loam shows covers only those. `mail-replyset-send` and `mail-replyset-preview` are unchanged, so the copilot's and the terminal's sends are unchanged. An empty list, an id not in the set, or one already sent is `INVALID_INPUT` ("Name unsent replies of this set, from mail-replyset-show."). **Built by F7j** ([#4219](https://github.com/lushly-dev/afd/issues/4219)) as its own pair of commands, `mail-replyset-part-send` (held, released over MCP as the whole send is) and its preview `mail-replyset-part-preview`, each taking `replyset`, `revision` and a required `replies`, and named in Loam's entry for `apps` alone (M49, A11): which replies go now is the person's choice, and the engine cannot tell the app's call from the copilot's, which an optional `replies` on `mail-replyset-send` would have given the copilot. An id named twice, or more ids than a set holds, is refused the same way, and anything but a list of whole numbers is the registry's `VALIDATION_ERROR`; the list's shape (missing, not a list, empty, an id twice, more than 50) is checked first, before the store is read, and its ids by the preview, before the hold and in the send's transaction, after the set's state, revision and any send of unknown outcome; a part send of a set already sent is checked against its revision first, then refused for naming a reply not unsent; only the named replies need text; the part preview shows the named replies, each with its id as `reply` (so at most 15 fit Loam's ceiling with none sent), and `alreadySent`, not the set's other unsent replies, and when too large carries the list in `details.replies`; the approval token is bound to the command and its whole input, so it releases the list it was issued for alone, and the summary says "N of its M unsent replies"; the set is `partial` after a part send and `sent` once the last reply goes; at the terminal, `mail-replyset-part-send` asks `mail-replyset-part-preview` first, with the caller's inputs, and passes its refusal through unchanged before reading the set at the revision the preview returned, and shows the named replies alone, the replies already sent only counted; a running server from before F7j, reached by forwarding, does not know the part preview, so the terminal refuses before asking and says to restart the server; `mail-replyset-send` and `mail-replyset-preview` take no `replies` (a caller that passes one is answered for the whole set), and their preview's bytes and summary are pinned as main gave them; the trust review's races (an edit of a named reply, an overlapping send, one of them while the first is held at SMTP, a settle) are in `engine/tests/f7j_part_send_races.rs` | V9, Q4 | Plugin 5, 6, 7 and 12.3; M18 gains a sixth released command |
| E3 | **`mail-sender-screen-batch`**, new (Q1 (c)), beside `mail-sender-screen`, which stays as it is (the terminal's, one sender or address, `mine` included, no prompt). It takes `decisions` (1 to the bound, each `{ sender, decision }` with a known sender's id and `in`, `out` or `undecided`) and `digest`; it is listed over MCP, `ApprovalPolicy::Required`, and released by the terminal or an approver's evidence, as the four are. Its result is `{ decisions: [{ sender, decision, previous, changed }], changed }`, each sender's decision before (which undoes it) and how many held messages changed class, and their total. **`mail-sender-screen-batch-show`**, new, is its preview, taking `decisions` and an optional `digest`: `{ decisions: [{ sender, decision, current, changes, written, content: { trust, address, name } }], digest }`. Refusals, each before any hold: `VALIDATION_ERROR` for a missing `digest` or `decisions`; `INVALID_INPUT` for an empty list, a sender named twice ("Name each sender once."), more than the bound ("Split the decisions into batches of at most N."), `mine` ("Say an address is yours at the terminal with mail-sender-screen."), or in or out on an address that is the person's; `SENDER_NOT_FOUND` ("Run mail-sender-list with waiting to see the senders."); `SCREENING_NOT_READY` (retryable, as the engine's 7.3 words it); `PREVIEW_CHANGED` ("Read it again with mail-sender-screen-batch-show and ask the person again."); `PREVIEW_TOO_LARGE`. The bound is as many decisions as fit Loam's 200 values and 64 KiB, pinned by a test as D175's is. The entry's `preview` is `{ command = "mail-sender-screen-batch-show", input = ["decisions", "digest"] }`. **Built by F7f** ([#4058](https://github.com/lushly-dev/afd/issues/4058)): the bound is 19 (`MOST_DECISIONS`; the preview is 3 values and 10 for each decision, and 19 at the longest address and name a message gives a sender fit 64 KiB, pinned by `engine/tests/f7f_bound_fits_the_shell.rs`); `written` is `mail-sender-show`'s count of the person's messages to the sender; the batch is local and undoable, not destructive, and applies in one transaction under the same hold of the store as its digest check; readiness is checked before any sender is read, so a batch during a rebuild, which empties the derived senders, is `SCREENING_NOT_READY` and not `SENDER_NOT_FOUND`; a `decisions` that is not a list, or a decision that is not an object, whose `sender` is not an integer or whose `decision` is not a word of at most 9 characters, is the registry's `VALIDATION_ERROR`, so no other key or text of a caller reaches the journal, and a decision without `sender` or `decision`, or with a word other than in, out or undecided, is `INVALID_INPUT` ("Give 1 to 19 decisions, …" for a missing key, "Use in, out or undecided." for another word); after readiness, each sender in the order asked is checked for `SENDER_NOT_FOUND` and then for an address of the person's; each command has its `[[mount.tools]]` row, and Loam's entry, the grant and the app's use wait for F7g | V4, V6, Q1 | M31 and plugin 5.1's rule ("one of the four" becomes five); phase 5's 7.2 list (section 11, N2); engine 7.3 |
| E4 | **An approver dismisses any open proposal or suggestion** (Q3 (b)): `mail-operation-dismiss` and `mail-sender-dismiss` accept a call from an approver for any caller's open proposal or suggestion, as from the person at the terminal. **Built by F7d** ([#3663](https://github.com/lushly-dev/afd/issues/3663)): both take `is_approver` as they take the person at the terminal; any other caller still dismisses its own alone (`FORBIDDEN` otherwise); `mail-record-withdraw` and `mail-story-dismiss` are unchanged, and so is every exposure | V6, Q3 | Engine 7.3 and 9.4 |
| E5 | **`mail-message-render`** (Q2 (b)), a read (`cli`, `mcp`): a message's cleaned HTML (the engine's 6.4) and its remote references in a labelled part, **whole, never windowed**, with `MOST_BUDGET` (1.75 MiB) as its default and largest budget, for a person at the terminal or an approver over HTTP; `FORBIDDEN` for any other caller ("Read the message's visible text with mail-message-open."). `cid:` images of the message are inlined as `data:` addresses, each up to 256 KiB and all within the budget; an image past either is left out and named in `leftOut`. HTML that does not fit with every image left out is not given: the result has `html: null` and `leftOut: ["html"]`, and the app shows the visible text. Hidden text is not given apart. **Built by F7l** ([#6080](https://github.com/lushly-dev/afd/issues/6080)): the refusal comes before the message is looked for; the HTML keeps the message's own styles and its page's colours, which `mail-message-open`'s does not, so what a style or `hidden` hides stays hidden and light text keeps its dark page (the engine's 6.4); a picture only a style names (`url(cid:…)`) is left out and named, never put in; `leftOut` holds `html` or `images`, and the images' names, which the sender wrote, are in the labelled part as `imagesLeftOut`; an image's type is read from its bytes and is PNG, JPEG, GIF or WebP; a message held in parts (over 1 MiB) says no image's name, so its images are all left out; `cut` says the end was past what the engine reads; a message with no HTML is `html: null` with nothing left out | V2, Q2 | Engine 6.4 and 11 |
| E6 | **An account on each listed message**, additive: `message_item` (`mail-thread-open`, `mail-message-list`, `mail-story-open`) and `mail-search`'s hits gain `account`, naming one of the accounts whose mailboxes show the message: the lowest that shows it outside junk and trash, else the lowest that shows it, null when none does now (the engine's 12.1). A message two accounts show is named by one of them, not both (section 12, point 9); and `mail-thread-list`'s threads gain `lastSenderAddress` beside `lastSender`, and `mail-search`'s hits `senderAddress` beside `sender`, so a list and a search show a sender's address beside its name (section 6; 12, point 7). No field changes, so every caller keeps working. Mailboxes are not added: a change takes ids and finds each copy (the engine's 9.1), and `mail-label` needs the account alone | 4.1, V2, V3, V5 | Engine 11 |
| E7 | **`mail-outbound-settle`**, new, a local mutation (`cli`, `mcp`): `{ outbound, went }` for a send of unknown outcome. `went: true` marks the attempt and its draft or reply `sent`; `went: false` marks the attempt `failed` and returns the draft or reply to `open` at a new revision, so a new send needs a new approval. An unsubscribe attempt (`kind = 'unsubscribe'`) is marked `sent` or `failed` and nothing is reopened: unsubscribing again is a new confirmation from `mail-unsubscribe-show`. For a person at the terminal or an approver over HTTP, `FORBIDDEN` for any other caller ("Only the person settles a send of unknown outcome."); an attempt not `unknown` is `INVALID_INPUT` ("Run mail-status to see the sends of unknown outcome."). Exposed to `apps` alone in Loam's entry. **Built by F7h** ([#4125](https://github.com/lushly-dev/afd/issues/4125)): it takes the person at the terminal or `is_approver`, as F7d's dismissals do, so Loam's approver token is taken and only Loam's entry keeps the copilot from it (plugin 8.3); `FORBIDDEN` comes before anything is read, and an id no attempt has is `INVALID_INPUT` with the same suggestion (no code names a missing attempt); either answer raises the draft's or the set's revision, so a send approved before is `PREVIEW_CHANGED` while the draft or set can still be sent; a wrong "it went" cannot be undone and suppresses that send, which the approver token's summary now says; the command line with no terminal on standard input is refused before it opens the store; every `SEND_OUTCOME_UNKNOWN` suggestion hands the send to the person, who checks, leaves it unsettled while unsure and settles it with `mail-outbound-settle`, naming its attempt (also in `details.outbound`; for a draft or set left `unknown`, the one read with it in the same read), and `mail-status`'s `unknownSends` rows name a reply set's set and reply; a reply that did not go becomes `failed`, sent by its set's next send, and the set is `open`, `partial` or `sent` as its replies stand; the result has ids and states alone; the mount package lists it as a `store-write` tool, and Loam's entry and the grant wait for F7i; its tests are in `engine/tests/f7h_*.rs` | V1, job 10 | Engine 9.5, 10.3 and 11 |
| E8 | **A change by ids scoped to one account** (step F7c; 12, point 9): `mail-archive`, `mail-label`, `mail-mark` and `mail-trash` take an optional `account` with `messages` (not with a selection, which names its account when it is made: `INVALID_INPUT`). The change acts on that account's copies outside junk and trash alone; an id it shows nowhere is left out and not counted; when it shows none, `MESSAGE_NOT_FOUND`; an account that does not exist, `ACCOUNT_NOT_FOUND`. `asked` keeps `account`. Without it a change by ids is unchanged, so every caller keeps working; its exposure is unchanged | 4.1 | Engine 9.1 and 11 |
| E9 | **A selection without snoozed mail** (step F7c, its review): `mail-selection-create` takes an optional `snoozed`, `false` for the mail of threads no snooze holds now and `true` for only that mail, as `mail-thread-list`'s `snoozed` divides a mailbox (a snooze holds while it is in the future and no mail has arrived in the thread since). It narrows another field and is never a query alone (`INVALID_INPUT`); with it, a selection is not of a whole mailbox, so it holds no unreturned message. Additive: every other caller is unchanged | 4.1 | Engine 9.1 and 11 |

E2, E3, E5 and E7 change what a person approves, what leaves the engine or what can be sent again,
so each has a trust review, as the plugin's F1 to F3 had.
E8 and E9 only narrow what a change or a selection touches and change no exposure, so they have none.

## 11. What it needs from Loam

| # | Need | Exists? | Needed by |
| --- | --- | --- | --- |
| N1 | **A content frame for a native surface:** a kit element or an `AppContextV1` member that shows given HTML with no script, no network request, no navigation (a link click does nothing) and no access to its parent. Two choices are Loam's amendment's to make, named here as its questions: **its size** (a fixed height that scrolls inside, since a parent cannot measure an opaque frame without a script in it, or a measured height by a channel Loam controls), and **its style policy** (`style-src 'unsafe-inline'`, so a message reads as its sender laid it out, beside `default-src 'none'` and `data:` images only). Loam's amendment also chooses between an opaque `srcdoc` frame and the sandbox origin's frame | **Built** ([#6080](https://github.com/lushly-dev/afd/issues/6080), Loam's D267) as the kit element `loam-content-frame`: a page on the sandbox's origin, as tall as its content, with the message's own styles. Before it: `AppContextV1` (`sdk/src/index.ts`) has `kit`, `overlays`, `documents`, `settings`, `events`, `notifications` and `confirmations`, and no frame; `loam-view-frame` (`chrome/src/view/view-frame.ts`) shows a view app's own resources and a mounted `ui://` view only | F7m (Q2 (b)) |
| N2 | **Phase 5's 7.2 list gains `mail-sender-screen-batch`** (Q1 (c)), and its "Not listed" line says the person's decisions on senders stay at the terminal one at a time | A text amendment; the kernel releases any held command with a declared preview, so no code changes. **Built by F7f** ([#4058](https://github.com/lushly-dev/afd/issues/4058)) | F7f |
| N3 | A way for a native app to give the person a file | **Built** ([#6082](https://github.com/lushly-dev/afd/issues/6082); Loam's D275): `context.files.save({ name, read })`, from the person's click alone. The system asks where, the name is made a plain one, and the file is marked as downloaded from the internet; at most 64 MiB | Saving a message's file (V2) |
| N5 | **A store for a native surface:** `AppContextV1.store`, or app-callable store commands, journaled as any app write is | No: `AppPort.store` is "never given to an app's surface" (`kernel/src/types.ts`), and the app store reaches only a command handler (`AppCallContextV1`) | M46. Not blocking: the stories' cursor uses `localStorage` until N5 lands. F7k's finding 109 no longer needs it: the owner chose Loam's `confirmation-list` instead (D237, [#4358](https://github.com/lushly-dev/afd/issues/4358)), from which V9 finds its waiting questions after a reload |
| N6 | **A preview's input that leaves out a key the held call omits:** `previewInput` drops a listed key the call does not carry, rather than reading no preview, for keys the entry marks optional (for example `preview = { command = "mail-replyset-preview", input = ["replyset", "revision", "replies"], optional = ["replies"] }`) | **Built by Loam N6** ([#4218](https://github.com/lushly-dev/afd/issues/4218)), in its own pull request before F7j: a named entry's `preview` takes `optional`, keys of its `input` a held call may leave out; `previewInput` (`kernel/src/apps/mounted-release.ts`) then leaves each out of the preview's input, and still reads nothing when a key `optional` does not name is absent. Every reader, the projection's and the desktop's installed manifest's included, refuses an `optional` key not in `input`, one listed twice, or a list of every key of `input`, naming it (`DEPLOYMENT_PREVIEW_INVALID`), and the kernel names no preview for such a declaration. F7j made E2's part send its own apps-only pair of commands instead; #4453 then marks `createdAt` optional on both reply-set sends' previews, so a call naming it, as V9's does, reads the preview of that copy alone, and one without it, as the copilot's, is asked as before. `loam-plugin.v1.json`, `deployment.v4.json`, `deployment.v5.json` and `projection.v2.json` to `projection.v5.json` admit it in place, and the desktop's reader and consent read it | Planned for E2's `replies` in the preview's input, which F7j no longer needed; used by #4453 for `createdAt` |
| N4 | Nothing else. L3 (long-running commands) and L4 (batch review), both open in Loam's status, are not needed: the app reads an operation's progress with `mail-operation-show`, and every held call is one confirmation. The reserved `mount-notified` event is not needed: M45 reads `mail-status` instead | | |

**Loam follow-ups, open, that the app meets:** an inactive app's confirmation is answered in the
inbox, whose preview collapses runs of spaces and shows default-ignorable characters as themselves
(phase 5's follow-up from #2137's final check); the slot keeps them. Mail's plugin bundle ships an
engine for `darwin-arm64` and `windows-x64` (`loam-plugin.toml`, plugin 14), so the app is useful on
macOS and Windows, and on Linux once the engine has a store for sign-ins there.

## 12. Points this amendment reads one way

1. **Phase 5's 9.2 names `mail-thread-archive` and `mail-label-apply`** in its example of the
   mail app's updates. The engine's commands are `mail-archive` and `mail-label`; the example
   stands for any mutation.
2. **13.2's "E3's commands for recording answers and editing a reply"** is `mail-replyset-update`
   (the engine's 11), named in 5.1.
3. **Plugin Q3's "revisit after Loam's milestone A".** Milestone A was reached on 2026-11-26; Q1
   here is that revisit.
4. **The engine's 6.4 left the HTML for Loam's app to step B5,** which did not give it: `read.rs`
   refuses `html` to every caller but a person at the terminal. Q2 decides.
5. **Plugin 12.3's "every read the mail app calls needs its own entry",** read with `flagsOf`: a
   named entry replaces the instance's exposure, so each must say `agent = true` and
   `palette = true` too, or the copilot loses the read; and its "every other mutation … with
   `expose = { agent = true, palette = true, apps = true }`" would give the copilot every change,
   which M49 declines (5.2).
6. **Phase 5's "What the scenarios cannot show" says a scenario cannot assert `details`,** and
   `jobs-first.md` says expectations do not resolve step references. AFD's TypeScript runner now
   does both (`packages/testing/src/parsers/yaml.ts`, `runner/p14-scenario-runner.test.ts`); the
   Python runner resolves no step reference in an expectation. The files here use both (3.2).
7. **Section 6's "a sender's display name is always shown with its address"** held in V2 alone
   at F7a, whose reads give both. `mail-thread-list`'s `lastSender` and `mail-search`'s `sender`
   give one value, the name or, when there is none, the address (`store/derived.rs`, `index.rs`),
   so V1's rows and V3's hits showed that value alone. **Resolved by F7b:** E6 gives
   `lastSenderAddress` and `senderAddress` beside them, and V1's rows and V3's hits show the
   address beside the name through `text.ts`'s `whoListed`, as V2 does through `who` (A-T2).
8. **A-T2 renders no element or attribute from content** is checked, in F7a, on the views' logic
   and their source: the app's tests run under Node with no DOM, so they feed each view's model
   hostile results and assert the text it shows, and assert that the templates bind only text and
   never `innerHTML`, `href`, `src`, `style` or an event attribute. A-T12's content frame is tested
   in browsers (`packages/web/test/browser/apps/content-frame.test.ts`) and on the desktop (F7m).
9. **A message two accounts show.** A message is its header block and size (the
   engine's 4.2), so two accounts can hold the same one. E6's `account` names one of them (the
   engine's 12.1), but a change by ids acts on the message's copies in every account (the engine's
   9.1), so 4.1's grouping by `account` would send Loam's change of such a message across two
   accounts, which the engine refuses for any caller but a person (`SELECTION_SPANS_ACCOUNTS`,
   M36) and section 8 shows as a defect. F7b found this and left it to F7c, which decides before it
   builds 4.1. The options: an additive `accounts` list on a listed message, so the app sees the
   case and splits or refuses the choice; or a change scoped to one `account`, acting only on
   that account's copies of the ids it names, an additive input to the change commands, as
   `mail-selection-create` already takes `account`. **Resolved by F7c** with the second (E8). No
   mechanism the engine had would do: a selection scopes "all of these" to one account
   (`account`, and a mailbox of that account), but it takes no ids, and a thread is no query it
   takes, so the person's choice of a few messages or threads had no way to stay in one account.
   An `accounts` list alone would not do either: the app could see the case but could only refuse
   it or change both copies, and the person's intent is "change it here", never the other
   account's copy they did not see. E8 is one optional input, given to callers that ask for it,
   with the copilot's exposure unchanged (M49). An id the account does not show is left out rather
   than refused, since a thread spans accounts (the engine's 5.6) and a thread chosen in one
   account's list is named by all its messages.

## 13. Implementation plan

Each is one pull request, in this order, that adds its own line to the status file before it starts
and amends the engine's or the plugin's specification where it changes them. An app pull request
runs `loam-plugins.yml`'s "Mail app" job, extends `plugin.test.ts` for its grant and exposures, and
writes each view's markup after a `components-brief` call; an engine pull request runs the mail
engine's `cargo fmt --check`, clippy with `-D warnings` and `cargo test --locked`, and adds each new
command to `mount/loam-app.toml`, `loam-plugin.toml` and the README's entry. Each runs `pnpm verify`
before push. Loam's needs are Loam's pull requests, under Loam's amendments, listed where the order
needs them.

| PR | Contents | Needs |
| --- | --- | --- |
| F7a | **The frame and reading.** Section 3's scenario files run in `loam-plugins.yml`, those tagged `slice` from here and each other from the pull request its tag names; the `mail-f-base` seed gains 3.2's record, proposed story and dates; the manifest's `events` grant and the reads of 5.1 that exist; their entries in `loam-plugin.toml` and the README (5.2); the app's routes and navigation; V1 (the inbox merged across accounts, a mailbox, its snoozed threads, `mail-policy-show`) and V2 for reading (F6's reply kept), V3; records beside a message; M45's update loop; section 6's text rules as a shared helper; tests A-T1 to A-T3, A-T8 and A-T9 | F6; Loam's phase 5 step 10 (merged) |
| F7b | **Engine: an account on each listed message** (E6), and the listed sender's address beside its name in `mail-thread-list` and `mail-search` (E6; 12, point 7) | F7a's scenarios |
| F7c | **Changing the mailbox.** Section 4.1 from V1, V2 and V3: ids and selections, one call per account, Undo of the last action's operations, approval in place for a change or an undo over a limit; V7 with Undo, Resume and Cancel chosen from `mail-operation-show`; the changes' entries with `{ apps = true }` (M49); A-T4 to A-T6, A-T5 with a scripted client. Open point first: a message two accounts show (section 12, point 9), resolved by E8, the engine's `account` on a change by ids, built in this pull request, with E9 for "all of these" in a list. A-T5's run on the desktop suite moves to F7e: an undo over the limit needs a guarded account (limits of 0), which `loam-desktop`'s seed does not set and the desktop cannot set (`mail-policy-set` is the terminal's) | F7a, F7b |
| F7d | **Engine: an approver dismisses** (E4). Built ([#3663](https://github.com/lushly-dev/afd/issues/3663)), with the engine's 7.3, 9.4 and 11 amended and its tests in `engine/tests/f7d_*.rs` | Q3 (b) |
| F7e | **Waiting for you** (V6): proposals with their preview, approve and dismiss; sender suggestions; proposed stories and records removed (job 11); the counts in V1; A-T5 on the desktop suite, with a guarded account in `loam-desktop`'s seed so that a change and its undo are both over the limit. Built ([#3709](https://github.com/lushly-dev/afd/issues/3709)) | F7c; F7d under Q3 (b) |
| F7f | **Engine: sender decisions in a batch** (E3), with phase 5's 7.2 amended (N2); trust review. Built ([#4058](https://github.com/lushly-dev/afd/issues/4058)), with the engine's 7.3, 11 and 12.3, the plugin's M31 and 5.1, and its tests in `engine/tests/f7f_*.rs` | Q1 (c) |
| F7g | **Screening and stories** (V4, V5): the queue and its decisions, Q1's accept path in V6, stories with changes since the stories' cursor (`localStorage` until N5), acting on a story, unsubscribing; A-T10, A-T14. Built ([#4098](https://github.com/lushly-dev/afd/issues/4098)): V4 and V6's Accept share one path (`decisions.ts`) that refuses more than 19 picks before any call and reads 5.3's outcomes; V4 dismisses any open suggestion it shows, as E4 lets an approver; a batch whose answer is not known (`MOUNT_UNREACHABLE`) is section 8's "anything else", whose Retry only reads again; the cursor's key is `mailapp:mail:stories-cursor`, written by `cursor.ts` alone, and a cursor the engine refuses is dropped and read from now; an unsubscribe asked in the shell or of unknown outcome is read against `mail-status`'s `outbound` (`unknownSends`) and never sent again; a member more than one account holds offers no Unsubscribe, saying so, until `mail-unsubscribe`'s preview can name the account (N6); Loam's entry gains the batch for apps alone and its preview for the agent, the palette and apps (M31, plugin 5.1); A-T14's desktop half is in `packages/desktop/test/mail.test.ts` | F7c; F7f under Q1 (c) |
| F7h | **Engine: settling a send of unknown outcome** (E7); trust review. Built ([#4125](https://github.com/lushly-dev/afd/issues/4125)), with the engine's 9.5, 10.3, 11 and 12.3, the plugin's 4.2 and 8.3, and its tests in `engine/tests/f7h_*.rs` | F7a |
| F7i | **Writing** (V8): new messages, the drafts list, discard and restore, recipients' bases, the draft's count at the shell's ceiling pinned; snooze and the snoozed list; settling an unknown send in V1; A-T15. Built ([#4158](https://github.com/lushly-dev/afd/issues/4158)): V8 is `drafts.ts`, `draft-send.ts` and `ceiling.ts`, its markup in `views-writing.ts`; a new message reads `mail-account-list`, takes the only account or asks for one, and sends no `answers`; a save carries all three recipient lists by the revision read, and `DRAFT_CHANGED` keeps what was typed and takes the new revision for a second Save; Send saves first, reads `mail-draft-show { draft, revision }` and says each of 5.3's outcomes; one record per draft and revision sent (`Sends`), shared by V8 and F6's reply so a send asked from either is known to both, holds the draft from the held call's result itself (sent, not known, lost on the way, or waiting in the inbox), is replaced only by the call that began it, and is said only while the engine's revision and state match it; V2's reply is locked while a send holds its draft and shows each outcome a read reconciles, its fields as typed; a send asked in the shell is never said declined, and a pruned inbox question is read from the draft and `mail-status`; both views refuse a draft past the ceiling before the held call; the ceiling is pinned (5.3); V2's snooze takes a day, 8 in the morning, within the engine's year, and V1's snoozed list is unchanged; V1 lists `outbound.unknownSends` by draft, or set and reply, and account, says before the person presses it that "It went" cannot be undone, shows each attempt's id in its row, calls `mail-outbound-settle` alone, never offers a settled row again, treats a settle whose answer was lost as unconfirmed until `mail-status` says whether Mail took it, and tells the shared record, V8 and F6's reply the revision the settle left, never overwriting unsaved typing or a newer send; a snooze's return is read in an open list at the time it comes back; the grant gains `mail-thread-snooze`, `mail-outbound-settle`, `mail-draft-discard` and `-restore`, each `{ apps = true }` alone in Loam's entry; A-T15's app half is in `app/test/outbound.test.ts` and, for an unsubscribe settled either way and then asked again, `app/test/stories-races.test.ts`, and its desktop half is not built, since `loam-mail test-world` has no way to drop a send after the hand-over (the engine's `f7h_*` tests drive that in-process) | F7a, F7h |
| Loam N6 | **A preview's optional keys** (N6), Loam's pull request | Loam's amendment |
| F7j | **Engine: reply set list and part sends** (E1; E2 under Q4 (b)); trust review for E2. Built ([#4219](https://github.com/lushly-dev/afd/issues/4219)), with the engine's 10.3 and 11, the plugin's 5, 6, 7 and 12.3, and its tests in `engine/tests/f7j_*.rs`: the part send is `mail-replyset-part-send` and `mail-replyset-part-preview`, named in the entry for `apps` alone (M49, A11), and `mail-replyset-send` and `mail-replyset-preview` are unchanged | Q4 for E2 |
| F7k | **Reply sets** (V9): the list, answering questions, review with `differs` and inputs, editing a reply, the preview read before Send, sending with `replies`; A-T11. Built ([#4308](https://github.com/lushly-dev/afd/issues/4308)): V9 is `replysets.ts`, its markup in `views-replysets.ts`; the list reads `mail-replyset-list` by its cursor; a set shows its questions and answers, its shared text and every reply's recipient, subject and text as content, and its state, `differs`, writer and inputs (the message, each answer and whether it changed since) in the app's words; one Save sends the shared text and the answers, and each reply's own Save its text, by the revision read, and `REPLYSET_CHANGED` keeps what was typed and takes the new revision for a second Save; the person chooses unsent, written replies (or the next 15), and Send reads `mail-replyset-part-preview { replyset, revision, replies }` first, says its refusal before Send, and measures what it returned against the shell's ceiling as `ceiling.ts` measures a draft (11 values, 12 a reply, 1 a recipient already sent: 15 replies fit with none sent), refusing in the view with "Send fewer at a time" (Q4 (b)); Send passes the previewed revision and replies to `mail-replyset-part-send`, never sending again; Mail's engine is the guard (re-check 9, revision fencing, 5.3), and V9 says how a send went by dated reads, the contract at the top of `replyset-sending.ts` (re-check 40, the owner's decision, replacing the fences of re-checks 9 to 39): every delivery fact, a reply's state, the set's state and counts, the outcome and the list's rows, is said from the newest accepted read, by revision then by when it began, with that read's time ("Not sent · read started at 10:42"), but a reply's "Sent", which Mail never takes back; what is on screen is read again on V9's own commands, Mail's send events, Loam's answer events, a gap in the events' stream, focus and a change in Mail's status, and at about 2, 10 and 30 seconds after its own Send or Cancel, with no budgets and Check again always offered; a failed read leaves the dated facts with "Couldn't refresh at 10:43" beside them; a command's own result is a dated notice, never a count; a waiting question is said only as waiting, never looked up; Cancel this send is offered while the newest read shows the question's revision and nothing `sending` or `unknown`, the engine the guard; a reply is locked only while the newest read shows it `sending` or `unknown`, Mail's body shown with a kept draft apart; a Save with an edit to submit says it cancels the waiting send, and one with none is not offered; the draft rule keeps each draft until its Save's successful answer or the person's discard, with the revision it was typed on, so a Save after the set moved is told of the conflict (re-checks 10 to 16, 23); a set's sent shared text and answers are kept apart until discarded (re-check 12); an inbox question asked before a reload is found again from Loam's `confirmation-list` (D237, [#4358](https://github.com/lushly-dev/afd/issues/4358)), asked once when V9 first opens a set, so Cancel and the Save warning come back (re-check 16); V9's element code is `replysets-element.ts` and the shapes of Mail's reads `replyset-data.ts`; each draft keeps the revision it was typed on, so its Save after the set moved is told of the conflict, and a conflict moves only that draft's; a reply Mail shows sent is shown as its newest read has it, a draft on it kept apart; a set starts from V5's story or the messages chosen in V3 or V5, from one account, without questions; the grant gains `mail-replyset-list`, `-create`, `-update`, `-part-preview` and `-part-send`, and Loam's entry and the README's name `mail-replyset-create` and `-update` for `apps` alone, so the copilot gains nothing (M49, A11): 5.2's `{ agent, palette, apps }` for `mail-replyset-create`, a new copilot exposure for 3.1's proposed questions, is left to the step that builds that proposal; `--tag f7k` in `loam-plugins.yml`; A-T7 and A-T11's desktop half in `packages/desktop/test/mail.test.ts` | F7i, F7j |
| F7l | **Engine: `mail-message-render`** (E5); trust review. Built with F7m ([#6080](https://github.com/lushly-dev/afd/issues/6080)) | Q2 (b) |
| Loam N1 | **The content frame** (N1), with N1's two questions answered. Built with F7m, in one pull request, so the frame is reviewed with the HTML it shows (Loam's D267) | Q2 (b); Loam's amendment |
| F7m | **HTML in the thread view** (V2), in the content frame; A-T12, A-T13. Built ([#6080](https://github.com/lushly-dev/afd/issues/6080)) | F7l, Loam N1 |
| Loam N3 | **A file for the person** (N3) and Save on each of a message's files (V2); trust review; A-T17. Built in one pull request ([#6082](https://github.com/lushly-dev/afd/issues/6082); Loam's D275), so the save is reviewed with the strangers' names and bytes it takes | Loam's amendment |
| Loam N5 | **A surface store** (N5), Loam's pull request; the app then moves the stories' cursor to it | Loam's amendment; not blocking |

**Order.** F7a, F7b, then F7c. With Q1 to Q4 answered as recommended, the engine pull requests
(F7d, F7f, F7h, F7j, F7l) can run beside the app pull requests (F7e, F7g, F7i, F7k, F7m), each app
pull request after the engine pull request it needs. Under
Q2 (a), F7l, Loam N1 and F7m are not built.

## 14. Tests

| # | Test | Passes when |
| --- | --- | --- |
| A-T1 | Grant and exposure | `plugin.test.ts`: every command of the app's `[[calls]]` has an entry in `loam-plugin.toml`, in `mount/loam-app.toml`'s tools (`mail-message-render` is not there) and in the README's hand entry (read by the test from now on), with `expose.apps`; every read but `mail-message-render` and `mail-replyset-part-preview` also has `agent` and `palette`; `mail-message-render`, `mail-replyset-part-preview`, `mail-replyset-part-send` and the other changes 5.2 names have `apps` alone except `mail-outbound-settle`, which also sets `agent = false`; the grant names no terminal-only command, no composer's command and no agent's proposal; the app declares no command |
| A-T2 | Content as text | Each view, fed results whose labelled parts hold markup, script, an `href`, control characters, direction marks and default-ignorable characters, renders no element or attribute from them, shows the invisible ones as escapes in one-line values, shows each sender's address beside its name (in V1's rows and V3's hits too, from E6, F7b), and shows a link's target and host with a mark when `mismatched` |
| A-T3 | No token | P5-A9's sixth test widened to every view: no approval token or bearer in the page, its storage (`localStorage` included), the app's log or the engine's log after each held call |
| A-T4 | One call per account | A choice spanning two accounts, by ids, by threads and by "all of these", makes one call per account, each with its own selection and `expectedCount`; no call spans accounts |
| A-T5 | Over a limit | On the desktop suite against the real engine (F7e): the person's change over the agent limit returns `proposed`; Approve raises one confirmation with `mail-operation-show`'s preview; the person's confirm runs it once; a decline leaves it waiting; an undo over the limit follows the same path. F7c drives the same path with a scripted client (`app/test/changes.test.ts`, `changes-overlap.test.ts`) |
| A-T6 | Undo, cancel and resume | A change's Undo puts each message back, as the engine's 9.3 reports, for every operation the action made; V7 offers Resume for a stopped operation, Undo for a done one not undone, nothing while an undo waits; a second Undo is refused and shown in section 8's words; with a scripted client, a change that outlasts its call shows its progress, is cancelled after the batch in hand and resumed to its end |
| A-T7 | Held calls from the app | For each held command of 5.3: one confirmation in the slot for the active app's gesture, with its preview; a confirm acts once, a decline not at all; an inactive app's call waits in the inbox and its outcome reaches the view by `confirmation-get` with `details.notification` and by its event; a target changed after the view's read is shown again and nothing acts; a `new` recipient is marked in the view; `MOUNT_UNREACHABLE` on a send offers no Retry |
| A-T8 | Errors | Each code of section 8 gives its words and its action, the fallback included, and no engine suggestion is shown |
| A-T9 | Updates | A change made through Loam by the copilot refreshes an open list through `eventsChanged`; mail brought by sync appears on focus and within 60 seconds while visible; `EVENT_CURSOR_EXPIRED` leads to a full read; a snoozed or archived thread leaves the merged inbox |
| A-T10 | View state | No Loam store is used; the stories' cursor is the only value the app writes to `localStorage`, under one key named for the instance, and holds no content; a store that throws or is empty resets "since you last looked" to now without an error; a `reset: true` from `mail-story-changes` rereads `mail-story-list`; a reload reopens the route's view from the engine |
| A-T11 | Reply sets at the ceiling | A set the preview refuses or the shell cannot show is refused in the view before Send, with the way forward of Q4's answer; a set within it sends once on confirm; the app's every send names `replies` |
| A-T12 | The content frame | Loam's test of N1: a message with script, event handlers, forms, remote images, style sheets and links runs nothing, requests nothing and navigates nowhere; the app's test shows a message's HTML only in it, and the visible text when E5 gives `html: null` |
| A-T13 | HTML for the app only | `mail-message-render` from an agent's token is `FORBIDDEN` (job 3); the copilot's tool list on the desktop lacks it, and Loam refuses it to an agent once Mail is trusted too; the app reads it whole |
| A-T14 | Sender decisions | Under Q1 (c): a decision from the app raises one confirmation with `mail-sender-screen-batch-show`'s preview; the bound fits the shell's ceiling at its limit and one more is refused; the copilot's tool list lacks the batch; `mail-sender-screen` at the terminal is unchanged; under (a): the app offers only a suggestion |
| A-T15 | Settling an unknown send | With the scripted SMTP server dropping after the hand-over: the send is `SEND_OUTCOME_UNKNOWN` and shows in V1; "it went" closes it; "it did not go" reopens the draft at a new revision, whose send raises a new confirmation; an unsubscribe of unknown outcome marked `sent` or `failed` reopens nothing, and the next unsubscribe asks again; an agent's token is `FORBIDDEN` |
| A-T17 | A file saved | `saving.test.ts`: the file is read whole, window by window, a window out of its place is refused, files go one at a time, and Stop and leaving end one. On the desktop suite, against the real engine: a stranger's file of 2 MB, held in parts and named for another folder, is saved by the person's click with the same bytes, under a plain name, marked as downloaded |
| Scenarios | Section 3's twelve files, in `scenarios/app/` | Each passes against `loam-mail serve` on `mail-f-base`, through `scripts/run-scenarios.mjs` in `loam-plugins.yml`: jobs 7, 10 and 12 (`slice`) from F7a, and each other from the pull request its tag names. Until then they are checked, not run, with the three checks of 3.2, whose output goes in each pull request's test plan |

## Questions for the owner

### Q1. Sender decisions in the app

Plugin Q3 kept them at the terminal until after Loam's milestone A, which was reached on
2026-11-26. Today the app can only suggest a decision, and the person accepts it at the terminal.

- **(a) Keep them at the terminal.**
  - Tradeoff: screening, the most frequent decision, needs a terminal, so Loam is not the
    person's only mail client (phase 5's job 9).
  - Cost: none.
- **(b) Release `mail-sender-accept`.** The app suggests (as Loam's token), then calls accept,
  which Loam confirms with `mail-sender-show`'s preview.
  - Tradeoff: one confirmation per sender; a queue of 40 senders is 40 confirmations. A caller
    holds at most 20 suggestions at once.
  - Cost: a digest on the suggestion's preview; an amendment of phase 5's 7.2 list.
- **(c) A new `mail-sender-screen-batch` for a batch of decisions (recommended).** One confirmation
  shows each sender in the batch with its decision and what changes (E3). `mail-sender-screen`
  stays the terminal's, unchanged.
  - Tradeoff: one more released command; a batch is bounded by what the shell shows.
  - Cost: E3 and its trust review (F7f); an amendment of phase 5's 7.2 list (N2).

**Recommendation:** (c). Every decision stays the person's and is shown first, as for the four,
a session of many decisions takes a few confirmations, and the batch is exposed to the app alone.
**Confidence:** medium.

**Answer (the owner, 2026-11-30):** (c), the batch command with one confirmation per batch;
`mail-sender-screen` stays as it is at the terminal.

### Q2. A message's HTML

Over the mount the app gets a message's visible text only. Newsletters and receipts read poorly as
text.

- **(a) Text only.**
  - Tradeoff: much bulk mail is hard to read in Loam; the person opens it elsewhere.
  - Cost: none.
- **(b) The cleaned HTML in a Loam content frame (recommended),** built last (F7l, Loam N1, F7m).
  - Tradeoff: a second rendering path to keep safe; Loam's kit gains a frame for untrusted HTML,
    with its size and style policy to decide.
  - Cost: E5 and its trust review; N1, a Loam amendment and pull request.
- **(c) Decide in a later amendment,** after the text app is in use.
  - Tradeoff: as (a) until then.
  - Cost: none now.

**Recommendation:** (b), ordered last so the text app ships first. Phase 5's job 9 ("so that Loam
can be my only mail client") needs mail readable as its sender laid it out, and the engine already
cleans it. **Confidence:** medium.

**Answer (the owner, 2026-11-30):** (b), the cleaned HTML in a sandboxed Loam frame, built last.

### Q3. Removing what another agent proposed

From Loam the person can approve any agent's proposal, but can dismiss only what Loam's own token
proposed; anything from another agent's token is `FORBIDDEN` there and must be dismissed at the
terminal. The same holds for sender suggestions, records and proposed stories.

- **(a) Keep it.**
  - Tradeoff: the person can approve a proposal from Loam but not refuse it; it expires after seven
    days.
  - Cost: none.
- **(b) An approver may dismiss any open proposal or sender suggestion (recommended),** records and
  proposed stories unchanged (E4).
  - Tradeoff: a steered copilot could dismiss another agent's proposal if the deployer exposed the
    dismissal to it (M49 does not); nothing is lost, and the proposer can propose again.
  - Cost: E4 (F7d).
- **(c) As (b), and also withdraw any record and dismiss any proposed story.**
  - Tradeoff: a steered copilot with those exposed could withdraw a correct record, such as a
    deadline, without the person seeing it go.
  - Cost: E4 widened.

**Recommendation:** (b). What waits for the person should be decidable both ways where it is shown;
records and stories shape views rather than wait for a decision, so their removal stays with their
proposer. **Confidence:** medium.

**Answer (the owner, 2026-11-30):** (b), an approver may dismiss any open proposal or sender
suggestion.

### Q4. Reply sets larger than Loam can confirm

Loam's confirmation shows a set's send while it has at most 17 replies to send (D175). A larger set
(the engine allows 50) can be sent only at the terminal.

- **(a) The app splits:** it creates sets of at most 17 from a story.
  - Tradeoff: the person answers the same questions once per set; the audit is split.
  - Cost: in F7k.
- **(b) Send part of a set (recommended):** a part send and its preview take the replies to send now
  (E2); the person sends a large set in confirmations of at most 15 named replies.
  - Tradeoff: one set's send becomes several approvals; the set is `partial` between them, which the
    engine already handles.
  - Cost: E2 and its trust review (F7j).
- **(c) Leave it at the terminal.**
  - Tradeoff: a large set needs a terminal, so Loam is not the person's only mail client.
  - Cost: none.

**Recommendation:** (b). The set keeps one set of answers and one audit, every reply sent was
shown whole, and callers that send the whole set are unchanged. **Confidence:** medium.

**Answer (the owner, 2026-11-30):** (b), send part of a set.

### Q5. The jobs and their order

Section 3's twelve jobs are ranked: decide a proposal; send only what I saw; read a stranger's mail
safely; change and undo; clear the screening queue; deal with a stream; find a message; snooze;
answer many at once; know what needs me; remove an agent's claim; no agent approves for me.

- **Recommendation:** keep them and the ranking. The first three guard what leaves the machine and
  what runs; the plan builds reading and changing first (F7a to F7c) because every other view is
  reached from them.
- The confirmed ranking decides what is built after F7c.

**Confidence:** medium.

**Answer (the owner, 2026-11-30):** keep the twelve jobs and their ranking.
