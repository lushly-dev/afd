# Outside trust: status

Epic: [#4142](https://github.com/lushly-dev/afd/issues/4142), complete. File new outside-trust work as a standalone issue that links this file.

Read this before the [proposal](./outside-trust.proposal.md). Nothing an account other than the
owner's writes reaches `main` until the owner accepts it: an outside issue is not built, an outside
pull request does not merge, an outside comment is not direction, and a fork's workflows wait.

| Field | Value |
| --- | --- |
| Asked for | 2026-12-04, by the owner, before AFD is publicised |
| Trusted authors | `scripts/policy/trusted-authors.json`: `issues` names `Falkicon` (user), `lushly-factory-gateway` and `github-actions` (Apps) for intake, each with its account id; `pullRequests` names who may open a pull request that merges, for `ci-ok` |
| Last verified | 2026-12-11 |

## Done

- **Intake** ([#4149](https://github.com/lushly-dev/afd/issues/4149)): an issue from an account off
  the list, or whose author or list cannot be read, is a violation in `issue-labels.mjs check` and
  the plugin's `issue-check` while it is planned or in progress without `intake:accepted`, and
  `dispatch`, `issue-check` and `cell-register` hold it; `lane-enqueue` and `lane-handoff` refuse
  a branch that closes one, and the lane host drops such a hand-off from another machine, so a
  session's hand-off meets the rule too. An edit to the title or body after the
  label voids it where the gateway dates it (`cell-register`, `lane-enqueue`, and since #4343's
  item 1 `issue-labels.mjs check`/`dispatch` and `issue-check`). The gateway refuses
  to add the label on every route but `owner`, returns the author's actor type, and `issue-label`
  writes only the labels it changes. `triage-issues` defers such an issue to the owner and takes
  it up again once accepted. AFD's adapter names the list (`trusted_authors`), and the list is
  under the factory's gate paths. Both readers take the `$comment` and `pullRequests` keys
  `ci-ok` shares the file with, and count their keys for duplicates.
  Live since 2026-12-07, when the gateway host was reinstalled from `main` (4b690249a), which
  carries all of it; checked there: the `foreman` route's `issue-label` is refused the label with
  `FORBIDDEN`. `intake:accepted` exists on GitHub.
- **Claims and the label's actor** ([#4343](https://github.com/lushly-dev/afd/issues/4343),
  items 2 and 3): the gateway's `issue-claim`, which `scripts/issue-claim.mjs` calls, refuses an
  outside issue the owner has not accepted (`NOT_DISPATCHABLE`), before any write, and so does
  `issue-label` when it adds `status:planned` or `status:in-progress`. It reads the
  list from the repository's default branch, at the path its configuration's `trustedAuthors`
  names, so no branch's copy counts. The dated read counts `intake:accepted` only when the owner
  (as a user) or the gateway's App (as a bot) added it last, and no other actor added it in the
  same second, so a collaborator with triage permission who adds it on GitHub leaves the issue
  held. Live on the gateway host since 2026-12-09T03:57:55Z (release `9a2207de3`, with
  `"trustedAuthors": {"lushly-dev/afd": "scripts/policy/trusted-authors.json"}` in
  `/etc/factory-gateway/gateway.json`); the live `issue-claim` refusal check
  (`NOT_DISPATCHABLE`, author reason) is tracked in [#4958](https://github.com/lushly-dev/afd/issues/4958)
  pending the first outside-authored AFD issue.
- **Dated reads in the reports** ([#4343](https://github.com/lushly-dev/afd/issues/4343), item 1):
  `issue-labels.mjs check` and `dispatch`, and the plugin's `issue-check` with or without
  numbers, read each open outside issue carrying `intake:accepted` again through the gateway's
  `issue-get`, so an edit after the label, or a label someone else added, holds it there as in
  `cell-register`, and the "accepted" list for triage names such work only once its acceptance
  stands. Each read is of the repository the issues were listed from, whatever `GH_REPO` says,
  and a read that names another issue (in `gh`, the plugin's adapter or the gateway's
  `issue-get`) is refused. When `issue-labels.mjs` cannot make the read (no gateway configured,
  or it does not answer), the issue is held and stderr says so. The plugin also needs the
  gateway's `claim-list`, so a gateway outage fails its whole check; a failed second read alone
  holds the issue.
- **Recovery, ingest order and timeline depth** ([#4343](https://github.com/lushly-dev/afd/issues/4343),
  items 4 to 6): `lane-host-set` with `recover` judges each queue entry rebuilt from refs by the
  author rule again, over its claims', its local and published cells', its entries already
  queued, its pending hand-off's for the head the ref holds and its open pull request's issues.
  It leaves out (`rebuilt.refused`) one that closes outside work the owner no longer accepts:
  it takes its pull request out of GitHub's merge queue and off auto-merge, deletes its queue
  ref and then drops the branch's hand-off requests (read before the refs, so none names a newer
  head; read again after the refs for issues), keeping the ref and requests with a reason, for a
  person to clear, when a pull request or ref step cannot finish; ingest judges a request that
  survives as any hand-off (by the issues it lists, or its cell's when it omits them), so one
  with an empty list is no more than a fresh hand-off of that head with no issues (#4682 closed
  commit-message and sidebar closing links below). A failed read (a gateway that does
  not answer gives `GATEWAY_UNAVAILABLE`), or, with refs queued, an unreadable trusted-authors
  list, stops recovery unchanged (`READ_FAILED`). Ingest deletes the queue ref of a head the author rule
  refuses before dropping the request, so recovery cannot queue it; with an older entry waiting
  on that ref, the request stays on origin until the entry has gone. Otherwise ingest keeps
  main's order: the newest request for a branch in one inbox read decides, since the queue ref
  holds its head, and a refused newest request takes the older one with it (pinned by a test;
  the owner confirmed it on 2026-12-09). The gateway's dated read pages back past the last
  100 label and rename events, up to 10 more pages, until it holds the latest `intake:accepted`
  add and every event in its second; behind that, or with an event GitHub gave as null, the
  acceptance stays undated and the issue held. The plugin's `issue-check` and
  `issue-labels.mjs --json` name an issue whose dated read failed in `undatedReads`.
- **Pull requests** ([#4150](https://github.com/lushly-dev/afd/issues/4150), #4236): `ci-ok`
  fails a pull request from a fork or from an author off the `pullRequests` list, and one that
  changes the list without the owner's approval comment at its head.
- **The author check from a workflow the change cannot edit** ([#4230](https://github.com/lushly-dev/afd/issues/4230)):
  `author-gate.yml` runs `ci-ok`'s author step, from the base commit, on every pull request and
  merge group, and the organization ruleset "author gate" requires it on `main` from `main`'s
  copy, active since 2026-12-09, with no bypass. Before that, in Evaluate mode, the ruleset passed
  #4629's merge, and #4625, which removed the step from `ci-ok.yml` and edited the list without
  approval, failed the repository's own `Author gate` run. Ordinary pull requests (such as #4931
  and #4956) pass `Author gate / author` under the active ruleset; confirming the ruleset blocks a
  pull request that deletes `author-gate.yml` is tracked in standalone follow-up
  [#4796](https://github.com/lushly-dev/afd/issues/4796).
- **Comments** ([#4151](https://github.com/lushly-dev/afd/issues/4151), #4232): only the owner's
  comment answers, objects or plans, in triage, the cell brief and session intake.
- **Fork workflow runs** ([#4152](https://github.com/lushly-dev/afd/issues/4152)): set to
  "Require approval for all external contributors" on 2026-12-05.
- **Owner token** ([#4169](https://github.com/lushly-dev/afd/issues/4169)): kept in the owner's
  password manager and supplied per use. On 2026-12-05 the owner replaced it and removed the file
  from the gateway host.

- **Install and import keep no owner token** ([#4175](https://github.com/lushly-dev/afd/issues/4175),
  #4419): they issue none and write none. The owner issues or rotates it with
  `factory-gateway-admin token owner --issue` or `--rotate` from their own terminal, and
  `lane-host-probe` names any `owner.token` or `owner.token.*` left in
  `~/.config/factory-gateway`, or that directory when it cannot be listed. Live on the gateway
  host since its reinstall from `main` on 2026-12-06, after which the owner rotated the token.

- **Account ids and the base's list** (#4168, #4164, merged in
  [#4584](https://github.com/lushly-dev/afd/pull/4584)): the list names each account by id too,
  and an author is trusted only when kind, login and id match, so a login freed by a rename and a
  mannequin are outside; the script and the plugin read authors' ids and types through GraphQL,
  and the gateway's `issue-get` returns the id. `cell-register`, `lane-enqueue` and the lane
  host's hand-off intake judge by the base's adapter key and list, and say which copy they read.
  #4552 made the gateway's `issue-claim` refuse an outside issue (#4167); with #4584
  `scripts/issue-claim.mjs` prints that refusal and exits 3.
  Live on the gateway host since 2026-12-11T10:23:29Z (redeployed from `main` at
  `cb243290c9e6d63a64663ad4424c1008bef6010e`, release `cb243290c-20261211T102322Z`; rollback
  release `79b440087-20261211T082823Z`). `trustedAuthors` was off from 2026-12-11T09:31:11Z to
  2026-12-11T10:26:09Z across the merge and redeploy window; `/etc/factory-gateway/gateway.json`
  is now byte-identical to `gateway.json.prev` (`"trustedAuthors": {"lushly-dev/afd":
  "scripts/policy/trusted-authors.json"}`), with `writers.required` still off. Only four claims
  ran in that window (#4900, #4870, #4819 and #4861), all filed by the owner or the factory App;
  no outside account has an open AFD issue. Verified on 2026-12-11: `issue-get` on #4817 returns
  `author.id` `943328`; the live release parses `main`'s list cleanly and trusts the three listed
  accounts, and its `outside_or_refuse` refuses a made-up account and the owner's login with a
  wrong id; and two live claims passed after `trustedAuthors` was restored at 10:26:09Z — #4907
  (owner-filed, claimed at 10:28:17Z) and #4015 (factory-App-filed, claimed at 10:28:26Z), neither
  carrying `intake:accepted` — confirming the running service fetches and parses `main`'s list on
  real claims. The remaining live claim-refusal check on an outside issue is tracked in
  [#4958](https://github.com/lushly-dev/afd/issues/4958) under **Open follow-ups** below.
- **Held hand-offs** ([#4166](https://github.com/lushly-dev/afd/issues/4166), in #4584): a
  hand-off waiting on an issue read shows in `lane-status`, and one whose issue does not exist is
  dropped with an event the sender reads.

- **Recovery and ingest races** ([#4673](https://github.com/lushly-dev/afd/issues/4673)): ingest
  judges the issues a request adds to a head already waiting (a recovery between the sender's
  ref and its request queued it without them), and drops a session's request whose queue ref no
  longer names its head, or a fleet hand-off older than the one its cell took. Recovery reads
  issues only from requests ingest would take, keeps other repositories' closing references
  apart, writes `FACTORY_LANE_HOST` before touching origin, and records a refused ref it had to
  keep, which ingest holds and `lane-host-set <host> recover` on the lane host retries. Left as
  is: a same-head request adds issues to the entry and never narrows them, and a branch known
  only by a claim is a fleet cell to ingest after recovery.

- **Issues a merge closes outside the entry** ([#4682](https://github.com/lushly-dev/afd/issues/4682),
  merged in [#4771](https://github.com/lushly-dev/afd/pull/4771)): closing keywords in folded
  commits are rewritten for GitHub mode, cross-repo, unreadable and truncated closing refs are
  classified and fail closed against older gateways, and pull requests with unlisted closing links
  are rejected or dequeued pre-merge and while pending.

- **Tests for a cell's own breaking issue and a breaking issue from an outside account**
  ([#4457](https://github.com/lushly-dev/afd/issues/4457), merged in
  [#4533](https://github.com/lushly-dev/afd/pull/4533)): Python and JavaScript tests cover
  `not_dispatchable_reasons` keeping a cell's breaking issue's parent and holding an issue that is
  both breaking and from an outside account for both reasons.

- **Same-head hand-off waits and missing-issue drops**
  ([#4865](https://github.com/lushly-dev/afd/issues/4865), merged in
  [#4956](https://github.com/lushly-dev/afd/pull/4956)): `_judge_issues` returns a typed verdict
  shared by `_settle_same_head` and `_admits_its_issues`, so same-head hand-offs record waits in
  `handoffsWaiting` (for both unreadable issues and unreadable base lists), emit `handoff-waiting`
  after `HANDOFF_WAIT_EVENT_TICKS`, drop missing-issue and outside-work requests with
  `handoff-dropped`, hold queued entries while their branch waits on an intake read, and keep a
  second same-head request in the same tick from requeueing a dropped or held head. Takes effect on
  the running lane host after its next restart.

## Open follow-ups

All 16 sub-issues of epic [#4142](https://github.com/lushly-dev/afd/issues/4142) are closed. Two
standalone follow-ups track remaining live confirmations:

- **Live session claim refusal on an outside issue**
  ([#4958](https://github.com/lushly-dev/afd/issues/4958)): confirm
  `node scripts/issue-claim.mjs claim <n>` exits 3 with `NOT_DISPATCHABLE` (naming the author as
  the reason) and makes no GitHub write on the first real outside-authored AFD issue (none is open).
- **Active ruleset negative test on deleting `author-gate.yml`**
  ([#4796](https://github.com/lushly-dev/afd/issues/4796)): confirm via organization rule insights
  that the active `author gate` ruleset blocks a throwaway pull request deleting `author-gate.yml`
  and editing `scripts/policy/trusted-authors.json` without approval (`needs:operator`).

## Known gaps

The proposal's [known gaps](./outside-trust.proposal.md#known-gaps): anything an agent files
through the gateway is trusted as written; a session signed in as the owner can add the label with
`gh`; `issue-check` and `dispatch` read the checkout's list (the steps that take work read the
base's, from the checkout's `origin`, which an agent that can edit its git config could point
at a mirror: the gateway's claim check, which reads GitHub, holds there); a branch that is neither
a repair nor a factory branch can edit the list, which `ci-ok` now holds for the owner's
approval. The claim's and release's label writes became single-label writes in #4243, and
[#4165](https://github.com/lushly-dev/afd/issues/4165) closed once only the owner route could add
the label. The owner token no longer sits on the gateway host (#4169), and install and import no
longer write it back (#4175).
