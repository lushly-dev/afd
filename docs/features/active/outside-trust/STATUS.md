# Outside trust: status

Epic: [#4142](https://github.com/lushly-dev/afd/issues/4142). File new work for this area as its sub-issue.

Read this before the [proposal](./outside-trust.proposal.md). Nothing an account other than the
owner's writes reaches `main` until the owner accepts it: an outside issue is not built, an outside
pull request does not merge, an outside comment is not direction, and a fork's workflows wait.

| Field | Value |
| --- | --- |
| Asked for | 2026-12-04, by the owner, before AFD is publicised |
| Trusted authors | `scripts/policy/trusted-authors.json`: `issues` names `Falkicon` (user), `lushly-factory-gateway` and `github-actions` (Apps) for intake; `pullRequests` names who may open a pull request that merges, for `ci-ok` |
| Last verified | 2026-12-07 |

## Done

- **Intake** ([#4149](https://github.com/lushly-dev/afd/issues/4149)): an issue from an account off
  the list, or whose author or list cannot be read, is a violation in `issue-labels.mjs check` and
  the plugin's `issue-check` while it is planned or in progress without `intake:accepted`, and
  `dispatch`, `issue-check` and `cell-register` hold it; `lane-enqueue` and `lane-handoff` refuse
  a branch that closes one, and the lane host drops such a hand-off from another machine, so a
  session's hand-off meets the rule too. An edit to the title or body after the
  label voids it where the gateway dates it (`cell-register`, `lane-enqueue`). The gateway refuses
  to add the label on every route but `owner`, returns the author's actor type, and `issue-label`
  writes only the labels it changes. `triage-issues` defers such an issue to the owner and takes
  it up again once accepted. AFD's adapter names the list (`trusted_authors`), and the list is
  under the factory's gate paths. Both readers take the `$comment` and `pullRequests` keys
  `ci-ok` shares the file with, and count their keys for duplicates.
  Live since 2026-12-07, when the gateway host was reinstalled from `main` (4b690249a), which
  carries all of it; checked there: the `foreman` route's `issue-label` is refused the label with
  `FORBIDDEN`. `intake:accepted` exists on GitHub.
- **Pull requests** ([#4150](https://github.com/lushly-dev/afd/issues/4150), #4236): `ci-ok`
  fails a pull request from a fork or from an author off the `pullRequests` list, and one that
  changes the list without the owner's approval comment at its head.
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

- **The author check from a workflow the change cannot edit** ([#4230](https://github.com/lushly-dev/afd/issues/4230)).
- **Tests for a cell's own breaking issue and a breaking issue from an outside account** ([#4457](https://github.com/lushly-dev/afd/issues/4457)).

## Known gaps

The proposal's [known gaps](./outside-trust.proposal.md#known-gaps): a renamed account frees its
login (account ids would close it); `gh` reads an author that is neither a user nor a bot as a
user; anything an agent files through the gateway is trusted as written; a session signed in as
the owner can add the label with `gh`; the rule runs in the caller's tree; a branch that is neither
a repair nor a factory branch can edit the list, which `ci-ok` now holds for the owner's
approval; and the claim's and release's label writes, which #4243 made single-label writes and
[#4165](https://github.com/lushly-dev/afd/issues/4165) still tracks. The owner token no longer
sits on the gateway host (#4169), and install and import no longer write it back (#4175).
