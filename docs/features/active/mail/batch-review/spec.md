# Mail step F9: a kit component for reviewing a batch (L4)

The specification of Mail's plan step F9 ([#4076](https://github.com/lushly-dev/afd/issues/4076)):
`loam-batch-review`, a Loam kit element for reviewing a batch of proposed changes. It shows the
content the items share once and what differs in each, takes one approval for the batch, and
sends the batch in parts that Loam's confirmation can show whole. Mail's reply sets (V9) are its
first user and a deck's slide changes its second. Nothing is built in this step. The owner reviews
this specification before any build. Read Mail's [status](../STATUS.md) first.

## Status

- **State:** approved 2026-12-09 and merged in [#4722](https://github.com/lushly-dev/afd/pull/4722);
  drafted 2026-12-08 and revised the same day after two independent reviews (36 findings, recorded
  with `scripts/findings.mjs`). The owner's direction of 2026-12-08: "design the kit's batch-review
  component around reply sets, sending in batches per Q1(c)". All
  [questions for the owner](#questions-for-the-owner) are decided.
- **Decided, 2026-12-08: Q3.** The owner accepts the reload gap until
  [#4358](https://github.com/lushly-dev/afd/issues/4358) is fixed: a part planned differently after a
  reload can miss its waiting question's warning, and Mail's engine still refuses a wrong send.
- **Decided, 2026-12-09: Q1, Q2, Q4 to Q7.** The owner confirmed all remaining recommendations:
  (a) for Q1, Q2, Q4, Q6 and Q7; accept for Q5 (decks check the contract only; confirmation groups
  noted in Loam's STATUS as a follow-up).
- **Issue:** [#4076](https://github.com/lushly-dev/afd/issues/4076), under epic
  [#3473](https://github.com/lushly-dev/afd/issues/3473). This is the proposal's
  [L4](../mail.proposal.md), assigned to the Mail feature with its reply sets by the owner on
  2026-12-04 ([#3572](https://github.com/lushly-dev/afd/issues/3572)).
- **Written against** `main` at `99021105c`.
- **Where it lives, and why.** It is in Mail's feature folder, beside the proposal that defines L4,
  and its job files are in [`scenarios/`](scenarios/), beside it. The component is Loam's
  (`packages/chrome` and the SDK's kit list), but the step is Mail's. A Loam phase specification
  does not fit, because Loam's phases are a closed sequence and none is open for kit additions. Mail's
  plugin documents (`endpoints/loam/plugins/mail/docs/`) do not fit either: they specify the mail
  plugin, and a scenario file there triggers `loam-plugins.yml`'s engine suites
  (`pnpm verify --list`), which job files for a component nobody has built yet should not do. When
  the component is built, its rules move to their own homes: the design line goes to Loam's
  `design.md`, the element joins the kit list in the SDK and in phase 7's 4.2, and the scenarios
  move beside the code that runs them, as `jobs-first.md` asks.
- **Read for this document:** `AGENTS.md`; the `afd` skill and its `jobs-first.md`; the
  `loam-design` and `loam-sdk` skills; the Mail proposal's L3 and L4 rows; Mail's STATUS (F7f, F7g,
  F7j, F7k, F9); Mail's [app amendment](../../../../../endpoints/loam/plugins/mail/docs/app.amendment.md)
  (5.3, including the copy rule, section 6, 13 and Q1 and Q4); the plugin specification's 6 (two
  ceilings); D41, D144, D146, D175 and D180 in Loam's [decisions](../../../../../endpoints/loam/docs/decisions.md); Loam's
  phase 5 specification (9.5 confirmation groups, Q-B5, the L4 row in its needs table and the
  review's deferral of group answers "until L4's batch review is safe at 30 items"); and phase 7's
  4.2 (the worker kit).
- **Verified in the repository on 2026-12-08:**
  - **Mail's app.** V9's sending in `app/src/replysets.ts`: `chooseNext` takes `most` from
    `mostNamedReplies`. Its markup is `sendingTemplate` in `views-replysets.ts`. The ceiling
    arithmetic is `ceiling.ts`: 11 values, 12 per named reply and 1 per reply already sent. The
    dated-reads contract is at the top of `replyset-sending.ts` (its item 2: the newest read wins
    by revision, then by when it began, within one copy), the shapes of Mail's reads in
    `replyset-data.ts` (`PartPreview`), and the copy rule's `CopySaid` in `replyset-said.ts`.
    `previewAgrees` in `replyset-checks.ts` checks a preview's replies, its sending account and its
    `alreadySent` against Mail's read (F7k findings 239 and 250). The content text rule is
    `text.ts`. The app depends on `@lushly-dev/loam-sdk` and not on `@lushly-dev/loam-chrome`.
  - **Mail's engine.** A part is refused before any hold, by the same checks for
    `mail-replyset-part-preview` and `mail-replyset-part-send`: `named_replies` in
    `engine/src/replysets.rs` refuses a reply named twice (`INVALID_INPUT`), and `unsendable` in
    `engine/src/replysets_send.rs` refuses another revision or copy with `PREVIEW_CHANGED`, a reply
    that is not unsent with `INVALID_INPUT`, and a set whose state is `unknown` with
    `SEND_OUTCOME_UNKNOWN` until it is settled. Its `PREVIEW_TOO_LARGE` (`details.replies`) checks
    only the caller's output budget (`SHOW_BUDGET`) and the 3.5 MiB MCP reply cap (`preview_fits`
    in `replysets.rs`). It does not count Loam's 200 values or 64 KiB on a reply set's part: the
    `SHELL_*` constants there only state the arithmetic, and only `screen_batch.rs` checks them.
    The engine's own header says why: a larger set "stays readable whole … and sendable at the
    terminal, and Loam fails closed on it". `tests/f7j_part_preview_shows_only_named.rs` reaches
    `PREVIEW_TOO_LARGE` only with an output budget of 16 bytes. A provider failure partway through
    a part ends it with some replies sent, one `failed` and the rest unsent, raises the revision and
    says `sent`, `failedReply` and `remaining` in its details. `mail-replyset-show` says an unsent
    reply's state as `open` (`display_str`), and `differs` is one boolean per reply: whether its
    text differs from the shared text (plugin 9.4).
  - **Loam's kernel.**
    - `PREVIEW_VALUES_MAX` (200) and `PREVIEW_MAX_BYTES` (64 KiB): past either, the kernel asks
      nothing and refuses with `MOUNT_APPROVAL_UNAVAILABLE`
      (`kernel/src/late/mounted-approvals.ts`). The same code is its refusal when the preview read
      itself fails. Exactly 200 values and exactly 65,536 bytes fit.
    - The slot is used for a call from an active app or the shell, never for an agent actor. Any
      other call goes to the inbox with `CONFIRMATION_PENDING` (`details.notification`, `expiresAt`)
      (`settings/confirmations.ts`, `const slot`).
    - A call on the same key (the call and its input) while an inbox question for it lives is
      answered with that question as `CONFIRMATION_PENDING`, and raises none.
    - An inbox question lives for `CONFIRMATION_TTL_MS` (10 minutes), with `PENDING_LIMIT` (5) per
      caller. After a decline in the slot, a call on the same key is refused without asking
      (`CONFIRMATION_DECLINED`) for `DECLINE_WINDOW_MS`, 60 seconds from the answer; after a decline
      in the inbox, until that question's own `expiresAt`, up to 10 minutes after it was raised. At most
      `SLOT_KEPT` (20) live slot declines per person and app are kept before `RATE_LIMITED`
      (`settings/confirmation-parts.ts`).
    - The slot's refusals `OVERLAY_MODAL_BUSY` and `RATE_LIMITED` are retryable, and
      `CONFIRMATION_EXPIRED` asks for a new question.
    - The instance hold is one confirmation at a time, for at most 60 seconds (`HOLD_MS`,
      `apps/mounted-release.ts`).
    - `confirmation-group-act` takes 1 to 20 ids and refuses any approval-held, previewed,
      destructive or tainted item (`settings/confirmation-groups.ts`,
      `requiresIndividualConfirm`).
    - No command lists an app's own pending confirmations ([#4358](https://github.com/lushly-dev/afd/issues/4358)).
  - **Loam's kit.**
    - `KIT_ELEMENT_NAMES_V1` (14 names) and `WORKER_KIT_ELEMENT_NAMES_V1` (11) in
      `packages/sdk/src/index.ts`. `@lushly-dev/loam-sdk` is private and Changesets ignores
      `@lushly-dev/loam-*`.
    - `kit.define` in `packages/chrome/src/apps/kit-loader.ts` loads `loam-embed` as a chunk of its
      own. `packages/web/scripts/budget.mjs` has a row per such chunk.
    - `loam-list` (`packages/chrome/src/elements/list.ts`) is a single-selection sidebar over
      `violet-listbox`, drawn with `ref` and `repeat`. `violet-listbox` has a `multiple` mode.
    - `size.target.natural` is 28 px in the compact density (`loam_*_compact.tokens.json`).
      `pairs.ts` already holds `color.state.success.text` and `color.state.danger.text` on
      `color.surface.card`.
  - **Mail's scenario runner.** `scripts/run-scenarios.mjs` seeds every run as `mail-f-base`.
  - **Decks.** Nothing exists: no specification, command or code. Loam's STATUS records that the
    owner plans a deck app and that each new app gets its own specification.
- **Job files:** four, in [`scenarios/`](scenarios/), checked with `scripts/check-doc-scenarios.mjs`
  (section 3).

## Terms

| Term | Meaning |
| --- | --- |
| Batch | A set of proposed changes that one person reviews together: a reply set's replies, or a deck change's slides |
| Item | One change in a batch: one reply, or one slide |
| Shared content | What every item has in common, shown once: a reply set's sending account, its questions and answers and its shared text, or a deck change's instruction |
| Difference | What one item has that the shared content does not: a reply's recipient and its text where `differs`, or a slide before and after |
| Part | The items that go in one held call, and so in one Loam confirmation. Q4 (b)'s part send is one part |
| Ceiling | The most Loam's confirmation shows whole: 200 JSON values and 64 KiB of the preview (D175). Loam's kernel guards it (4.3) |
| Plan | The parts a batch's chosen items go in, made by the kit within the ceiling |
| Approval | The person's one press that starts a batch's plan. Loam's confirmation of each part is still its own (section 4.4) |
| Copy | Mail's copy rule (#4453): one set under one id and one `createdAt`. A component's copy is the app's word for that identity |

## 1. Decisions this specification proposes

They are proposals until the owner approves them. Once approved, those that bind Loam are recorded
as D-numbers in Loam's decisions log, and those that bind Mail in the app amendment.

| | Proposal | Why |
| --- | --- | --- |
| BR1 | `loam-batch-review` is a Loam kit element, native only at first: it joins `KIT_ELEMENT_NAMES_V1` by an SDK minor and loads as a chunk of its own through `kit.define`, as `loam-embed` does | Every app that shows a batch needs the same review, the same ceiling arithmetic and the same outcome wording. V9 holds all three today, and a second app would copy them. Worker views wait (Q4) |
| BR2 | The element makes no call and has no commands. It reads properties the app sets from its own reads, and fires events the app answers with its own calls | AFD's honesty check: every fact it shows comes from a command the person or an agent can call (`mail-replyset-show`, `-part-preview`, `-part-send`), and the plan can be reproduced at the command line by previewing subsets (section 4.8). The copy rule, the app's drafts and the app's check that a preview agrees with its read stay in the app |
| BR3 | A batch goes in parts, each one held call that Loam confirms on its own. Loam's kernel is the ceiling's guard: it asks nothing about a preview past it. The kit plans within that guard, from the app's cost hint and then from each preview's own measure, with the kernel's measure (BR7) | The owner's direction ("sending in batches per Q1(c)") and Q4 (b). D146 and D180 keep every approval-held call individual, so one Loam question per part is the most Loam allows today (Q1). Mail's engine does not count the ceiling's values or bytes (section Status), so the kit's measure is what keeps the person from meeting the kernel's refusal; whether Mail should also check them is Q7 |
| BR4 | One press approves the batch. The kit then asks Loam for each part in turn while the app is active, and pauses before any part whose items or shared content differ from what the person reviewed | One approval for the batch is what L4 asks. The person still confirms each part in the slot, and an approval never covers content the person did not see (section 4.4, Q2) |
| BR5 | The kit holds nothing across a reload. A reopened review is planned again from the app's newest read: what went is shown as gone and is never sent twice | Mail's engine is the guard: a part goes only at the revision and copy it previewed, and a reply sent is never unsent. A native surface has no store (N5). A part planned again with the same input finds a question still waiting; any other waiting question stays unknown, since no app can list the questions it raised (#4358, 4.6, Q3) |
| BR6 | The kit keeps the copy rule for what it holds: its selection, plan, previews and part outcomes are each recorded with the copy they describe, and showing a copy lets go of what is recorded with another. Reads are ordered only within a copy, by revision and then by when they began | The copy rule (app amendment 5.3, #4453) already holds V9 to this. Moving the state into the kit moves the rule with it (4.7, section 7) |
| BR7 | The SDK exports Loam's preview measure (`PREVIEW_LIMITS_V1`, `measurePreview`) from one module the kernel's `mounted-approvals.ts` also imports, and the kernel's ceiling refusal carries its measure in `details` | `ceiling.ts` copies the kernel's constants and walk today. With one source, the kit and the kernel cannot disagree about whether a part fits, and the kit can tell the kernel's ceiling refusal from a failed preview read without reading its words |

## 2. What exists

**V9** (F7k, landed in #4498; its follow-up for a set made anew in #4689) reviews a reply set inside
Mail's app. It shows the questions and answers and the shared text once, then every reply with its
recipient, subject, text, `differs`, writer and inputs. The person chooses unsent, written replies,
or "the next N", where N comes from `mostNamedReplies`. V9 then reads `mail-replyset-part-preview`
for exactly those, checks it against its read (`previewAgrees`), measures it against the ceiling
and refuses Send in words past it. Send calls the held `mail-replyset-part-send` with the revision,
`createdAt` and replies previewed, and Loam asks the person once. A larger set takes one such round
per part: the person chooses again, checks again and presses Send again. Every delivery fact is
dated by Mail's read, and the copy rule binds each piece of state to one copy.

**Sender decisions in a batch** (F7f, F7g, Q1 (c)) are the other batch path. `mail-sender-screen-batch`
takes up to 19 decisions with one confirmation per batch. Their bound is fixed by the engine, which
checks the ceiling itself (`screen_batch.rs`), so they need no plan. They can adopt the kit's review
later (section 7, last paragraph), but F9 does not require it.

**Loam** confirms each held call on its own. An active app's call is asked in the slot with the
preview's data, the instance is held, the preview is read again under the hold, and the call is
sent only if its digest is unchanged. A call from an app that is not active waits in the person's
inbox. Confirmation groups (phase 5's 9.5, "approval of a plan" in D41's words) let a person answer
up to 20 of the copilot's untainted policy asks at once, but never an approval-held or previewed
call (D146, D180). Phase 5 lists L4 as "Not decided" and deferred group answers until "L4's batch
review" is safe at 30 items.

**The kit** is 14 elements that a native app loads with `kit.define`. Eleven of them are Violet's,
and those eleven are also the only ones a worker view may draw.

## 3. Jobs and scenarios

The jobs, ranked by what the component exists for. Each is a file in [`scenarios/`](scenarios/).
The first three run against Mail's engine from F9b. The fourth is a draft for the second user and
is never run by F9.

| | Job | Who | File | Tags |
| --- | --- | --- | --- | --- |
| B1 | Review many replies once and send them in parts Loam can show | The person | [`review-a-batch-in-sends`](../../../../../endpoints/loam/plugins/mail/docs/scenarios/app/review-a-batch-in-sends.scenario.yaml) | `f9` |
| B2 | An agent proposes a batch that only I can send | An agent, then the person | [`agent-proposes-a-batch`](../../../../../endpoints/loam/plugins/mail/docs/scenarios/app/agent-proposes-a-batch.scenario.yaml) | `f9` |
| B3 | Send the rest of a batch after a break | The person | [`send-the-rest-after-a-break`](../../../../../endpoints/loam/plugins/mail/docs/scenarios/app/send-the-rest-after-a-break.scenario.yaml) | `f9` |
| B4 | Review an agent's changes to many slides at once | The person | [`review-slide-changes`](scenarios/review-slide-changes.scenario.yaml) | `f9-second-user`, `draft` |

The jobs the kit must refuse are in these files too: a reply named twice or already sent (B1, B3),
a part asked after the set changed under the review (B1, B3), a send asked on another copy (B3), and
an agent's send (B2). A part past the ceiling is refused by Loam's kernel, not by Mail's engine, so
the scenarios show only that Mail previews it (B1, B3) and the kit's tests show the refusal.

**What writing them changed.**

- B3 showed that a part's ceiling shrinks as replies go. Each recipient already sent to is one more
  value in the preview's `alreadySent`, so with 15 sent, 15 more is 206 values and only 14 fit. A
  plan made once at the start would fail on its second part, so the kit plans each part again from
  the newest read (4.3). Forty replies go as 15, 14 and 11.
- B1 was first written expecting Mail's engine to refuse sixteen replies with `PREVIEW_TOO_LARGE`.
  The review found that the engine checks only the output budget and the 3.5 MiB cap, so Loam's
  kernel is the ceiling's guard and the kit's measure plans within it (4.3). Whether Mail should
  check the ceiling too is O7 and Q7.
- B4 needed an item's state before and after, its order, and a change that is applied and can be
  undone rather than sent. These became `before`, `order` and `verbs`/`irreversible` in the
  contract (4.1).

**Walked by the author, not yet by a fresh reader.** After the review, the jobs were walked once
against sections 4 and 5, in the three seats `jobs-first.md` names, by their author (this step's
design agent). A walk by the author is not the walk `jobs-first.md` asks for, which needs readers
who did not write the paths. The owner's review is that fresh reader. Q6 asks whether the owner
also wants fresh agents to walk the seats before F9a. The author's walk changed three things:

- **The person's seat.** Editing a reply and Cancel this send had no step in any job, and "Stop
  after this send" was a button with no behaviour. B1 gains an edit that moves the set and the
  refusal of the part previewed before it; B3 gains Cancel this send and the refusal of the send
  it cancels; 4.4 defines Stop after this send.
- **The job list.** The owner's request in the owner's words ("around reply sets, sending in batches")
  matches B1 to B3. Settling an unknown outcome is part of B3's "so that", but no seed holds an
  unknown reply, so it is named among what a scenario cannot show.
- **The calling agent.** An agent working through Loam learns the ceiling only from the kernel's
  refusal, or from the arithmetic in Mail's plugin specification (6). A command that answers
  "does this part fit" is O4 (b); it is declined for F9, since the kit plans for the person and an
  agent cannot send.

**What a scenario cannot show:**

- the review drawn once with what differs, a decline and its window, a pause, a part that partly
  sent, an unknown outcome, the slot's retryable refusals, Stop after this send, or a change that
  stops the plan (F9a's unit and browser tests);
- Loam's kernel refusing a part past the ceiling (`MOUNT_APPROVAL_UNAVAILABLE`): the scenarios run
  against Mail's engine, which does not check it (F9a's units at 200 and 201 values and at 65,536
  and 65,537 bytes, and A-T16);
- the person's confirmations, one per part (A-T16, the desktop suite);
- a question still waiting in the inbox after a reload (4.6, #4358);
- settling an unknown send, which is Mail's Inbox page and no seed sets up;
- that no event of the kit reaches an agent.

## 4. The component's contract

### 4.1 Data

The app sets `batch` from its newest accepted read, and four smaller properties beside it. Every
value is JSON, so the same shapes can later cross to a worker view (Q4).

```ts
interface BatchV1 {
  /** The app's id for the batch (Mail: the set's id). */
  batch: string;
  /** The copy it is (Mail: the set's `createdAt`, a number), passed back unchanged in every event. */
  copy: string | number;
  /** The version the read shows, compared only within one copy. */
  revision: number;
  /** When the read shown began (ms since the epoch, the page's clock): every state is said "as of" it. */
  readAt: number;
  /** The app's words: Mail { act: "Send", done: "Sent", item: "reply", items: "replies" }. */
  verbs: { act: string; done: string; item: string; items: string };
  /** True when a done item can never be undone (Mail's send); false for a deck's apply. */
  irreversible: boolean;
  /** Shown once, in order. */
  shared: FieldV1[];
  items: ItemV1[];
  /**
   * How a part's preview grows, for planning, and where its items are in a preview's `raw`: a JSON
   * Pointer to the array holding one entry per item named, in the order named. Null when the app's
   * call is not held (one part).
   */
  ceiling: { head: number; perItem: number; perDone: number; entries: string } | null;
}

interface FieldV1 {
  key: string;
  label: string;            // the app's words, e.g. "Your shared text"
  text: string;             // already put through the app's content rule (Mail's section 6)
  lines: 'one' | 'body';
  /** Where it came from, said beside it: "from mail", "from the agent", "yours". */
  source: string;
}

interface ItemV1 {
  id: number | string;
  order: number;
  title: FieldV1;            // Mail: the recipient; a deck: the slide's title
  state: 'unwritten' | 'ready' | 'sending' | 'done' | 'failed' | 'unknown';
  /** Whether it may join a part now, and if not, why, in the app's words. */
  choosable: boolean;
  why?: string;
  differs: boolean;
  /** The item's own fields; with `differs`, `compareTo` names the shared field the kit marks against. */
  fields: FieldV1[];
  compareTo?: string;
  /** A deck's slide as it is now, beside `fields` as it would be. */
  before?: FieldV1[];
  /** Who wrote it, said beside it (Mail's `author`). */
  writer?: string;
  /** A caution about this item in the app's words, shown on its row (Mail: `replyToDiffers`). */
  warning?: string;
  /** Facts the person may check, shown in the detail pane (Mail: the reply's inputs). */
  facts?: FieldV1[];
}

/** The app's dated words for an outcome or a refusal. */
interface NoticeV1 { text: string; tone: 'info' | 'warning' | 'danger'; at: number }
```

V9 fills `batch` from `mail-replyset-show` as follows. `batch` is the set's id and `copy` its
`createdAt`. `shared` holds the sending account ("From", the set's account address), the questions
with their answers, then the shared text. Each reply's `title` is its recipient, its `fields` are
its subject and text, its `compareTo` is the shared text, its `warning` says when its reply-to
address differs, and its `facts` are its inputs. `state` maps Mail's `open` to `unwritten` or
`ready` according to whether the reply is written, `sent` to `done`, and `failed`, `sending` and
`unknown` to themselves. `ceiling` is `{ head: 11, perItem: 12, perDone: 1, entries:
"/replyset/replies" }`. Every state is said "as of" `readAt` except `done` when `irreversible` is
true, since Mail never moves a reply out of `sent` and V9 says "Sent" undated. A deck's applied
slide can be undone, so its `done` is dated too.

The app also sets:

- **`loading`**, true while the first read is under way and nothing is shown yet.
- **`staleAt`**, the time the app's last read failed, or null. The kit says "Couldn't refresh at
  10:43" beside the dated facts, which stay as they were.
- **`blocked`**, why the act press cannot be used now, in the app's words, or null. The press stays
  focusable as `aria-disabled` with that reason, and a running plan pauses before its next part.
  V9 sets it while its editor holds unsaved changes ("Save or discard your changes first"), while
  writing begun on an earlier copy is shown, and while the set's state is `unknown` ("Settle the
  reply whose outcome is unknown first").
- **`previews`**, one per part: `{ part, ids, copy, revision, readAt, raw, items }`. `raw` is the
  preview's data exactly as Loam will measure it. `items` is the app's normalization, the same
  `FieldV1` shapes as `batch`, which the kit draws as what Loam will show. The app sets
  `{ part, ids, copy, refused: NoticeV1, kind: 'changed' | 'refused' }` instead when its preview
  command refuses, or when the preview does not agree with its read (Mail's `previewAgrees`, 4.3),
  which is `changed`.
- **`outcomes`**, one per part, a newer one for a part replacing the older:
  `{ part, copy, ids, revision, at, kind, notice, notification?, expiresAt? }`. `copy` is the copy
  the outcome describes: the copy asked of, or, when Mail's refusal names a set made anew under the
  id (`details.createdAt`), that copy. `revision` is the revision the part was asked at. `at` is
  when the app's call answered. `kind` is one of 4.5's rows. `notice` keeps Mail's attribution of
  who gave a code (`replyset-codes.ts`). A `waiting` outcome carries Loam's `notification` and
  `expiresAt`, and the kit lets it go by itself when a `batch` of the same copy shows a revision
  past `revision`, another copy is shown, or `expiresAt` passes (V9's contract, item 5); the app may
  also replace it.

### 4.2 Events

Each event is a `CustomEvent` whose `detail` is JSON. No event is fired except by the person's own
press, or by the kit's plan stepping on after a part the person confirmed.

| Event | `detail` | The app answers with | Job |
| --- | --- | --- | --- |
| `batch-review-choose` | `{ copy, ids }` | Nothing: what is chosen is the kit's view state | B1, B3 |
| `batch-review-preview` | `{ copy, revision, part, ids }` | Its preview command (`mail-replyset-part-preview`), its own agreement check, then `previews` | B1, B3, B4 |
| `batch-review-act` | `{ copy, revision, part, ids }` | Its held command (`mail-replyset-part-send`), then `outcomes`, then a read, then `batch` | B1, B3 |
| `batch-review-recheck` | `{ copy }` | A read, then `batch` | B3 |
| `batch-review-withdraw` | `{ copy, part, notification? }` | Mail: Cancel this send (5.3, 6). Other apps: `confirmation-withdraw` | B3 |
| `batch-review-edit` | `{ copy, id }` | Its own editor for that item (V9's reply editor) | B1, B2 |
| `batch-review-settle` | `{ copy, id }` | Its own way to settle an unknown outcome (Mail: the Inbox page) | B3 (not shown by a scenario) |

### 4.3 Parts within the ceiling

**The guard and the plan.** Loam's kernel is the ceiling's guard. Before it asks, it reads the held
call's preview and, past 200 values or 64 KiB, asks nothing and refuses with
`MOUNT_APPROVAL_UNAVAILABLE`. Mail's engine does not check those limits on a reply set's part: its
`PREVIEW_TOO_LARGE` is the caller's output budget and the 3.5 MiB MCP cap, and a terminal can
preview and send a part larger than the shell shows (the engine's header keeps a larger *set*
sendable at the terminal through `mail-replyset-send`; it says nothing of parts). The kit measures each preview with
the kernel's own measure (BR7) so that the person never meets the kernel's refusal; it adds no
guarantee the kernel does not already give. Whether Mail's part preview and part send should check
the limits too is O7 and Q7.

The owner's answers apply here as follows: Q4 (b) of 2026-11-30 sends a reply set in parts, and the
owner's direction of 2026-12-08 sends them "in batches per Q1(c)", one confirmation per batch at the
size that fits the ceiling. For a reply set, the kit plans the chosen items into the fewest parts
that each fit:

1. **Plan from the hint.** With `d` items done, at most `⌊(200 − head − perDone·d) / perItem⌋` go in
   one part, and never fewer than one or more than the chosen items left. For Mail that is 15 with
   none sent, 14 with 15 sent, 13 with 29 sent and 12 with 42 sent. The kit fills parts in the
   items' `order`. Only the next part is planned for sending: the parts after it are shown as an
   estimate ("about 3 sends"), because each send changes `d`.
2. **Measure the preview.** Before a part can be sent, the kit fires `batch-review-preview` and
   measures the `raw` that comes back with `measurePreview` (BR7), as the kernel will. If it does
   not fit, the kit sizes the part from that same measure rather than guessing: it measures each
   entry of the array `ceiling.entries` names and the rest of the preview, and takes the longest
   run of the part's items, in order, whose preview would fit both limits. The entries' values and
   canonical bytes add exactly; the rest is taken as measured. It previews that shorter part once
   and measures it again. Should that still not fit (the rest of a preview can change size, as a
   count's digits do), it sizes again from the newer measure. It reads at most three previews for a
   part, then stops and says why. A single item that does not fit alone is said as V9 says it today
   ("Shorten it or your shared text") and leaves the plan. The kernel refuses only past a limit, so
   a preview of exactly 200 values and 65,536 bytes fits, and the kit plans to the same edge.
3. **Agree with the review.** The kit accepts a preview only when it names exactly the part's ids,
   in order, at the copy and revision the kit asked for, and the newest `batch` is still of that
   copy and revision. Whether the preview's content agrees with the read is the app's check, made
   before it sets `previews`, because only the app knows what its preview's fields mean. For Mail
   that is `previewAgrees`, which stays in Mail: each reply's recipient, subject and text, the
   sending account (`from`), and every recipient in `alreadySent` being one a reply the read shows
   sent goes to (F7k findings 239 and 250). When it fails, the app sets the preview `refused` with
   `kind: 'changed'`.
4. **No ceiling.** With `ceiling: null` (a deck's apply, which Loam does not hold), the whole choice
   is one part and nothing is measured.

### 4.4 One approval, and Loam's confirmation of each part

The person reviews the batch and presses one primary button, "Send 38 replies" (the app's verb and
count), labelled with the estimate: "in about 3 sends; Loam asks you to confirm each". From that
press, the kit:

1. takes the **approval digest**: a SHA-256 of the canonical JSON of `shared`, and for each chosen
   item a SHA-256 of the canonical JSON of its `id`, `order`, `title`, `fields`, `before` and
   `writer`, kept as a map from id. In Mail, `shared` includes the sending account, so the digest
   covers who the replies are from;
2. previews part 1 (4.3), records the time it fires as the part's `firedAt` and its ids as fired,
   and fires `batch-review-act`. Loam asks the person in the slot, with that part's preview whole;
3. **between parts**, waits for two things, in either order: the part's outcome, and a `batch` of
   the same copy whose `readAt` is at or after `firedAt` and which shows every id of the part
   settled (`done`, `failed` or `unknown`; not `ready` or `sending`). A `batch` that arrives first is
   kept until the outcome comes; a `batch` that does not meet this is shown, dated, and plans
   nothing. Then:
   - on `done` with such a `batch`, it recomputes the digest from that `batch`: the shared digest,
     and the digest of each chosen item not yet fired. If any differs, or a chosen item is gone,
     it **pauses**: "This batch changed since you reviewed it. Review it again to send the rest".
     Items already fired are not compared and their states are not in the digest, so a revision
     moved by the kit's own part does not pause it. Otherwise it plans the next part from that
     `batch` (4.3, 1), previews it and, once that preview fits and agrees (4.3), fires it with no
     further press;
   - reads begun between `firedAt` and the outcome's `at` may show the part still on its way (V9's
     2-second follow-up, a `mount-mutated` read mid-send): one that shows the part settled is
     accepted as above, and one that does not is ignored, never stopping or pausing the plan;
   - on `done` with a `batch` begun at or after the outcome's `at` that still shows any of the
     part's ids `ready`, it **stops**: "Mail's read at 10:44 still shows replies of this send unsent. Check again". It
     never fires the part again;
   - if the app's read after the send fails (`staleAt` at or after the outcome's `at`), it **pauses**:
     "Couldn't refresh at 10:43. Check again to send the rest". Check again fires
     `batch-review-recheck`, and the plan goes on only from a `batch` that meets the rule above;
   - the same holds when `blocked` is set: it pauses before the next part until `blocked` clears;
4. never puts in a part an id it has fired in this plan. A fired id leaves the plan for good,
   unless a later read shows it `failed` and the person chooses it again with a new press. Mail's
   engine refuses a reply that is not unsent as well (`INVALID_INPUT`), so the two guards are
   independent;
5. **Stop after this send**, pressed while running, ends the plan after the part in flight. That
   part is not withdrawn: it is in Loam's slot or hold, and the person answers it there. Its
   outcome is shown and the kit rests in Partly done, with the press for the rest;
6. ends when no chosen item is left, or on any outcome other than `done` (4.5).

Each part is still the person's own confirmation in Loam. The approval only starts the sequence and
binds it to what was reviewed. It authorizes nothing by itself and reaches no agent. With
`irreversible: false`, the press applies the one part, and Undo is the app's.

**What the owner must decide** (Q1). Under D146 and D180 Loam never confirms an approval-held call
in a group. So for a batch larger than one part, "one approval" means one press in the app and one
confirmation per part in Loam: three for 40 replies, four for 50. Asking the person once for the
whole batch would need three changes, not one. Loam would have to confirm a group of
approval-held parts, each shown whole and each read again under its own hold before it runs, which
amends D146 and D180 and needs a trust review. The kit would have to hand Loam every part at once,
a multi-part submission, where the contract above fires each part only after the one before it is
`done`. And Mail would have to change its fencing: every part send that delivers anything raises
the set's revision (`finish_replyset_send`), so a second part previewed at the same revision as
the first is refused with `PREVIEW_CHANGED` once the first has gone. Mail would need a group send,
or fencing by each reply's state rather than the set's revision. That is a Loam step, a Mail step
and a revision of this contract.

### 4.5 Progress, partial outcomes and failure

| A part's outcome | What the kit says | What happens next |
| --- | --- | --- |
| `done` | Nothing of its own: the items' states come from the next `batch`, dated ("15 of 38 sent · as of 10:42") | The next part, as 4.4, 3 says |
| `partial` (a refusal whose details say some of the part went: Mail's provider failure with `sent`, `failedReply` and `remaining`) | The app's dated notice, with no count and no reply's outcome, as F7k's contract asks ("Mail reported at 10:43 that this send stopped at a reply it could not send"); Mail's `sent` and `remaining` count the whole set, not the part, so the kit takes no count from them | Stops. The next dated read gives each reply's state and the counts. The failed reply reads "Choose this reply to try again" and leaves the plan; the part's replies not reached stay chosen, and the press reads "Send the remaining N", N counted from that read, a new press |
| `unknown` (`SEND_OUTCOME_UNKNOWN`, for this part or an earlier attempt) | The app's info-tone notice. It never says "Not sent" | Stops. Mail refuses every part of the set until the unknown reply is settled, so the app sets `blocked`, and the unknown item is locked with Settle (`batch-review-settle`). Once a read shows it settled and `blocked` clears, the press plans the rest from that read |
| `declined` | The app's dated notice ("Loam reported at 10:43 that this send was declined. Nothing was sent") | Stops. The plan stays. Until Loam would ask again, the press is `aria-disabled` with "You declined this send at 10:43. You can send the rest from 10:44", since Loam refuses the same part again without asking: 60 seconds after `at` for a decline in the slot (Loam's decline window, which runs from its answer, never later than `at`), or the question's `expiresAt` for a decline in the inbox (see `waiting`). A read past the revision changes the part's key and ends the wait at once. Then it reads "Send the remaining 23" |
| `waiting` (the inbox: the app was not active) | "A send is waiting for your answer in Loam. It goes only if this batch hasn't changed", until `expiresAt` | Pauses. On the answer event, an expiry, or a read past the revision it was asked at, a recheck. No later part is asked while one waits, so the inbox never holds more than one of the batch's questions. A part answered in the inbox yields no `done` to the kit: once a read shows it sent, the plan ends in Partly done and the next part needs a press. A part declined in the inbox is `declined` until the question's `expiresAt` |
| `asking` (Loam already asks it in the shell) | "Answer it in Loam" | Pauses until a read shows the part's items moved, or the question goes |
| `busy` (`OVERLAY_MODAL_BUSY`, `RATE_LIMITED`, `CONFIRMATION_EXPIRED`: Loam could not ask now, or the question lapsed unanswered) | The app's dated notice ("Loam couldn't ask you at 10:43: another prompt is open. Nothing was sent") | Pauses, with Continue: the person's press previews the part again and fires it |
| `too-large` (`MOUNT_APPROVAL_UNAVAILABLE` whose `details` carry the kernel's measure, BR7) | Nothing at first | Sizes the part again from a fresh preview (4.3, 2), once. A second such refusal stops with the Invalid state's words. While the kit's measure is the kernel's, this happens only if the preview Loam read differs from the one the kit measured |
| `changed` (`PREVIEW_CHANGED`, `MOUNT_PREVIEW_CHANGED`, `MOUNT_APPROVAL_UNAVAILABLE` for a failed preview read) | "This changed since you looked" | Stops. A recheck, and the person reviews again |
| `lost` (`MOUNT_UNREACHABLE` and the rest of V9's group with no usable answer) | The app's info-tone notice. It never says "Not sent" | Stops. Items the next read shows `unknown` are locked, with Settle |
| `refused` (any other code) | The app's notice, naming who gave the code | Stops |

An item whose state the newest read shows as `failed` reads "Choose this reply to try again". It
leaves the plan until it is chosen again. A `sending` or `unknown` item is never choosable. Partial
progress always comes from the app's read, never from the kit's own count.

### 4.6 Resuming after a reload

The kit keeps nothing (BR5). A reopened review shows the newest `batch`: the items done, dated by
the read, and the rest planned again. B3 is this path.

A question for an earlier part may still wait in Loam's inbox. Loam keys a question by the call and
its input, so if the newest read plans the same part again (the same ids, at the same revision and
copy), the person's press raises nothing new: Loam answers with the live question as
`CONFIRMATION_PENDING`, with its `notification` and `expiresAt`, and the kit shows it as `waiting`,
with Withdraw. Only a question for a part planned differently (other ids, or a set that has moved)
stays unknown after a reload, because no app can list its own questions (#4358). For such a
question the kit offers no Withdraw and no warning. If the person also sends the rest, the two
cannot both go: the first that runs moves the revision, and Mail refuses the other with
`PREVIEW_CHANGED`. If #4358's listing lands (Q3), the kit gains one more input, read from it on
open, and offers Withdraw for those too.

### 4.7 Identity: the copy rule in the kit

- Everything the kit holds is recorded with the copy it describes: what is chosen, the plan,
  `previews` and the approval digest with the copy shown when they were made, and each outcome with
  its own `copy` (4.1), which for Mail's refusal naming a set made anew is that new copy.
- A `batch` of a copy lets go of everything recorded with any other copy, by comparison alone. This
  is what `CopySaid.toCopy` does in V9 today. What is recorded with the copy now shown stays: an
  outcome that a refusal recorded with the new copy is said once when that copy is shown, naming
  that the set was made anew. The kit never says "changed since you looked" of another copy.
- Within one copy, a `batch` is applied only when its revision is higher than the one shown, or the
  same with a later `readAt`, as V9's dated-reads contract orders reads (item 2). Any other is
  ignored; the app should not set one.
- The app keeps the rest of the rule: its drafts, conflicts and lost Saves, and which read wins
  across copies (the newest begun), since only the app sees when its reads began.

### 4.8 No commands of its own

Every fact the kit shows comes from the app's reads. Every effect is the app's command, after
Loam's confirmation where the command is held. An agent does the same work at the command line by
previewing subsets of the items and sending each part. The only thing the kit adds is the plan,
which is arithmetic over a read and its previews. The options considered for making the plan or the
measure commands of their own are in section 9 (O4).

## 5. Design

**Anatomy.** One `region`, named by the app's `heading` attribute ("Review 40 replies").

1. **Summary.** One `type.body` line with the counts and when they were read: "38 of 40 ready · 6
   differ from your shared text · 0 sent · as of 10:42". `Check again` (secondary) sits beside it.
2. **Shared.** An `h3` with the app's label ("Shared by every reply"), and each shared field once,
   its source beside it in `type.caption` `color.text.secondary`.
3. **Items.** A list (O3) with one row per item: a checkbox (choose), its title, the word
   "Differs" or "Same as shared text" (text, never color alone), its writer, its warning if any,
   and its state with "as of". The active item's whole content and its facts show in a detail pane
   beside the list, or below it below 640 px. Where `differs`, the detail pane marks the words that
   differ from the `compareTo` field: insertions underlined in `color.state.success.text` and
   deletions struck through in `color.state.danger.text`, on `color.surface.card`, each with a
   visually hidden "added"/"removed". The marks are not color alone, and under forced colors they
   keep their lines in `CanvasText`. Past 48 KiB, or when the difference is most of the text, it
   shows the whole text unmarked and says so. A deck's `before` shows beside `fields`, labelled
   "Now" and "After". A filter switch reads "Show only those that differ".
4. **Plan and progress.** An `h3` "How they go". Each part is one line: "Send 1 · replies 1 to 15 ·
   sent", "Send 2 · 14 replies · asking in Loam", "Then about 1 more". Progress is text, and is never
   a spinner alone. While Loam asks, the status line names the part: "Loam asks you about send 2 of
   about 3, 14 replies".
5. **Actions.** The primary button ("Send 38 replies"), then `Choose all ready` and `Clear`
   (secondary), then, while running, `Stop after this send` (4.4, 5). `Withdraw` appears only while
   a question the kit knows of waits. `Continue` appears on a pause that needs only a press.
6. **Live regions.** One `role="status"` line for progress and notices. `role="alert"` is used only
   for a stop the person must act on (`partial`, `unknown`, `lost`, `refused`).

**Keyboard and ARIA.**

- The list is one Tab stop (O3): Up and Down move the active item and Space toggles its choice.
  Home and End are supported, and so is type-ahead on the title.
- The detail pane is a `region` named by the active item's title.
- "Next that differs" and "Previous that differs" are buttons, with Alt+Down and Alt+Up on the
  list, as `aria-keyshortcuts` says.
- A row that leaves the list (sent) hands focus to its neighbour, and the polite line says why.
- Reordering keeps focus (the design record's lesson on `insertBefore`).
- The primary button stays focusable as `aria-disabled` with its reason when nothing is choosable,
  while `blocked` is set, and during a decline's window.
- `aria-busy` is set while `loading` and cleared when the first `batch` arrives or the read fails.

**Density and volume.** A row is one line at `type.body`, `space.stack.tight` apart, with a target
of `size.target.natural` (28 px in the compact density, never below). The list and the detail pane
each scroll inside the element's own height, so a long batch never makes the page scroll past its
actions. Fifty items is the design load (the engine's most per set). A deck's 12 slides with
before and after is the second design load.

**States.**

| State | What it shows |
| --- | --- |
| Loading | `aria-busy`, "Reading…" |
| Empty | `loam-empty-state`: "Nothing to review" |
| Review | Rest state |
| Running | Part n of about m |
| Waiting | The waiting line, with Withdraw |
| Paused | Its reason and the press to continue: a change, a failed read, a busy slot or `blocked` |
| Declined | The decline's notice, and the press disabled until the window ends |
| Changed | Review again |
| Partly done | "23 of 38 sent · as of" and the press for the rest |
| Done | "All 38 sent · as of" |
| Stale | "Couldn't refresh at 10:43" beside the dated facts |
| Disabled | `opacity: 0.55` |
| Invalid | A part or an item past the ceiling, in `color.state.danger.text` with the way forward |

**Theme, motion and tokens.** Tokens only (`lint:tokens`). Light, dark, high contrast, both
densities and forced colors are designed together. The difference marks use state text on
`color.surface.card`, pairs `pairs.ts` already holds with their floors, so no pair is added. Nothing
moves but opacity and color. Under `prefers-reduced-motion` nothing animates, and progress is text.
Logical properties only.

**Its chunk.** `loam-design`'s lazy-chunk rule holds: the chunk imports nothing first paint holds
but FAST's `css`, `html`, `observable`, `attr` and `Updates`, and builds its list with the DOM API,
by id. `budget` measures it in a row of its own.

**Specimens** (in `packages/chrome/specimens/apps.specimens.ts`), each in three themes and both
densities: `batch-review-review` (40 replies, 6 differ), `-running` (part 2 of about 3, asking),
`-waiting`, `-declined`, `-changed`, `-partly-done` (one `unknown`, one `failed`), `-done`,
`-empty`, `-loading` and `-before-after` (12 slides).

## 6. Each part and event, by job

| Part or event | B1 | B2 | B3 | B4 |
| --- | --- | --- | --- | --- |
| Summary, with "as of" | ✓ | | ✓ | ✓ |
| Shared, once | ✓ | ✓ | | ✓ (the instruction) |
| Items with "Differs" and the marks | ✓ | ✓ (writer) | | ✓ (before and after) |
| Choose, `batch-review-choose` | ✓ | | ✓ | ✓ |
| Plan and progress | ✓ | | ✓ | (one part) |
| `batch-review-preview`, the ceiling (4.3) | ✓ | | ✓ | |
| One approval, `batch-review-act` (4.4) | ✓ | (the agent cannot) | ✓ | ✓ |
| Outcomes table (4.5) | ✓ | | ✓ | |
| `batch-review-recheck` | | | ✓ | |
| `batch-review-withdraw` | | | ✓ (Cancel this send) | |
| `batch-review-edit` | ✓ (an edit pauses) | ✓ | | |
| `batch-review-settle` | | | ✓ (not shown by a scenario) | |

Each part and event serves at least one job. The kit adds no command (4.8).

## 7. How V9 adopts it

**Moves into the kit (F9a), out of Mail's app (F9b):**

- **From `ceiling.ts`:** the measure (`valuesIn`, `bytesOf`, the two limits), which goes to the SDK
  (BR7); and `partPastCeiling` and `shortenOne`, which become the kit's words. `pastCeiling` for a
  draft stays in Mail with the SDK's measure.
- **From `replysets.ts`:** the chosen set, `chooseNext`, `clearChosen` and `most`; the preview's
  reading order; and the Send press.
- **From `views-replysets.ts`:** the `sendingTemplate` section ("Send replies", Choose next, Check
  what Loam will show, the preview list, Send and Check again) and the review rows' choose
  checkbox.
- **From `replyset-sending.ts` and `replyset-outcome.ts`:** the questions V9 raised and
  `WAITING_TEXT`, as the kit's `waiting` outcome (4.5).
- **From `replyset-said.ts` and `toCopy`:** the copy handling for what is chosen, the preview and
  a part's own result (4.7).
- **From `replyset-codes.ts`:** Loam's list of codes, which only Loam gives (`LOAM_CODES`), moves to
  `@lushly-dev/loam-sdk`, which both the kit and Mail's app import. Mail's app depends on the SDK
  and not on `@lushly-dev/loam-chrome` (`architecture.json`), so the list cannot live in the
  chrome. Mail keeps its own list and the attribution of codes both give.

**Stays in Mail:** the list view and its cursor; the questions, answers and editing, with every
draft, conflict and lost Save (`replyset-drafts.ts`, `replyset-unknown.ts`), which reach the kit as
`blocked`; `previewAgrees` (`replyset-checks.ts`), run before V9 sets `previews` (4.3, 3); the dated
reads and which read wins (`replyset-sending.ts`'s order and dating); the notice wording for Mail's
codes; Cancel this send; settling an unknown send; and the follow-up reads at 2, 10 and 30 seconds.

**The copy rule's interplay.** The rule stays whole, split by who holds the state. V9 decides which
read is current and sets `batch` only from it, with `copy` from `createdAt`. The kit lets go of its
own state when the copy shown changes (4.7), and V9 lets go of its own as today. A send the kit
fires names the copy and revision it previewed. V9 passes them to Mail unchanged, and Mail refuses
any other. That keeps the rule's guarantee, "a send held in Loam for one copy is refused on any
other", with no second check in the kit. Section 5.3's contract items 1 to 8 still bind V9's words,
and the kit says only what V9 hands it in `outcomes` and `batch`.

**What the person gains.** Today a 40-reply set takes three rounds of choose, check and Send. With
the kit it takes one review and one press, then three confirmations in Loam, with the parts planned
within the ceiling. Nothing is lost: each confirmation still shows its part whole.

**Sender decisions (V4, V6) may adopt it later** with `ceiling: null`, since their bound of 19
already fits. That is not part of F9.

## 8. The second user: a deck's slide changes

There is no deck app and no specification for one, so this section only checks that the contract
can serve one. B4 drafts the job with placeholder commands. The same contract carries it:

- **Shared content** is the change's instruction ("Use the new title style"). Each **item** is a
  slide, with `before` and `fields` for now and after, and `order` for its place in the deck.
- **The difference** is shown side by side. A slide's look would need an image, which the kit does
  not draw today. A deck would add a rendered thumbnail as a content reference the kit shows through
  `loam-embed`-like framing. That is the deck specification's to ask for, and it is listed in Q5.
- **No ceiling.** A deck change is the app's own command, not an approval-held mounted call, so
  `ceiling: null` makes the batch one part and Loam's autonomy policy decides whether it asks.
- **Reversible.** `irreversible: false` gives "Apply" and "Applied", and the app shows Undo after
  it.

The shell's own confirmation groups (phase 5's 9.5) are a possible third user. Their deferral was
waiting for "L4's batch review" to be safe at 30 items, and the same element could draw a group's
items with `ceiling: null`. That is Q5's second half and is not part of F9.

## 9. Options

**O1. How one approval meets Loam's confirmation** (Q1, decided: (a)).

- **(a) One Loam confirmation per part, started by one press (recommended).** This is BR3 and BR4:
  Q4 (b)'s parts, at the one confirmation per batch the owner directed on 2026-12-08.
  - Tradeoff: 40 replies take 3 confirmations and 50 take 4.
  - Cost: none in Loam.
- **(b) Loam confirms an app's parts as one group.** The slot pages through every part's preview,
  each shown whole and each read again under its own hold before it runs.
  - Tradeoff: one question per batch; reverses D146 and D180 for this case.
  - Cost: a Loam step with a trust review (the kernel's groups, the slot and the journal); a
    multi-part submission in this contract, which today fires each part after the last is `done`;
    and a Mail engine step, since a part send raises the revision and Mail would refuse every part
    previewed with it once the first has gone (4.4).
- **(c) A paged confirmation for one large held call.**
  - Tradeoff: the whole set in one call.
  - Cost: reverses D175's fixed ceiling and the kernel's check of it.

**O2. Stepping between parts** (Q2, decided: (a)).

- **(a) Step on by itself after a part the person confirmed, pausing as 4.5 says (recommended).**
  - Tradeoff: each next confirmation comes without a further press. That is the habituation D180
    guards against (D144, T1): confirmations that arrive one after another invite a person to
    confirm by rote. Mitigations: every part was reviewed in the app before the press and is bound
    by the approval digest; the status line names which part Loam is asking about; each slot shows
    its part whole; any change, failure or busy slot pauses; Stop after this send is always
    offered. What remains is a person confirming parts 2 and 3 without reading them in the slot.
- **(b) A press per part** ("Send the next 14").
  - Tradeoff: as V9 today, a press and a confirmation per part; each confirmation follows a press
    of the person's own.

**O3. The list's keyboard model.**

- **(a) One Tab stop, a multi-select list with a detail pane (recommended).**
  - Tradeoff: at 50 items, Tab does not cross 100 controls. An APG listbox cannot hold the item's
    whole text inside an option, hence the pane.
  - Cost: a list built on `violet-listbox` in its `multiple` mode, with rows built by the DOM API.
    It does not extend `loam-list`: that element is a single-selection sidebar whose selection is
    an event the shell turns into a command, and it draws with `ref` and `repeat`, which a lazy
    chunk may not import. The chunk imports nothing of `violet-listbox`: it uses the element by its
    tag name, already defined in first paint under `loam-list`'s sidebar, so the lazy-chunk rule
    holds whatever the budget says.
- **(b) A plain list of checkboxes and disclosure buttons.**
  - Tradeoff: two Tab stops per item.
  - Cost: simplest to build.

**O4. Where the plan and the measure live.**

- **(a) In the kit, with the SDK's measure (recommended).**
  - Tradeoff: no new command, and arithmetic over a read.
  - Cost: BR7's shared module.
- **(b) A shell command, `confirmation-fit { command, input }`, that reads and measures a held
  call's preview as the kernel would.**
  - Tradeoff: an agent could ask whether a part fits without sending it. It adds a read for every
  part.
  - Cost: a new kernel command.

**O5. Native only, or worker views too** (Q4, decided: (a)).

- **(a) Native first (recommended).**
  - Tradeoff: builder apps wait.
  - Cost: none now. The data is JSON (4.1), so a later SDK minor can add it to
    `WORKER_KIT_ELEMENT_NAMES_V1` once the renderer's allow-list has a JSON property type.
- **(b) Both now.**
  - Cost: that allow-list type and the renderer's checks.

**O6. A question waiting after a reload, for a part planned differently** (Q3, decided: (a)).

- **(a) Accept it for F9 and take #4358's listing after (recommended).**
  - Tradeoff: the same part planned again finds its question (4.6); for a part planned
    differently, Mail's fencing means nothing goes wrongly, and only the warning is missing.
- **(b) Build #4358's option 1 first.**
  - Cost: a Loam pull request before F9a.

**O7. Where the ceiling is guarded** (Q7, decided: (a)).

- **(a) Loam's kernel alone, the kit's measure planning within it (recommended).**
  - Tradeoff: a part past the ceiling is refused by Loam, with nothing asked, after Mail has
    answered its preview; a scenario against Mail's engine cannot show that refusal, so the kit's
    unit tests and A-T16 cover it. A terminal keeps previewing and sending a part of any size, as
    the engine's header intends.
  - Cost: none.
- **(b) Mail's part preview and part send also refuse past 200 values or 64 KiB**, with
  `PREVIEW_TOO_LARGE` and `details.replies`, as `screen_batch.rs` does for sender decisions.
  - Tradeoff: a second guard, and a refusal the scenarios and the terminal see before any hold.
    The terminal loses only parts larger than the shell shows; a whole set larger than that stays
    sendable through `mail-replyset-send`, which (b) does not touch. The limits already exist in
    Rust (`SHELL_VALUES_MAX`, `SHELL_MAX_BYTES`, checked by `screen_batch.rs`), so (b) adds a use
    of that copy, which BR7's one module cannot reach: a change to Loam's ceiling still needs a
    Mail change. A narrower form checks only the part preview, which
    keeps the terminal's send but still refuses its preview.
  - Cost: an engine change in F9b with its own trust review, and its tests.

## 10. Plan

| Step | What | Depends on |
| --- | --- | --- |
| F9 (this) | The specification and its job files | |
| F9a | **Loam: `loam-batch-review`** in `packages/chrome/src/apps/batch-review.ts`, its own chunk under `loam-design`'s lazy-chunk rule, with a row in `packages/web/scripts/budget.mjs`. The SDK's `PREVIEW_LIMITS_V1`, `measurePreview` and `LOAM_CODES`, with the kernel's `mounted-approvals.ts` importing the measure and its ceiling refusal carrying the measure in `details`. `KIT_ELEMENT_NAMES_V1` gains the element by an SDK minor (the SDK is private, so no changeset). Specimens, the design record's component line, and the browser suite | The owner's answers |
| F9b | **Mail: V9 adopts it** (section 7). The seeds `mail-f9-forty` and `mail-f9-partial`, and a seed per scenario in `scripts/run-scenarios.mjs`, which seeds every run as `mail-f-base` today (a map from job to seed, since a scenario file takes no seed field). The scenarios move to `endpoints/loam/plugins/mail/docs/scenarios/app/` under `--tag f9` in `loam-plugins.yml`. A-T16 goes into the desktop suite. With Q7 (b), the engine's check and its trust review | F9a |

## 11. Acceptance criteria

1. B1 to B3 pass against Mail's engine in `loam-plugins.yml` (`--tag f9`). B4 parses and is left
   for the deck specification.
2. With 40 written replies and none sent, one press and three slot confirmations send all 40 in
   parts of 15, 14 and 11, and each confirmation shows its part whole (A-T16).
3. Each row of 4.5 does what it says: a decline disables the press for its window, a part that
   partly sent stops with the rest still chosen, an unknown outcome stops with Send `blocked` until
   it is settled, a busy slot pauses with Continue, the kernel's ceiling refusal sizes the part again
   once, and a change, a lost answer or a question sent to the inbox stops or pauses the plan. No
   part is asked while another waits, and no reply is sent twice.
4. A batch whose shared content, or any chosen item not yet fired, changes in an `id`, `order`,
   `title`, `fields`, `before` or `writer` between parts pauses for review again. A revision moved
   only by the kit's own part does not pause it.
5. Between parts, the kit plans only from a `batch` begun at or after the part fired that shows the
   part's items settled, whether it arrives before or after `done`. A failed read, or a read that
   still shows the part's items `ready`, pauses or stops it only when it began at or after the
   outcome's `at`; one begun earlier is ignored. It never fires an id twice in a plan.
6. A `batch` of another copy drops everything the kit recorded with any other copy, and keeps an
   outcome recorded with the copy shown, said once. Within a copy, an older read, by revision and
   then by `readAt`, is ignored.
7. After a reload, the review shows what went, dated, and plans the rest from the newest read. The
   same part planned again shows the question still waiting, with Withdraw.
8. The kit and the kernel use one measure. A test holds the kernel's refusal and the kit's plan
   equal at 200 and 201 values and at 65,536 and 65,537 bytes, and the kit sizes a part from a
   preview's measure in at most three previews.
9. The design record's checklist (`design.md`), all eight items, holds. Items that need noting:
   axe in three themes, the specimens in both densities, forced colors, reduced motion, focus kept
   on reorder, and `aria-busy` cleared.
10. V9 keeps every F7k behaviour its tests pin, with the moved tests now in the kit and the
    remaining ones unchanged: `previewAgrees` (findings 239 and 250) stays in Mail and its refusal
    reaches the kit as `changed`; unsaved edits, earlier-copy writing and an unknown set reach it
    as `blocked`; `replyToDiffers` as `warning`; the inputs as `facts`. No delivery fact is said
    undated, except "Sent".

## 12. Test plan for the build

- **F9a units** (`packages/chrome`, vitest):
  - planning at 0, 15, 29 and 42 done (15, 14, 13 and 12), clamped to at least one and at most
    what is left;
  - a part sized from its preview's measure: past the values ceiling, past the byte ceiling, a
    preview whose rest changes size, three previews at most, and one item too large alone;
  - the edges: 200 values fits and 201 does not; 65,536 bytes fits and 65,537 does not;
  - each row of 4.5's outcome table, including the decline window (the press disabled until 60
    seconds after `at` for a slot decline, and until the question's `expiresAt` for an inbox
    decline, ended early by a read past the revision), `partial` (a dated notice with no counts),
    `unknown` with `blocked`, `busy`, `too-large`, and a part answered in the inbox ending in Partly
    done;
  - a read begun between `firedAt` and the outcome's `at` that shows the part unsettled is ignored,
    neither stopping nor pausing the plan;
  - the approval digest: a change in `shared` or in an unfired item's `id`, `order`, `title`,
    `fields`, `before` or `writer` pauses; an own-send revision does not;
  - between parts: a `batch` before `done` and after it, a `batch` begun before `firedAt`, a
    failed read, a read still showing the part `ready`, and that no id is fired twice;
  - Stop after this send;
  - a copy change drops state, and an outcome recorded with the new copy is said once;
  - an older `batch` is ignored, by revision and by `readAt` at the same revision;
  - the same part planned after a reload, answered `CONFIRMATION_PENDING`, shows `waiting`;
  - no event fires without a press or a confirmed part;
  - `ceiling: null` makes one part.
- **F9a SDK and kernel:** `measurePreview` on the kernel's fixtures, the kernel importing it
  (`kernel/src/apps/mounted-approvals.test.ts` unchanged and passing), and its ceiling refusal
  carrying the measure.
- **F9a browser** (`packages/web/test/browser/`, Chromium): axe in three themes; the keyboard model
  (O3); focus kept when a row leaves and when rows reorder; `aria-busy` cleared; the whole text
  unmarked past 48 KiB; the specimens captured in both densities; the forced-colors marks.
- **F9b Mail:** V9's existing sending tests ported to drive the kit, with `previewAgrees` and the
  `blocked` cases kept in Mail; the scenarios B1 to B3 against their seeds; A-T16 in
  `packages/desktop/test/mail.test.ts`, three confirmations for 40 replies and the kernel's
  refusal of a part past the ceiling.
- **Gates:** `pnpm lint:fix`, `pnpm check`, `pnpm verify` on the `.nvmrc` Node, the theme's
  `lint:tokens` and `pairs.ts` test, and `budget` with the new chunk's row.

## Questions for the owner

### Q1. One approval for a batch larger than one part

Under D146 and D180 every approval-held call is confirmed on its own (4.4, O1).

- **(a)** One press in the app, then one Loam confirmation per part: 3 for 40 replies.
- **(b)** One Loam question for the batch: a Loam step amending D146 and D180, a Mail engine step
  for its revision fencing, and a multi-part revision of this contract (4.4).
- **(c)** A paged confirmation of one large call, amending D175.

**Recommendation:** (a). It is Q4 (b) of 2026-11-30 (a reply set sent in parts), at the one
confirmation per batch your direction of 2026-12-08 applies from Q1 (c), which answered sender
decisions. (b) is three steps across Loam, Mail and the kit for one fewer press per part.
**Confidence:** medium.

**Decided by the owner, 2026-12-09: (a).** One press in the app, then one Loam confirmation per part.

### Q2. Stepping on between parts

- **(a)** The kit asks for the next part by itself after a confirmed part, pausing on any change,
  decline, failure, busy slot, inbox question or loss.
- **(b)** A press per part.

**Recommendation:** (a): the person approved every part in the app, and Loam still shows each part
whole. Its risk is habituation, the one D180 guards against: confirmations that follow each other
can be confirmed by rote. The status line naming the part, the pauses and Stop after this send
reduce it but do not remove it. If you weigh that risk above one press per part, choose (b).
**Confidence:** medium.

**Decided by the owner, 2026-12-09: (a).** The kit asks for the next part by itself after a confirmed part, pausing on any change, decline, failure, busy slot, inbox question or loss.

### Q3. A question waiting after a reload, for a part planned differently

The same part planned again finds its question (4.6).

- **(a)** Accept the rest for F9 and take #4358 after.
- **(b)** Build #4358's listing before F9a.

**Recommendation:** (a): Mail refuses the older question once the set moves, so the gap is a missing
warning, not a wrong send. **Confidence:** high.

**Decided by the owner, 2026-12-08: (a).** The gap is accepted until #4358 is fixed.

### Q4. Native apps only, at first

- **(a)** Native only now.
- **(b)** Worker views too.

**Recommendation:** (a): both known users are first-party native apps, and the data is already
JSON for later. **Confidence:** medium.

**Decided by the owner, 2026-12-09: (a).** Native apps only at first.

### Q5. The second and third users

Decks have no specification.

- **Decks.** Accept B4 as a check of the contract only, and leave a slide's image to the deck
  specification. **Recommendation:** accept. **Confidence:** high.
- **Confirmation groups.** The shell's group card ("Confirm all N") could later draw with the same
  element. **Recommendation:** note it in Loam's STATUS as a follow-up, not part of F9.
  **Confidence:** medium.

**Decided by the owner, 2026-12-09: accept both.** Decks check the contract only; confirmation groups are noted in Loam's STATUS as a follow-up.

### Q6. The jobs, their order, and walking them

Confirm, cut or add to B1 to B4, and their ranking. The jobs were walked only by their author
(section 3); `jobs-first.md` asks for readers who did not write them, and your review is that
reader.

- **(a)** Your review is the walk; go to F9a once you answer.
- **(b)** Fresh agents also walk the three seats (the person, the job list, the calling agent)
  before F9a.

**Recommendation:** keep the four, ranked as listed, and (a): the two independent reviews already
read the jobs against the code, and the author's walk added the steps they lacked. **Confidence:**
medium.

**Decided by the owner, 2026-12-09: (a).** Keep B1 to B4 ranked as listed; the owner's review is the walk.

### Q7. Where the ceiling is guarded

Mail's engine does not check Loam's 200 values or 64 KiB on a reply set's part; Loam's kernel does
(4.3, O7).

- **(a)** The kernel alone, the kit's measure planning within it.
- **(b)** Mail's part preview and part send also refuse past the ceiling, in F9b, with a trust
  review.

**Recommendation:** (a): the kernel already refuses with nothing asked, the kit uses its measure,
and (b) would refuse the terminal's oversized parts (whole-set send stays) and tie one more
Mail check to Loam's limits. **Confidence:**
medium.

**Decided by the owner, 2026-12-09: (a).** Loam's kernel alone guards the ceiling.
