# Outside trust: status

Epic: [#4142](https://github.com/lushly-dev/afd/issues/4142). File new work for this area as its sub-issue.

Read this before the [proposal](./outside-trust.proposal.md). Nothing an account other than the
owner's writes reaches `main` until the owner accepts it: an outside issue is not built, an outside
pull request does not merge, an outside comment is not direction, and a fork's workflows wait.

| Field | Value |
| --- | --- |
| Asked for | 2026-12-04, by the owner, before AFD is publicised |
| Trusted authors | `scripts/policy/trusted-authors.json`: `issues` names `Falkicon` (user), `lushly-factory-gateway` and `github-actions` (Apps) for intake; `pullRequests` names who may open a pull request that merges, for `ci-ok` |
| Last verified | 2026-12-09 |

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
  held.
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
- **Pull requests** ([#4150](https://github.com/lushly-dev/afd/issues/4150), #4236): `ci-ok`
  fails a pull request from a fork or from an author off the `pullRequests` list, and one that
  changes the list without the owner's approval comment at its head.
- **The author check from a workflow the change cannot edit** ([#4230](https://github.com/lushly-dev/afd/issues/4230)):
  `author-gate.yml` runs `ci-ok`'s author step, from the base commit, on every pull request and
  merge group, and the organization ruleset "author gate" requires it on `main` from `main`'s
  copy, active since 2026-12-09, with no bypass. Before that, in Evaluate mode, the ruleset passed
  #4629's merge, and #4625, which removed the step from `ci-ok.yml` and edited the list without
  approval, failed the repository's own `Author gate` run. No pull request has yet met the
  ruleset's run since it became active.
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

## Not done

- **The rest of [#4343](https://github.com/lushly-dev/afd/issues/4343)**: lane-host recovery that
  does not recheck acceptance; ingest that supersedes an older hand-off before the newer one's
  check; and the dated read's 100-event timeline depth.
- **Tests for a cell's own breaking issue and a breaking issue from an outside account** ([#4457](https://github.com/lushly-dev/afd/issues/4457)).

## Before #4343's claim check holds in production

- Redeploy the gateway from `main` and add `"trustedAuthors": {"lushly-dev/afd": "scripts/policy/trusted-authors.json"}`
  to its `gateway.json`. Without the key, `issue-claim` and `issue-label` apply no author rule.

## Known gaps

The proposal's [known gaps](./outside-trust.proposal.md#known-gaps): a renamed account frees its
login (account ids would close it); `gh` reads an author that is neither a user nor a bot as a
user; anything an agent files through the gateway is trusted as written; a session signed in as
the owner can add the label with `gh`; the rule runs in the caller's tree; a branch that is neither
a repair nor a factory branch can edit the list, which `ci-ok` now holds for the owner's
approval. The claim's and release's label writes became single-label writes in #4243, and
[#4165](https://github.com/lushly-dev/afd/issues/4165) closed once only the owner route could add
the label. The owner token no longer sits on the gateway host (#4169), and install and import no
longer write it back (#4175).
