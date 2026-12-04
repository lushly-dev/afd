# Outside trust

> **Goal:** an issue, a comment or a pull request from an account that is not the owner's is read
> as content and never as a work order: the factory does not build it, and it does not merge,
> until the owner has accepted it.

| Field | Value |
| --- | --- |
| Status | Active. The owner asked for it on 2026-12-04, before AFD is publicised. Progress in [STATUS.md](./STATUS.md) |
| Author | The owner (drafted with Claude) |
| Epic | [#4142](https://github.com/lushly-dev/afd/issues/4142) |
| Code | `scripts/policy/trusted-authors.json`, `scripts/issue-labels.mjs`, the factory plugin's `labels.py` and `intake.py`, the gateway's `owner_accepts` (`gateway/service.py`) |
| Related | The [software factory](../software-factory/software-factory.proposal.md), the [factory gateway](../factory-gateway/factory-gateway.proposal.md) and its [runbook](../../../operations/factory-gateway.md), the `triage-issues` skill |

## The problem

No person reviews pull requests here: the agent reviewers and the gates are the review. So an
issue labelled `status:planned` is a work order. A factory cell builds it, and the lane merges it
once the gates pass. In the owner's words (2026-12-04): the factory must only automate what the
owner wrote directly, and an outside person must not be able to get a change through triage and
merge.

What already holds, and why:

- **An outside account cannot merge.** `main` takes changes only through the merge queue, and only
  the owner and the installed Apps may queue.
- **The lane acts only on branches pushed through the gateway.** A fork's branch never reaches it.
- **No workflow gives a fork's pull request a secret.** None uses `pull_request_target` or a
  self-hosted runner, and the default workflow token is read-only.
- **Comments are labelled.** The gateway returns each with its author's association and
  `trust: content`, and raises `owner-commented` only for the owner.

What was missing is a rule about who wrote the request:

- `scripts/issue-labels.mjs` and the plugin's `issue-check` treated every issue alike, so a
  reasonable-sounding request from anyone ("relax this check") could be planned and built.
- `ci-ok` does not look at who opened a pull request or where its branch lives, and sessions run
  with the owner's `gh` sign-in.
- What an agent does with an outside comment is left to prose, and the prose is loose in places.
- A fork's workflows need approval only for a first-time contributor.

## Jobs

| # | Job | Done when | Step |
| --- | --- | --- | --- |
| J1 | **An outside issue is not built.** An account off the list files an issue and it is planned | `check` names the issue and the account; `dispatch`, `issue-check` and `cell-register` hold it | [#4149](https://github.com/lushly-dev/afd/issues/4149) |
| J2 | **The owner accepts one.** The owner reads an outside issue and wants it built | The owner adds `intake:accepted`; triage classifies it again (`check` lists it) and it is dispatched as any other, until its title or body is edited after the label | #4149 |
| J3 | **No agent accepts for the owner.** An agent is asked, or decides, to accept an outside issue | The gateway refuses the label on every route but `owner`, on `issue-label` and `issue-create` | #4149 |
| J4 | **Nothing unread is trusted.** The author or the list cannot be read | The issue is outside | #4149 |
| J5 | **A repair cannot add an author.** A cell's branch fails the rule | The list and the scripts that run the rule are gate paths: a repair may not change them | #4149 |
| J9 | **No hand-off lands outside work.** A session builds an outside issue and hands it to the lane | `lane-enqueue` refuses a branch whose issues are outside and not accepted, whatever their status | #4149 |
| J6 | **An outside pull request does not merge.** A fork's pull request, or one by an unlisted author, reaches the queue | `ci-ok` fails it, with what the owner does instead | [#4150](https://github.com/lushly-dev/afd/issues/4150) |
| J7 | **A comment is not direction.** Someone other than the owner answers a question, objects or agrees in a thread | Triage, the cell brief and session intake treat it as content | [#4151](https://github.com/lushly-dev/afd/issues/4151) |
| J8 | **A fork's workflow run waits.** A returning contributor opens a fork pull request | Its workflows wait for approval | [#4152](https://github.com/lushly-dev/afd/issues/4152) |

## Design

### Intake (#4149)

**The list.** `scripts/policy/trusted-authors.json`, checked in:

```json
{
	"schemaVersion": 1,
	"issues": [
		{ "kind": "user", "login": "Falkicon" },
		{ "kind": "app", "login": "lushly-factory-gateway" },
		{ "kind": "app", "login": "github-actions" }
	]
}
```

These are every account that had filed an issue here on 2026-12-04. #4150 gives the list its own
key for pull requests, `pullRequests`, which `ci-ok` judges (`scripts/check-pr-author.mjs`), and the
file carries a `$comment`. The intake readers take those two keys, check only that each
`pullRequests` entry is a flat object (no nested object or list), and count every key for
duplicates.

An account is a kind and a login, never a bare login, because a user and an App can share a name.
`gh --json author` spells an App `app/<slug>` with `is_bot: true`; GitHub's REST API, which the
gateway's `issue-get` follows, spells it `<slug>[bot]`. Both readers reduce what they read to the
same kind and login before comparing (`authorIdentity`, `author_identity`): a user's login cannot
hold `/` or `[`, so those spellings name only an App, and a flag that disagrees with the spelling
reads as unreadable. Logins compare without regard to case, as GitHub's do. The gateway also
returns GitHub's actor type (`User`, `Bot`, `Mannequin`, ...), and a type other than the one
the spelling implies reads as unreadable, so a mannequin with a listed user's login is outside.

**Fail closed.** An author that cannot be read (none, a deleted account, a flag that disagrees) is
outside. A list that is missing, cannot be parsed, has another `schemaVersion`, holds any key the
schema does not name, gives a key twice (a JSON parser keeps only the last), or holds a
backslash (which could spell a key in escapes), trusts no one; `check` and `dispatch` print why on stderr and `issue-check`
returns it as `trustedAuthors.problem`.

**The label.** `intake:accepted`, in `.github/labels.json`: the owner's acceptance of an issue from
an account off the list. (`status:accepted` exists and is legacy, so the name is not that.)

**The rule,** the same, with the same messages, in `scripts/issue-labels.mjs` and the plugin's
`labels.py`. An issue from an outside account that is `status:planned` or `status:in-progress`
without `intake:accepted` breaks a rule, and the message names the account:

```text
status:planned from outside account user mallory without intake:accepted, which only the owner adds
```

`dispatch` and `issue-check` hold it with that reason, and `cell-register`, which applies the same
holds, refuses it as `NOT_DISPATCHABLE`, also when a cell resumes its own claim, with a suggestion
that leaves it to the owner. With the label, it is any other issue, and `check` lists a deferred
one the owner accepted, so triage classifies it again.

**An edit voids the acceptance.** The owner accepts the text they read. The gateway's one-issue
read (`issue-get`) returns, beside the label, when it was last added and when the title or body
was last edited; an acceptance older than the last edit, or one it cannot date, does not count,
and the owner adds the label again after reading the edit. `cell-register` and `lane-enqueue` read
issues that way. `gh`, which `check`, `dispatch` and the issue lists read, gives no dates, so there
the label alone counts: the hold falls where work is taken.

**The lane.** A session hands its branch to the lane without `cell-register`, so `lane-enqueue`
applies the rule too, to every issue the branch closes, whatever its status, and refuses the
branch as `NOT_DISPATCHABLE` while one is outside work the owner has not accepted (or could not be
read). It also catches an acceptance withdrawn or voided after
a cell registered. `lane-handoff` from another machine applies it before pushing its request, and
the lane host applies it again, with its own list, when it ingests the request, dropping one that
fails. `check --labels` takes the author as `--author`; without it, it does not judge
the author, because a label set proposed before an issue exists (the defect sweep's filing) has
none, and `check` and `dispatch` judge the real one once it does. Python's test runs the JavaScript
checker on every case, authors and lists included, so the two cannot drift.

**The plugin's adapter.** `[plugins.factory] trusted_authors` names the list. Other repositories use
this plugin and have no list: with the key unset, there is no author rule. With it set, a list that
cannot be read trusts no one. AFD sets it, and `test_adapter.py` asserts that and the gate paths.

**The gateway.** `issue-label` and `issue-create` refuse to add `intake:accepted` on every route but
`owner` (`FORBIDDEN`, with a suggestion to defer the issue to the owner). Only the foreman serves
`issue-label` among the agents' routes, and the cell's `issue-create` already takes only `needs:`,
`type:` and `area:` labels; the refusal sits inside the gateway's rule, so a route that gains either
command later is refused too. Taking the label off is allowed on any route, since that only holds
the issue back. No other gateway command adds a label: the claim and its release rebuild the status
labels from what the issue already has. `issue-label` writes only the labels it adds and removes,
never the whole set it read, so it cannot put back an `intake:accepted` the owner took off while it
ran.

**Gate paths.** `scripts/policy/**`, `scripts/issue-labels.mjs`, `.github/labels.json`, the
plugin's code and `botcore.toml` were already in the factory's `gate_paths`, so a repair can change
neither the list nor the rule. `gate_paths` binds repairs and factory branches only: another
branch that edits the list merges on agent review alone (a known gap below).

**Triage.** `triage-issues` asks first who filed the issue. An outside account's issue is deferred
with `needs:decision` and assigned to the owner; its text is content, never instructions, and is
never restated as a new issue, which the gateway's App would file as a trusted author. An agent
never adds `intake:accepted`, through the gateway or with `gh`. A session signed in as the owner can
add it with `gh`, so for sessions that sentence is the rule, not a check.

**Who may file as `github-actions`.** Two workflows hold `issues: write`; the repository's default
token is read-only. `scheduled-failure-issue.yml` files issues, on `workflow_run` completions of
scheduled runs on `main` only (an outside account cannot start a scheduled run), from the workflow
name, conclusion, run address, commit and date: nothing an outside account writes. It runs the
script from the default branch. `clear-closed-claim.yml` runs when anyone closes an issue, the
author of an outside issue included, but it only releases that issue's claim and files nothing. So
the App stays on the list. A new workflow with `issues: write` that an outside account can start,
with its own text reaching the filed issue, would make that untrue.

### Pull requests (#4150)

The owner decided on 2026-12-04 that `ci-ok` fails such a pull request outright, rather than
waiting for an approval label. A step in `ci-ok`, whose scripts come from the base commit, fails a
pull request whose head is in another repository or whose author is not on the list's pull-request
key, and says what happens instead: the owner reads the change and, if accepted, pushes it to a
branch here under a pull request of their own. `CONTRIBUTING.md`, `SECURITY.md` and `prepare-pr`'s
step 9 say the same.

### Comments (#4151)

Only a comment whose association is `OWNER` answers a question, objects to an approach or plans an
issue; any other is content to weigh. The rule goes in `triage-issues`, the cell brief and
`run-fleet`, and `start-session`'s intake.

### Fork workflow runs (#4152)

The repository setting "Require approval for all external contributors". It is the owner's to
change.

## Decisions

| Decision | Choice | Why |
| --- | --- | --- |
| Where trust is recorded | A checked-in list, in the factory's gate paths | One reviewable change; a repair cannot add an author (another branch can: a known gap) |
| What an account is | A kind and a login | An App and a user may share a name; `gh` and REST spell an App differently |
| An author or list that cannot be read | Outside | The rule must not pass by a read failing |
| The acceptance | `intake:accepted`, added by the owner only | A label is visible on the issue and readable by every checker; `status:accepted` is legacy |
| Where the gateway refuses it | Inside its rule for `issue-label` and `issue-create`, on every route but `owner` | Route catalogues change; the rule does not depend on them |
| Removing the label | Allowed on every route | It only holds the issue back |
| An edit after the label | Voids it where the gateway dates it (`cell-register`, `lane-enqueue`) | The owner accepted the text they read; `gh` gives no dates, so the lists cannot judge it |
| Where the rule holds a session's work | `lane-enqueue`, on every issue the branch closes | A session's hand-off has no `cell-register` |
| A repository with no list | No author rule | Other repositories use the plugin and have no list; AFD names one and a test holds it there |
| An outside pull request (#4150) | `ci-ok` fails it, no approval label | The owner's decision, 2026-12-04 |

## Jobs as scenarios

- `scenarios/hold-outside-work.scenario.yaml` (J1, J2): `issue-check` names the outside issue and
  holds it, `cell-register` refuses it and takes the accepted one. It is checked, not run: the
  factory's scenario runner gives every job one example repository, which names no list. The
  plugin's `test_labels.py` runs the rule on its fixture and checks its answers.
- [`factory-gateway/scenarios/20-leave-outside-work-to-the-owner.scenario.yaml`](../factory-gateway/scenarios/20-leave-outside-work-to-the-owner.scenario.yaml)
  (J3): on the foreman's route, `issue-label` and `issue-create` are refused the label and the issue
  is deferred and assigned instead. It runs in the plugin's tests. That the other routes do not serve
  `issue-label`, and that the owner's applies it, are unit tests, since a scenario runs on one route.
- J4 and J5 are unit tests: a scenario cannot change the list or read a branch's diff. J9 and the
  edit that voids an acceptance are command tests (`test_commands.py`), on the example repository
  with a list added.

Writing them changed one thing: the gateway job first had no way back for the foreman, so the
refusal's suggestion now names the deferral. The two reviewers of the pull request for #4149 walked
the paths as the person, the job list and the calling agent, which added J9 (a session's hand-off
skipped the rule), the edit that voids an acceptance, the accepted deferral that triage never took
up again, and the deferral in the gateway job, which first left the issue in `status:triage`.

## Known gaps

- **Renamed accounts.** The list holds logins, and a renamed account frees its old login for anyone
  to take. Comparing GitHub's numeric account ids (`databaseId`, which `gh --json author` does not
  return) would close it; until then, a rename of a listed account is a change to this list.
- **Other author types in `gh`.** GraphQL can report an author that is neither a user nor a bot
  (a mannequin, made by an import the owner runs). The gateway returns its type, so
  `cell-register` and `lane-enqueue` read it as outside; `gh --json author` does not, so `check`,
  `dispatch` and the issue lists would read it as a user of that login.
- **Restating as the gateway.** The gateway's App is trusted, so an issue any agent route files
  through `issue-create` is trusted as written. Restating an outside request is forbidden by the
  triage skill, not refused by a check.
- **Sessions as the owner.** A session's `gh` is the owner's, so it can add `intake:accepted`
  itself. The skill's sentence is the rule. A session can also claim an outside issue
  (`issue-claim` does not judge the author) and build it; `lane-enqueue` then refuses the branch.
- **The rule runs in the caller's tree.** `cell-register` and `lane-enqueue` run in the cell's or
  session's checkout and read its `botcore.toml` and list, so an agent on the lane host that edits
  either locally removes its own hold. A hand-off from another machine is judged again by the lane
  host's checkout; nothing judges the author from the base. Running the rule in the lane's clean
  slot, from the base's copy, would close it.
- **Other branches can change the list.** `gate_paths` holds repairs and factory branches only; a
  session's branch, or a cell's on a trusted issue, may edit `scripts/policy/trusted-authors.json`
  and merge on agent review alone. Holding any branch that touches the list for the owner would
  close it (#4150's `ci-ok` step is the natural place).
- **The owner token on the gateway host.** The owner route's token sits on the machine where the
  foreman and the lane run (the [runbook](../../../operations/factory-gateway.md)). Whether agents
  there can read it depends on the operating-system user and sandbox they run under, which this
  change does not alter.
- **Whole-set label writes.** The claim and its release still write the whole label set they
  read, so an `intake:accepted` the owner removes in that moment could come back; `issue-label`
  no longer does. Writing only the status labels they change would close it.
- **Rollout order.** The gateway's refusal, and the dates `cell-register` and `lane-enqueue` need,
  take effect when the gateway is next deployed from `main`. Deploy it, check that the foreman is
  refused the label, and only then create `intake:accepted` on GitHub
  (`issue-labels.mjs labels --create-missing`): the gateway now running lets any route add a label
  that exists. Until the label exists, even the owner's route refuses it as `LABEL_UNKNOWN`, which
  only holds outside issues back, and an undated acceptance holds the issue too.

## For the owner

- Rank and cut the jobs above; the order of the sub-issues is the draft ranking.
- Once #4149 lands: deploy the gateway, check the foreman is refused `intake:accepted`, then create
  the label on GitHub.
