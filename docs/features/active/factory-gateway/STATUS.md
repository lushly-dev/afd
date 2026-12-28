# Factory Gateway: status

Epic: [#1550](https://github.com/lushly-dev/afd/issues/1550). File new work for this area as its sub-issue.

Read this before the [proposal](factory-gateway.proposal.md). It records exactly what is done and
what is not, so an agent never has to scan the code to learn what is current. It follows the shape
of the [Umbel status](../../../../endpoints/umbel/docs/STATUS.md).

## How to keep this file

- "Done" means merged to `main` with evidence linked. Anything else is "in progress" or "open",
  with what remains spelled out.
- Record how you verified it, the command or check, and the absolute date.
- A milestone is done only when its process files have changed too, in both repositories, and the
  two process checks pass
  ([Keeping the process current](factory-gateway.proposal.md#keeping-the-process-current)). Record
  each file and the pull request that changed it in the milestone's row, and mark the milestone
  `landed` in [`process.json`](process.json) in the same pull request.
- Write down follow-ups that are not yet issues, with the date and who raised them. Link the issue
  when one exists.
- Never delete history. Mark an entry superseded and point to what replaced it.

## Status block

- **State:** active by the owner's direction of 2026-11-14. The proposal merged on 2026-11-14 as
  [#1222](https://github.com/lushly-dev/afd/pull/1222) (merge commit `57397cdb`), so it is no
  longer in review. Work started on 2026-11-14 in a session on the always-on Mac, the machine the
  gateway will run on: botcore's host changes and G1's command skeleton against a fake GitHub, which need
  no GitHub App. The owner's ranking of the jobs, the six questions in
  [For the owner](factory-gateway.proposal.md#for-the-owner) and the App (G0) are still his.
  Superseded: the App was made on 2026-11-15, and questions 4 (in part), 5 and 6 are answered
  (Owner decisions, below).
- **Last verified:** 2026-12-21: the claims that recovery left held, offline only
  ([#5504](https://github.com/lushly-dev/afd/issues/5504)), in the 2026-12-21 entry below.
  2026-12-20: the operator's recovery of an ordinary claim, offline only
  ([#5501](https://github.com/lushly-dev/afd/issues/5501)), in the 2026-12-20 entry below.
  2026-12-19: the Linux updater's maintenance hold, offline only
  ([#5040](https://github.com/lushly-dev/afd/issues/5040)), in the 2026-12-19 entry below.
  2026-12-12 (dates in this file are Pacific time): the read-only cell token
  rollout across all four cell hosts (`shadow-1`, `shadow-2`, `shadow-3`, `ghostwheel`) and a live
  `delegate_task` Claude Code cell digest check ([#4040](https://github.com/lushly-dev/afd/issues/4040)),
  in the 2026-12-12 entry below. 2026-12-11: `#4829`'s instance refusal,
  live on the gateway at `79b440087` (superseded 2026-12-11 by `cb243290c-20261211T102322Z`; see
  [outside-trust status](../../complete/outside-trust/STATUS.md)), in the 2026-12-11 entry below. 2026-12-09:
  the rebase carry
  on #4795 and both repositories' `check-process.mjs` with G2 landed, in the 2026-12-09 entry
  below.
  2026-12-04: AFD's half of G1's exit
  run, `gateway-audit` and both repositories' `check-process.mjs`, in the 2026-12-04 entry below.
  2026-12-03: the gateway moved to the
  Linux lane host ([#3892](https://github.com/lushly-dev/afd/issues/3892)), and Lushly's half of
  G1's exit run, both in the 2026-12-03 entries below. 2026-11-28: the gateway updated to
  `9488cfc4` and a live `issue-create` and `issue-set` run on two test issues, in the
  2026-11-28 entry below. 2026-11-24: the gateway updated to
  `c22624e1` by the new `install.sh`, built beside the running code, below; earlier the same
  day to `6819de18` with the `/heartbeat` route. 2026-11-23: the rate-limit replay
  through the deployed gateway, the gateway updated to `3fe08c00`, then to `36aed322` with
  the read cache, to `317accc6` with the validation-lag fix and to `dde05aa3` with the lanes'
  health, all below. 2026-11-21:
  G0's exit, after a restart of the gateway host, from all three machines; also the rebase-credit test, the variables write
  and the runbook's install script, all below. On 2026-11-20: G0's test writes in Lushly. On 2026-11-19 against `main` at `d742f591`: the gateway runs on the gateway host as a launch daemon built from that commit. Over the
  tailnet with the owner's token, `factory-gateway call gateway-status` answered as
  `lushly-factory-gateway[bot]` for both repositories with a rate limit of 5000, and `issue-get`
  (afd#1550, lushly#2392) and `pr-status` (#1627) read the real GitHub.
- **Done:** the proposal, jobs and manifest (#1222); botcore's host changes 1, 2, 5 and 6
  ([#1230](https://github.com/lushly-dev/afd/pull/1230), merged 2026-11-15); the G1 command
  skeleton in `botcore-factory` against a fake GitHub, all fifteen jobs of 2026-11-15 passing
  ([#1232](https://github.com/lushly-dev/afd/pull/1232), merged 2026-11-15); the commit-credit
  check in both repositories' `ci-ok` ([afd#1250](https://github.com/lushly-dev/afd/pull/1250),
  [lushly#2403](https://github.com/lushly-dev/lushly/pull/2403)).
- **Reviewed and merged in #1265:** `COMMIT_AUTHOR_NOT_OWNER` (a push adding a commit the owner did not author,
  checked only for commits GitHub does not already have), each repository's merge method
  (`mergeMethods`, a merge commit by default; `MERGE_METHOD_NOT_ALLOWED` when GitHub refuses
  it) and the `/session` route's push to its queue ref; job 15 gained the author step
  ([#1265](https://github.com/lushly-dev/afd/pull/1265)). An independent review (Opus 5.5) found
  three blockers, all fixed: an upload without a commit list passed the check (now
  `UPLOAD_INCOMPLETE`), "GitHub already has it" exempted agent commits on any branch (now only
  commits on `main` are exempt, through the port's `on_main`), and the auto-merge path's method
  was untested. Its upload route (botcore change 4) must read commits and authors from the bundle,
  never from the caller. Open: a session or cell can overwrite another branch's queue ref, since
  the fast-forward rule covers only `refs/heads/`.
- **Done since:** the credit and handoff rules (`COMMIT_AUTHOR_NOT_OWNER`, each repository's
  merge method, the `/session` queue push;
  [#1265](https://github.com/lushly-dev/afd/pull/1265)); botcore's changes 4 and 7, the HTTP
  surface with per-caller tokens and its client
  ([#1267](https://github.com/lushly-dev/afd/pull/1267), merged 2026-11-15 as `b5d175fe`); the
  gateway as a server (`factory-gateway-admin serve`, `token issue|list|revoke`;
  `factory-gateway` for callers) with bundle uploads read by git into a bare mirror per
  repository ([#1271](https://github.com/lushly-dev/afd/pull/1271), merged 2026-11-15 as
  `270f4450`). Security passes (Opus 5.5) found three blockers across #1267 and #1271, all fixed
  with tests.
- **Done since:** the App-backed adapter, `serve --app-key` and pushes leased on the head they
  read, which closes the queue-ref overwrite gap
  ([#1290](https://github.com/lushly-dev/afd/pull/1290), merged 2026-11-15 as `396e61b9`); the
  key's permission check on Windows ([#1360](https://github.com/lushly-dev/afd/pull/1360)); an
  explicit body on every squash merge ([#1520](https://github.com/lushly-dev/afd/pull/1520)); the
  lane and gateway behind a merge queue ([#1627](https://github.com/lushly-dev/afd/pull/1627),
  merged 2026-11-19).
- **The App (G0):** created and installed by the owner on 2026-11-15: `lushly-factory-gateway`,
  installed on `lushly-dev` and limited to `lushly-dev/afd` and `lushly-dev/lushly` (its App ID and
  installation ID are in the owner's private operations repository), with the proposal's permissions (actions and metadata read; actions
  variables, checks, contents, issues, pull requests and workflows read and write). The owner
  generated its private key on 2026-11-19 (no client secret exists); it went through the secure
  prompt straight to the service user, never through chat.
- **The service on the gateway host (G0):** installed 2026-11-19 as the launch daemon
  `dev.lushly.factory-gateway`, running as the hidden account `_factorygw` (no login). The app
  and its Python live root-owned in `/Library/FactoryGateway/app`, since 2026-11-24 a link to
  a release in `releases` (below); state in `data` (service
  only), the configuration and key in `etc` (the key mode 0600, the service's), the log in `log`.
  It listens on the gateway host's tailnet address, port 8787. The owner's token is in
  `~/.config/factory-gateway/owner.token` on the gateway host. Its configuration squashes in both
  repositories (`mergeMethods`, 2026-11-19, since AFD became squash-only; superseded for Lushly
  on 2026-11-21, below). Both mains fetched at startup (the log shows no fetch warning across
  two starts; not read again after the restart of 2026-11-21). It survived that restart
  (G0's exit, below). Superseded 2026-12-03: moved to the Linux lane host under systemd
  ([#3892](https://github.com/lushly-dev/afd/issues/3892), session log below).
- **Operating it:** the [runbook](../../../operations/factory-gateway.md), with the install
  script, the launch daemon and an example configuration beside it. On 2026-11-21 its two
  scripts ran on the gateway host as they stand at commit `8c72670c` of
  [#1834](https://github.com/lushly-dev/afd/pull/1834), which lists what changed in them after that run. Six refusals each left
  the daemon running under the same process: `install.sh` given a configuration the gateway
  would not load, a staged configuration that was a link to a file only root reads, a key file
  holding no key, and a key path that was a link to the installed key; `reconfigure.sh` given
  the bad configuration and the link. Then `install.sh` in its update form, with a good
  configuration staged and no key passed, rebuilt the service from `main` at `bc7ae160` and
  kept the key, the tokens and the journal, and `reconfigure.sh` installed a configuration,
  kept `gateway.json.prev` and restarted the daemon. Not run in this form: a first install (no
  account, key or configuration there yet); a real key passed in (the key's check ran only
  against a throwaway key, off the machine); and a staged configuration the old code accepts
  and the new code refuses. The service was first built on 2026-11-19 by an
  earlier form of the script.
- **Every route, from two machines (2026-11-21):** `gateway-status` answered on `cell`,
  `session`, `foreman`, `lane` and `owner` from the gateway host and from the laptop over the tailnet,
  naming the App and both repositories; a `cell` token was refused on `/lane` (`FORBIDDEN`). The
  four test tokens (actors `g0-check@<route>`, in `~/.config/factory-gateway/g0/` on the gateway host)
  are to be revoked at G0's exit. Not checked: from the Windows machine, which the gateway host cannot reach by SSH.
  Its open items are superseded by G0's exit, next.
- **G0's exit, met 2026-11-21:** the owner restarted the gateway host. The daemon came back by itself
  (launchd records two runs since boot: the first exited with code 3, the second has run since;
  the log, readable only as root, was not read). Then `gateway-status` answered on all five
  routes, naming the App and both repositories: from the gateway host and from the laptop at about
  04:28, and from the Windows machine at 04:32–04:33 (a session there, through T3, fetching each token over SSH
  without printing it; a call with no token got 401). The four test tokens were then revoked
  (`token list` shows them revoked and only the owner's active; a revoked one now gets
  `UNAUTHORIZED`) and their copies on the gateway host deleted.
- **G0's test writes (2026-11-20, Lushly, owner route):** issues: `issue-create`, `issue-label`,
  `issue-claim`, `issue-comment` and `issue-release` on
  [lushly#2706](https://github.com/lushly-dev/lushly/issues/2706), all by the bot. Contents and
  pull requests: `upload`, `branch-push` and `pr-open` made
  [lushly#2707](https://github.com/lushly-dev/lushly/pull/2707) from one commit the owner
  authored, and its push started Lushly's CI (`ci-ok` passed). Checks: `verification-record`
  published `factory/verification` as success. Workflows: `branch-push` of a change to
  `.github/workflows/` on a throwaway branch succeeded (the branch was then deleted).
  Variables (2026-11-21): as the service account, the App's adapter created, updated and
  deleted `FACTORY_GATEWAY_G0_CHECK` in Lushly, outside `variable-set`, whose only allowed name
  holds Lushly's live lane host. G0's own calls over three days never left the App under 4,991
  of 5,000 an hour (before the replay below).
- **Rate limit, settled 2026-11-23: the App's budget carries a fleet's busiest hour, REST and
  GraphQL both read live.** Both limits are hourly, so the busiest hour decides whether a day
  fits. The scripts and results are in [rate-replay/](rate-replay/README.md).
  - **Demand:** every `gh` read agents ran in AFD and Lushly on five of the busiest days
    (2026-11-03, -07, -09, -21 and -23), from the Claude and Codex transcripts on the gateway host and
    the laptop (the Windows machine was unreachable). Polling loops are counted by how long they ran
    over their sleep. Each read is mapped to the gateway read that answers it: `gh pr view`,
    `pr checks` and `run view|list` to `pr-status`; `issue view` to `issue-get` or
    `comment-list`; `issue list`, `pr list` and `search` to `claim-list`.
  - **Cost per read:** the gateway's own `Gateway` and `GitHubApp` code, run through a metering
    transport. Its REST counts match `gateway-status` on the deployed gateway. `pr-status` is
    2 REST calls and 1 GraphQL point on an open pull request, `issue-get` 1 REST and 7 points,
    `comment-list` 1 point, `claim-list` 16 to 18 points (GitHub's own `rateLimit { cost }`).
    `claim-list` and `issue-get` grow with the backlog: they page through every open issue or
    pull request, and the 100 latest closed ones.
  - **Busiest hours:** priced as if every pull request were open, and every `claim-list` at 18
    points, they were 246 REST calls (2026-11-09, 23:00) and about 1,315 GraphQL points
    (2026-11-23, 00:00), of 5,000 an hour each.
  - **Replay:** those two hours and 2026-11-21's 18:00, 410 reads, went through the deployed
    gateway with four callers in about 8 minutes, inside one rate window. They used 347 REST
    calls (4,990 to 4,643; 457 if every pull request had been open, less since many had
    merged) and about 2,850 GraphQL points at the upper costs. Nothing failed except 13
    `NOT_FOUND`s, where the replay read a `--limit` value as a number.
  - **GraphQL read live:** the build that ran the replay (`bc7ae160`) could not report GraphQL's
    budget. Once the gateway ran `3fe08c00` (below), the App's GraphQL window that held the
    replay (02:44 to 03:44 UTC) read 4,278 of 5,000. That is at most 722 points for the replay
    and every other App call in the window, a quarter of the computed 2,850, so the computed
    figures are upper bounds. Read one at a time afterwards, `claim-list` showed 4 points and
    `issue-get` and `pr-status` none, though `issue-get` makes four queries: unexplained, and
    perhaps lag in GitHub's budget reading.
  - **Not counted:**
    - the Windows machine's sessions;
    - the Lushly lane's own calls;
    - `gh` inside scripts and botcore commands;
    - T3 Code's GitHub tools (`pull_request_*`, the issue tools);
    - polling in background shells;
    - loops without `sleep` or `seq`, counted as three passes;
    - writes, at most 46 an hour;
    - reads that have no gateway command yet (`gh pr diff`, raw GraphQL, sub-issues, job
      logs), 91 in the busiest hour for them.
  - **Margin:** even at the computed costs, and 10 points for each of those 91, the busiest
    hour would be about 2,200 points. Everything else uncounted would need to add more than
    twice what the gateway host and the laptop read together before GraphQL ran out; at the charges
    read live, several times that.
  - **Found:** `claim-list` (9 to 18 s) and `issue-get` (5 s) scan every open issue or pull
    request on each call, and no read is cached
    ([#2385](https://github.com/lushly-dev/afd/issues/2385)).
- **Read cache ([#2385](https://github.com/lushly-dev/afd/issues/2385)): merged in [#2394](https://github.com/lushly-dev/afd/pull/2394).**
  The repository scans behind `claim-list`, `gateway-audit` and `gateway-wait` are shared by
  every route for `cache.graphqlSeconds` (15), one scan at a time, and dropped by any write
  through the gateway to that repository; writes that de-duplicate still read GitHub.
  `issue-get` reads only the issue: its claim from the issue's own comments and `linkedPrs`
  from GitHub's closing references (all states, so older merged pull requests now count),
  where it paged every open and 100 closed pull requests. `pr-status` reads check runs once.
  Conditional REST requests (`ETag`) are not built: REST is the looser budget. Deployed on
  the gateway host on 2026-11-23 by the runbook's code update to `main` at `36aed322`, configuration
  kept: `claim-list` for AFD took 9.6 s, and again within the window 0.2 s.
- **Writes re-read what they change ([#4844](https://github.com/lushly-dev/afd/issues/4844)):
  merged in [#4850](https://github.com/lushly-dev/afd/pull/4850) on 2026-12-10, ~~not deployed~~
  (merged and deployed on 2026-12-09 Pacific, release `ec891e216-20261210T062413Z`, UTC;
  superseded 2026-12-11 by `79b440087-20261211T082823Z`, below).**
  Supersedes the read cache's "dropped by any
  write" above. A write that names one issue or pull request (a label, an assignee, a comment, a
  claim, a pull request's update or enqueueing) no longer drops the scan: the next cached read
  re-reads only the numbers written, through `issue` or `pull`, so a burst of claims or label
  writes no longer queues every `claim-list` behind fresh full scans (18.5 s each for Lushly's
  300 open issues). Other writes still drop it. Callers queued behind a scan that succeeded take
  its result even when the scan outlasted the window, rather than each scanning again in turn.
  Verified by `test_gateway_cache.py` on 2026-12-09; the new tests fail on the old cache.
- **Incremental refresh for expired issue scans ([#6096](https://github.com/lushly-dev/afd/issues/6096)):
  in progress on 2026-12-26, not deployed (waits on #5503).**
  When a cached issue scan expires past `cache.graphqlSeconds` (15 s) within `cache.fullScanSeconds`
  (300 s), `CachedGitHub` calls `GitHub.issues_since` (`filterBy: {since: $since}`, `UPDATED_AT ASC`,
  30 s overlap) and merges returned open and closed issues into the copy, falling back to a full
  scan on any failed or incomplete partial read. Full scans still run on cold cache, after
  scan-dropping writes, and once `cache.fullScanSeconds` (300 s) elapses since the last full scan
  started (cached partial entries expire at `fullScanSeconds` rather than riding out an extra
  `graphqlSeconds` window). That bounds outside changes that do not advance `updatedAt` — deleted
  comments and deleted or transferred issues (assumed/documented not to advance `updatedAt` or
  appear in `issues(filterBy: {since})`, whereas read-only GitHub GraphQL sampling confirmed claim
  comments, closes, and comment edits advance `updatedAt` and `since` is inclusive to the second) —
  and host-to-GitHub clock skew past the 30 s overlap to at most `cache.fullScanSeconds` (300 s)
  plus the duration of an in-flight scan (about 16 to 37 s for a full scan). Measured read-only
  against GitHub GraphQL on 2026-12-26: an expired refresh drops from 8 requests / 16 points to
  1 request / 2 points on AFD (297 open) and from 14 requests / 28 points to 1 request / 2 points
  on Lushly (594 open). Plain `issues()`, `issue-claim` and `issue-release` reads are unchanged.
  Verified offline by `test_gateway_cache.py` and `test_github_app.py`.
- **A check result keeps the cached issues ([#6341](https://github.com/lushly-dev/afd/issues/6341)):
  built on 2026-12-28, not deployed (takes effect with the next gateway release).**
  `create_check_run`, `write_ref_files` and `delete_ref` change nothing an issue row holds, so they
  drop only the pull request scan (a required check can move a pull request's `mergeable`).
  `update_ref` and comment edits still drop both scans. `issue-claim` reads its issues from GitHub
  as before. On a local gateway whose fake issue scan takes 3 s, `claim-list` straight after a
  check result went from 3.0 s to under 1 ms. Verified by `test_gateway_cache.py`.
- **Squash credit, settled 2026-11-20: an App's squash takes the credit.** `pr-merge` squashed
  lushly#2707 as `72adbcc5`, whose author is `lushly-factory-gateway[bot]` and committer GitHub,
  with no line for the owner, who wrote its only commit (`bc996e25`): the gateway's explicit
  body ([#1520](https://github.com/lushly-dev/afd/pull/1520)) leaves out the `Co-authored-by`
  line GitHub would otherwise add, and with it the owner would still be only a co-author. In
  AFD's merge queue the squash would carry that line and `ci-ok` refuses any co-author, so an
  App's pull request cannot merge there at all. Until the owner chooses how factory merges keep
  his credit, the gateway must not merge: lushly#2707 is the only such merge. Superseded for
  Lushly on 2026-11-21 by the owner's choice, next.
- **Rebase credit, settled 2026-11-21: a rebase merge by the App keeps the owner as author.**
  By the owner's decision the gateway rebase-merges one commit he authored. Lushly now allows
  rebase merging and the gateway's `mergeMethods` says `rebase` for it. `pr-merge` landed
  [lushly#2782](https://github.com/lushly-dev/lushly/pull/2782) as `2a5fd602`: author the
  owner, committer `lushly-factory-gateway[bot]`, the message unchanged, and `ci-ok` passed on
  `main`. Two effects: the commit is unsigned, as every rebase merge GitHub makes is, and its
  subject carries no pull request number. AFD is not done: its merge queue squashes every pull
  request, so the gateway must not merge in AFD until
  [#1809](https://github.com/lushly-dev/afd/issues/1809) moves the queue to rebase (done in its
  step 4, below).

- **#1809 step 1, the probe (2026-11-21):** GitHub's rebase merge drops a branch's merges of
  `main` and lands each of its own commits as it is, author kept, unsigned (lushly#2811 into a
  throwaway base). **Step 2, one commit per pull request: merged in
  [#1901](https://github.com/lushly-dev/afd/pull/1901)** for sessions: `pnpm branch:squash`
  folds a branch into one commit on the `main` it merged, same tree, and carries the
  `pnpm verify` record; `prepare-pr` pushes one commit; and `ci-ok` refuses more than one once
  `main`'s queue rebases (dormant while it squashes). **The lane's half, merged in
  [#1920](https://github.com/lushly-dev/afd/pull/1920):** the
  lane folds each merged slot into one commit on the base, same tree, authored and committed as
  the branch's own commits were, before it validates, so what it pushes and merges is one
  commit; a branch with no commit of its own, with two author addresses, or whose message
  folds to nothing is ejected. **Step 3, the texts, merged in
  [#1956](https://github.com/lushly-dev/afd/pull/1956) just before the switch:** the skills,
  workflow comments and gateway docs describe the rebasing queue; `commit-credit.mjs` names a
  co-author's fix by how the queue merges. **Step 4, switched 2026-11-22 with the owner's
  go-ahead and the queue empty:** AFD allows rebase merges only, and the "main merge queue"
  ruleset's `merge_method` is `REBASE` (only that changed, from `SQUASH`; the repository
  allowed squash merges only before). The deployed gateway's `mergeMethods` for AFD was set to
  `rebase` on 2026-11-23, with its code updated to `main` at `3fe08c00` by the runbook's
  `install.sh` (the replaced file kept as `gateway.json.prev`). The first queue rebases
  (`da923b15` and three others) kept the owner as author, with the enqueuing account as
  committer, unsigned and no ` (#n)` in the subject; `main-credit` passed on each push. Without
  the number botcore's skill-usage audit read every change as `no_pull_request`
  ([#2023](https://github.com/lushly-dev/afd/issues/2023)): `pnpm branch:squash` now ends the
  folded subject with the open pull request's number
  ([#2088](https://github.com/lushly-dev/afd/pull/2088)), until the owner's decision of
  2026-12-22 dropped it ([#5552](https://github.com/lushly-dev/afd/issues/5552)); the lane's half waits, by the owner's
  decision of 2026-11-22, until [#1887](https://github.com/lushly-dev/afd/issues/1887) is
  designed. **Closed 2026-11-23:** the first merge the gateway's App enqueued in AFD,
  [#2400](https://github.com/lushly-dev/afd/pull/2400) by `pr-merge`, landed as `38f5c2bb`:
  author the owner, committer `lushly-factory-gateway[bot]`, unsigned, the subject keeping
  ` (#2400)` from `pnpm branch:squash`, and `main-credit` passed. The App's queued merges keep
  the owner's credit as a session's do.
- **Validation lag ([#2401](https://github.com/lushly-dev/afd/issues/2401)), found 2026-11-23:**
  that `pr-merge`, a second after its `verification-record`, was refused as
  `VALIDATION_MISSING`: GitHub's check-runs list had not yet listed the run, and the lane
  records and merges in that order every time. Fixed in
  [#2403](https://github.com/lushly-dev/afd/pull/2403): the
  gateway keeps its own record of each validation for a week and lets it decide (only it
  writes `factory/verification`); a failure is kept before its check run, a pass after.
  GitHub's list answers for heads with no record in that week. Deployed on the gateway host on
  2026-11-23 at `317accc6`, configuration kept; `gateway-status` answered after.

- **Follow-up (2026-11-20, this session):** a merge that closes a claimed issue leaves the
  claim's `status:in-progress` label on the closed issue, and `issue-release` then answers
  `changed: false` without removing it (removed by hand with `issue-label` on lushly#2706).
  Filed as [#1810](https://github.com/lushly-dev/afd/issues/1810), fixed in
  [#2157](https://github.com/lushly-dev/afd/pull/2157). `gateway-status`'s credential ages and
  GraphQL budget ([#1833](https://github.com/lushly-dev/afd/issues/1833)) landed in
  [#2303](https://github.com/lushly-dev/afd/pull/2303). Both run on the gateway host since the update
  to `3fe08c00` on 2026-11-23.
- **Next, in order:** the lanes reporting their health: Lushly's `merge-lane.mjs`, which runs
  on the gateway host already, calling `lane-heartbeat` (Lushly's side,
  [lushly#2392](https://github.com/lushly-dev/lushly/issues/2392), coordinated with its
  foreman, with a `/heartbeat` token issued only after it merged and the lane reloaded
  cleanly; it merged and reloaded on 2026-11-25, and reports since 2026-11-27, below), and
  botcore's lane once it runs for AFD; the factory plugin on the gateway (the
  lane loop landed in #1295; `feat/factory-lane-loop` is stale); Lushly's side ([lushly#2392](https://github.com/lushly-dev/lushly/issues/2392));
  the process files and the two process checks. Superseded on 2026-11-29 by the sub-issues filed
  below.

- **Filed 2026-11-29:** AFD's remaining work for G1 to G4, as sub-issues of #1550, one line
  each. Lushly's side of G1 stays in [lushly#2392](https://github.com/lushly-dev/lushly/issues/2392),
  and G5 is specified when G4 exits unless the owner ranks it earlier.

  - G1: the factory's GitHub port and claims through the gateway, [#3464](https://github.com/lushly-dev/afd/issues/3464) (merged in [#3645](https://github.com/lushly-dev/afd/pull/3645)).

  - G1: the cells' read-only token and hooks, [#3465](https://github.com/lushly-dev/afd/issues/3465) (merged in [#3557](https://github.com/lushly-dev/afd/pull/3557)).

  - G1: the gateway's routes over MCP, [#3466](https://github.com/lushly-dev/afd/issues/3466) (merged in [#3525](https://github.com/lushly-dev/afd/pull/3525)).

  - G1: AFD's lane reporting its health and taking sessions' hand-offs, [#3467](https://github.com/lushly-dev/afd/issues/3467) (merged in [#3682](https://github.com/lushly-dev/afd/pull/3682)).

  - G1: AFD's process files, [#3468](https://github.com/lushly-dev/afd/issues/3468) (merged in [#3684](https://github.com/lushly-dev/afd/pull/3684)).

  - G1: the exit run, [#3469](https://github.com/lushly-dev/afd/issues/3469).

  - G2: [#3470](https://github.com/lushly-dev/afd/issues/3470).

  - G3: [#3471](https://github.com/lushly-dev/afd/issues/3471), ~~which also waits on owner question 5~~ (answered 2026-11-30: polling with conditional requests).

  - G4: [#3472](https://github.com/lushly-dev/afd/issues/3472).

  - Operations: the gateway installable and operable on Linux, so it can move from the always-on
    Mac to the Linux lane host, [#3892](https://github.com/lushly-dev/afd/issues/3892) (~~in review
    in #3898; the cut-over is the owner's~~; superseded 2026-12-03: merged in #3898 and cut over,
    session log).

- **Not done:** every milestone below. Superseded on 2026-11-30: each milestone's row below
  gives its state.

## Milestones

| Milestone | State | Jobs | Process files changed |
|---|---|---|---|
| G0: stand it up | Landed in AFD 2026-11-30 (`process.json`, [#3529](https://github.com/lushly-dev/afd/pull/3529)); Lushly's half landed 2026-11-30 in [lushly#3214](https://github.com/lushly-dev/lushly/pull/3214). Before that: the App created and installed 2026-11-15; the adapter ([#1290](https://github.com/lushly-dev/afd/pull/1290)); the service on the gateway host with its key, service user and start at boot, installed 2026-11-19; test writes for every write permission 2026-11-20 and 2026-11-21; credit settled 2026-11-21 (rebase, done in Lushly; AFD in [#1809](https://github.com/lushly-dev/afd/issues/1809)); the runbook; exit met 2026-11-21 (`gateway-status` on each route from the gateway host, the laptop and the Windows machine after a restart of the gateway host); the rate-limit replay 2026-11-23; ~~open: the two process checks, which G1 builds, so `process.json` keeps G0 unlanded~~ (superseded: both run in both repositories since 2026-11-27, so G0 is marked landed without waiting for G1, by the owner's decision of 2026-11-30) | — | AFD: `docs/operations/factory-gateway.md` and `SETUP.md` ([#1834](https://github.com/lushly-dev/afd/pull/1834)). Lushly: `SETUP.md` ([lushly#2707](https://github.com/lushly-dev/lushly/pull/2707), [lushly#2782](https://github.com/lushly-dev/lushly/pull/2782), [lushly#2809](https://github.com/lushly-dev/lushly/pull/2809), which names `gateway-status`; merged by the gateway by rebase as `482ee117`, the owner its author) |
| G1: one writer (MVP) | Landed 2026-12-04 (`process.json`, [#4124](https://github.com/lushly-dev/afd/pull/4124) for [#3469](https://github.com/lushly-dev/afd/issues/3469)); Lushly's half merged 2026-12-04 in [lushly#3416](https://github.com/lushly-dev/lushly/pull/3416) (`e378522a`). Exit runs: Lushly's 2026-12-03, AFD's 2026-12-04 with [#3279](https://github.com/lushly-dev/afd/issues/3279) (session log). Before that: in progress since 2026-11-14: botcore host changes ([#1230](https://github.com/lushly-dev/afd/pull/1230)) and the command skeleton against a fake GitHub ([#1232](https://github.com/lushly-dev/afd/pull/1232)), all fifteen jobs passing, both merged 2026-11-15; job 16 (a stopped lane) added and passing 2026-11-24; job 17 (issue types and parents, `issue-set`) added and passing 2026-11-27; Lushly side tracked in [lushly#2392](https://github.com/lushly-dev/lushly/issues/2392); AFD's pieces in [#3464](https://github.com/lushly-dev/afd/issues/3464) to [#3469](https://github.com/lushly-dev/afd/issues/3469) | `mvp` (01–11, 15–17) | AFD: `AGENTS.md` (`factory gateway`), `.claude/skills/triage-issues/SKILL.md`, `.claude/skills/triage-issues/references/epics.md`, `.claude/skills/prepare-pr/SKILL.md`, `.claude/skills/start-session/SKILL.md`, `.claude/skills/run-fleet/SKILL.md`, `endpoints/botcore/plugins/botcore-factory/src/botcore_factory/docs.py` and `scripts/issue-claim.mjs` ([#3684](https://github.com/lushly-dev/afd/pull/3684), for #3468); `.claude/settings.json` ([#3557](https://github.com/lushly-dev/afd/pull/3557), with [#4019](https://github.com/lushly-dev/afd/pull/4019)); `.mcp.json` ([#3525](https://github.com/lushly-dev/afd/pull/3525)). Lushly: the sixteen files its manifest lists for G1, moved onto the gateway in [lushly#3248](https://github.com/lushly-dev/lushly/pull/3248) (the claim script, the lane's steps, the skills, `AGENTS.md`), with `epics.md` added to the list in lushly#3416 |
| G2: review as a record | Landed 2026-12-09 (`process.json`, [#4798](https://github.com/lushly-dev/afd/pull/4798) for [#3470](https://github.com/lushly-dev/afd/issues/3470)); Lushly's half merged 2026-12-09 in [lushly#3949](https://github.com/lushly-dev/lushly/pull/3949) (`a560b8d7`). Exit: the `records` scenario passes; AFD's lane head on [#4795](https://github.com/lushly-dev/afd/pull/4795) (`b1e05a782`) carries `factory/review` across a clean rebase onto main, and Lushly's lane PRs since 2026-12-06 carry it, most across the lane's merge of main; Lushly's pre-queue guard enforces it (`LUSHLY_REVIEW_ENFORCE=1`); no skill in either repository asks for the hand-written table (AFD's `prepare-pr` takes the review section from `findings.mjs render`, and Lushly's PR body keeps only the short notes the record cannot hold). AFD does not require `factory/review` (owner, 2026-12-06). Open: G2's amendment, each writer its own credential ([#4365](https://github.com/lushly-dev/afd/issues/4365)), with its own exit; G2 lands on its original exit (owner, 2026-12-08, Owner decisions), and the amendment's progress is in its entries below. Before that, from 2026-12-05: the gateway's `review-record` refuses a passing self-review alone and serves the session route; `factory-cell`'s `review-record`; the lane and `lane-enqueue` read `review-get` with `review_source = "gateway"` (merged 2026-12-05 as [#4257](https://github.com/lushly-dev/afd/pull/4257), `85d815b`; the gateway on the lane host runs it). AFD's `botcore.toml` sets `review_source = "gateway"` and `prepare-pr` records only through the gateway (merged 2026-12-06 as [#4376](https://github.com/lushly-dev/afd/pull/4376), `7687042`). `review-code` names `review-record` through Botcore's code-reviewer skill (merged 2026-12-06 as [#4420](https://github.com/lushly-dev/afd/pull/4420), `f9f2d4f`). Lushly's side merged 2026-12-06 (lushly#3789, `22c7fb0`), and the first live `factory/review` was published 14:39:53Z. A review carries across a lane's clean merge of main (branch `t3/factory-gateway-g2-review-carry`), and across a clean rebase onto main, as AFD's lane makes ([#4595](https://github.com/lushly-dev/afd/issues/4595), branch `t3/gateway-carry-rebase-4595`). ~~Open: `factory/review` required in Lushly, `prepare-pr`'s pull-request body review section and the exit run~~ (superseded 2026-12-09: all three done, above; in Lushly `factory/review` is enforced by the pre-queue guard, not a GitHub-required check). | `records` (12) | AFD: `.claude/skills/prepare-pr/SKILL.md` ([#4376](https://github.com/lushly-dev/afd/pull/4376)), `.claude/skills/review-code/SKILL.md` ([#4420](https://github.com/lushly-dev/afd/pull/4420)). Lushly: `.claude/skills/review-code-lushly/SKILL.md`, its `references/review-lanes.md`, `.claude/skills/prepare-pr/SKILL.md` and `scripts/check-review-lanes.mjs` (lushly#3789), and the lane's admission on the gateway record (lushly#3832) |
| G3: events, not polling | AFD implementation merged in [#5066](https://github.com/lushly-dev/afd/pull/5066). Exit remains open under [#3471](https://github.com/lushly-dev/afd/issues/3471) for the Lushly process changes, gateway deployment and a live fleet check. | `events` (13–14) | AFD changes in [#5066](https://github.com/lushly-dev/afd/pull/5066) |
| G4: no credential outside the door | Open ([#3472](https://github.com/lushly-dev/afd/issues/3472)). An amendment is proposed at Loam OS M1's exit, pending the owner's acceptance: Loam OS meets the validation half's install, tests and coverage, and the hook-free push (superseded 2026-12-06: accepted by the owner as worded for AFD's lane, see [Owner decisions](#owner-decisions); [the proposal](factory-gateway.proposal.md#g4-no-credential-outside-the-door), [the report](../loam-os/STATUS.md#2026-12-06-step-13s-report-the-exit-on-the-lane-host)) | unit tests and the exit | — |
| G5: sessions through the door | Not specified; specified when G4 exits unless the owner ranks it earlier | — | — |

## Owner decisions

| Date | Decision |
|---|---|
| 2026-11-14 | The gateway lives in `botcore-factory`; it runs on the always-on machine; it is built as an MVP and then milestones, each updating the skills, tools and `AGENTS.md` that use it as it lands; the proposal goes in `active/` |
| 2026-11-15 | Work that reaches GitHub is credited to the owner as its main contributor: the commits the gateway pushes and merges carry his authorship, whichever account opens or merges the pull request. The gateway refuses a commit he did not author and merges by each repository's method; G0 tests how an App's squash merge is credited in Lushly. Agents are listed with an email-free `Assisted-by:` trailer, enforced in both repositories' `ci-ok` |
| 2026-11-15 | Setup for other people waits until there are other people: the project has one developer and no second account to test with. G4 stays the last milestone |
| 2026-11-15 | Interactive sessions hand their branches to the lane through the gateway (the `/session` route's queue push, in G1) instead of merging them themselves; documentation-only pull requests may still merge directly. Prompted by `main` moving under running validations in Lushly. Superseded in AFD by the decision of 2026-12-06 |
| 2026-11-15 | The lane runs on the gateway host beside the gateway: the laptop is not always on. `gateway-status` reports the lane |
| 2026-11-21 | Factory merges keep the owner as the commit's author by rebase: the gateway rebase-merges one commit he authored, in both repositories, after a squash by the App credited the bot (lushly#2707). He accepted that rebase merging is allowed in both repositories and that AFD's merge queue then rebases every pull request, a session's included, so a branch of several commits is squashed to one before it is queued. Tested in Lushly before anything changed in AFD ([#1809](https://github.com/lushly-dev/afd/issues/1809)) |
| 2026-11-26 | The gateway sets an issue's type and parent in G1 ([#2515](https://github.com/lushly-dev/afd/issues/2515)): `type` and `parent` on `issue-create`, and `issue-set` to change or clear them, so the foreman's and owner's epic writes in `references/epics.md` move with G1's other triage writes; a session that opens an epic stays on `gh` until G5, by the rule of 2026-11-15. Drafted in the proposal; implementation and its job in [#2729](https://github.com/lushly-dev/afd/issues/2729) |
| 2026-11-30 | For G3's events, the gateway polls GitHub with conditional requests, not GitHub webhooks through Tailscale Funnel (the proposal's question 5), so the gateway host keeps no public endpoint ([#3471](https://github.com/lushly-dev/afd/issues/3471)). G0 is marked landed in `process.json` now that both repositories' process checks run, without waiting for G1's exit |
| 2026-12-04 (UTC, as #4047 records it) | The foreman may take a pull request out of the merge queue and do nothing else with a merge: `pr-dequeue` on the `foreman` route, bound to the head it read, while `pr-merge` stays the lane's and owner's ([#4047](https://github.com/lushly-dev/afd/issues/4047)). Prompted by lushly#3293, which sat in Lushly's queue with a known test fault that every group built on it would fail |
| 2026-12-06 | In AFD, interactive sessions land their own pull requests through GitHub's merge queue again (`prepare-pr` full mode), replacing the session hand-off of 2026-11-15; the lane keeps factory cells and the Loam OS test branches that must validate in a machine. The lane validates one branch at a time in a machine, about 3.5 hours each, and its backlog had reached two to three days, while GitHub's merge queue landed pull requests in a median of 11 to 20 minutes. `main` moving under a running lane validation is accepted: pull requests already reached `main` through the merge queue while cells validated, the lane re-validates a branch when `main` changes one of its inputs (`rerun main-moved`), and the merge queue re-runs every gate on the rebased commit. Lushly, whose lane hands to GitHub's merge queue after its pre-queue check, is unchanged |
| 2026-12-06 | Accepted the G4 amendment proposed at Loam OS M1's exit ([#4450](https://github.com/lushly-dev/afd/pull/4450), [#2925](https://github.com/lushly-dev/afd/issues/2925)) as worded: for AFD's lane, Loam OS meets install, tests and coverage in a credential-free machine plus the hook-free push; regeneration during a merge, Lushly's lane, per-agent OS users, G4's other builds and the cell-side exit half remain under G4 |
| 2026-12-08 (relayed through Focus) | Retire the shared `cell.token` and give each writer its own credential ([#4365](https://github.com/lushly-dev/afd/issues/4365)). Write the change into the proposal and its plan before building, and ask the owner before rotating or revoking any live secret. Written as G2's amendment ([the proposal](factory-gateway.proposal.md#g2-review-as-a-record)); the cell-token build moves there from G4 |
| 2026-12-08 (relayed through Focus) | The ask-first rule for live secrets covers only tokens issued with `factory-gateway-admin`, the shared `cell.token`s among them. The writer tokens the gateway issues and revokes itself are excluded ([#4365](https://github.com/lushly-dev/afd/issues/4365)). Proceed with step 1 of the writer rollout, with the new checks off |
| 2026-12-08 (relayed through Focus) | Mark G2 landed in both repositories once a carried `factory/review` is confirmed on an AFD lane push, without waiting for G2's amendment ([#4365](https://github.com/lushly-dev/afd/issues/4365)), which keeps its own exit |
| Open | The six questions in [For the owner](factory-gateway.proposal.md#for-the-owner), the ranking of the jobs first |

## Session log

### 2026-12-20 · [#5456](https://github.com/lushly-dev/afd/issues/5456) check-only walkthrough mode

PR #5460, branch `t3/factory-installed-app-capability-check`. The issue stays open: this is its first step,
offline only. Nothing was probed, uploaded or deployed.

- **Added.** `evidence-publish` takes `check_walkthrough {pr, pilot?}`. After the usual claim and
  holder checks it reads the pull request and its artifacts, writes nothing and reports the artifact
  read, the document publication and the native attachment apart (`gateway/walkthrough.py`,
  `gateway/pull_artifacts.py`). Image publishing is unchanged.
- **What counts.** Only the App's own `UI walkthrough` for the tested, current head of the holder's
  open pull request. An attachment also needs a pilot's receipt, which is the caller's word, so it is
  at most `reported`. Saved Markdown whose clip failed or is missing is refused
  `WALKTHROUGH_PARTIAL`. A check takes no write lock, and the audit of writes leaves it out.
- **Open.** Whether the App's installation token can upload a clip outside Actions. GitHub's public
  documents do not say, and the pilot recorded so far was a signed-in user's upload. It needs an
  authorized pilot; until then `uploads` is `off` and the alternative is stills plus the coverage
  and gap in the pull request. How GitHub names an App as an artifact's creator is also only assumed
  (the bot's login, as elsewhere); a different name reads as `unproven`, never as support.
- **Not started.** The publish itself: the scoped target, temporary H.264 storage and cleanup, and
  the upsert of the same artifact.

### 2026-12-19 · [#5040](https://github.com/lushly-dev/afd/issues/5040) writes held through a Linux update

Branch `t3/factory-gateway`, [PR #5417](https://github.com/lushly-dev/afd/pull/5417). The approach is
[recorded on the issue](https://github.com/lushly-dev/afd/issues/5040#issuecomment-7866077852).
This is engineering and isolated tests only: nothing was deployed, run live or changed on a host.

- **Failing case first.** The fleet's 2026-12-13 run (`52efd1f` on
  `fleet/5040-offline-updater-proof-r26-g4`, kept on ghostwheel) ran the real
  `install-linux.sh`. A write admitted after the lane drained but before the stop was interrupted
  by the stop, and the updater still exited 0. That is an interruption with no safe refusal and
  no verified recovery. The write stayed journaled as pending, so permanent loss is not shown.
  The new harness reproduces this against `origin/main`'s script at `25fd598`: the stop cut off
  `W-after-drain`, which was still in flight.
- **Gateway.** A new `gateway/maintenance.py` adds a hold, `data/maintenance/hold.json`,
  written through `factory-gateway-admin maintenance hold|release|status|wait`.
  - Under a hold, `_writer` refuses every write before it reads anything:
    `GATEWAY_UNAVAILABLE` with `details.reason: "maintenance"` and `outcomeKnown: true`. Bundle
    uploads and `gateway-wait`'s delivery cursor are admitted the same way.
  - Two background writers wait for the hold to lift: the startup security-review replay and the
    wake loop's pending-merge reconcile.
  - `gateway-status` shows `maintenance` while a hold is in place.
  - The service writes `data/maintenance/ack.json` every second. It names the hold it sees, its
    PID, the `REVISION` it started as and its writes in flight. A write is counted before it
    reads the hold, so a drained acknowledgment cannot miss one.
- **Updater.** Before anything changes, `install-linux.sh` checks three things:
  - no hold an earlier run left is in place;
  - the running release has its `REVISION` and its Python runs;
  - the running release answers `maintenance status` with the hold's status. A release older than
    the hold, a failed probe or an answer that is not the hold's status is refused before
    anything is built, held or stopped. The script has no flag that stops such a release anyway:
    by the Factory Manager's review of 2026-12-19, it fails closed.

  It then places the hold. Unless systemd reports the service inactive or failed, it waits up to
  120 s for a drained acknowledgment from the service's own PID, as the revision `app` named.
  Only then does it stop the service, and it counts the stop done only once systemd reports it.
  The process that answers 401 must acknowledge the hold as the exact staged revision, and then
  its lifting. If it does not, the run goes back to the release that ran before, with the
  configuration and unit that release ran under, read for its port again, and proves that release
  the same way before work resumes. A run interrupted before the stop lifts only its own hold.
  Any other run that cannot prove a release keeps the hold, names the hold actually in place, and
  keeps the replaced configuration and unit as `.before` copies. A signal just after the switch
  keeps the release `app` names. The runbook's "Recover a held update" gives IT the recovery
  steps, and accepts only a release that acknowledges the hold.
- **Verified 2026-12-19** from `endpoints/botcore/plugins/botcore-factory`:
  - `uv run --frozen pytest -q tests/test_gateway_maintenance.py` passed 31 tests: the refusal
    writes nothing and the retry is delivered once, uploads and the delivery cursor held, the
    in-flight count and its race with the hold, deferred work, the paused background writers, ack
    acceptance, the revision read once at start, and the admin CLI.
  - `tests/test_gateway_linux_update.py` passed 27. These run the real `install-linux.sh` in a
    temporary root with stub host tools and a synthetic service process that uses the real
    module. The cases: a write in flight drains, and one after the drain is refused and later
    delivered once; a write that never drains stops nothing; a missing `REVISION`, a broken Python
    or a dangling `app`; a hold left by an earlier run; a running release that cannot hold
    writes; a stale drained acknowledgment; a new release that does not answer, does not
    acknowledge or reports another revision, each rolled back with the configuration and unit put
    back; a rollback that cannot be proved keeps the hold; and an interruption before and after
    the stop. A release that cannot hold writes, or whose probe fails or answers something else,
    is refused with no switch, in five cases. The review added: a drain counts only from the
    release `app` named; a stale drained acknowledgment of the run's own hold; a state systemd
    fails to report is drained; a hold another placed after the check is named and kept; the restored unit's port
    is read again; one process must both answer and acknowledge; a lifting never acknowledged is
    not reported as resumed; a write whose reply was lost drains before the stop and its retry
    finds the kept data, after an update and after a rollback; and a signal just after the
    switch keeps the release.
  - A refused write is known not to have run, so repeating it is safe. A write whose reply was
    lost before the hold is a separate case: the existing read-back and dedupe recovery covers
    it, as #5016's offline reconciliation (#5042) proves. The updater's part is tested here:
    the write drains before the stop and the data directory is kept, with a synthetic service
    standing in for the gateway's dedupe.
  - `tests/test_gateway_linux.py` and `tests/test_gateway_listen.py` still pass.
- **Not done.** No live run and no deploy. The Factory Manager found the release on ghostwheel at
  11:54 UTC on 2026-12-19 to be `09b27a02a5`, active since 2026-12-17. It predates the hold, so
  this updater refuses to update it. (`cb243290c` is only the #5016 fixtures' prior revision.)
  Moving it onto the hold is separate IT work that needs its own authorization: a quiet period
  alone does not prove a safe drain. Lane-side acknowledgments were left out: the lanes reach
  GitHub only through the refused writes. The macOS `install.sh` is unchanged. The Linux import
  and reconfigure scripts still stop with no drain:
  [#5416](https://github.com/lushly-dev/afd/issues/5416).

### 2026-12-18 · [#5383](https://github.com/lushly-dev/afd/issues/5383) API writes in argument lists

[PR #5384](https://github.com/lushly-dev/afd/pull/5384) updates the shared process checker to recognize
REST writes in literal argument arrays, including multiline calls. The offline prequeue status
fixture passed through the old checker and now fails at the line containing the API subcommand.
`node --test scripts/check-process.test.mjs` passed all 25 tests. `node scripts/check-process.mjs`
passed on AFD with no new writers. The downstream sync and status writer disposition remain
with [Lushly #3446](https://github.com/lushly-dev/lushly/issues/3446).

### 2026-12-17 · #5373 overlapping writes

Merged in [#5375](https://github.com/lushly-dev/afd/pull/5375) from `t3/bound-claim-queue-overlap`. The approach is
[recorded on the issue](https://github.com/lushly-dev/afd/issues/5373#issuecomment-7822156021).

- **Cause.** `commands._writer` held `GatewayState.lock` across a write's GitHub calls. A
  keyed `issue-create` reads labels, issue types and the parent, scans every open issue for
  its dedupe key, then creates, reads the new issue's id and attaches it. All of that ran
  under the one lock, so each claim behind it waited.
- **Change.** `gateway/write_gate.py`. `writeOverlap` (1 to 8, default **1**) lets up to that
  many `issue-claim`, `issue-release` and `issue-create` calls have GitHub calls in flight at
  once. Each holds the keys it names: `(repo, issue, n)` for every claimed or released issue
  and `(repo, dedupe, key)` for a keyed filing. All of a write's keys are taken together.
  Admission is first come, first served. A later write passes an earlier waiting one only
  when they share no key. One place is kept for claims and releases. A reserved-transition
  claim and every other write still run alone. A keyed write's reads, decisions and records
  still run one at a time under `state.lock`, and only its GitHub calls release the lock.
  Code outside a keyed write (other writes, the merge-time claim release, the retained-scope
  fence, the recovery checkpoint, the lock's readers) waits until no keyed write is in
  flight, as it waited for the one write before. `ordinary_claim.dispatch` now undoes only
  the maker records its batch sealed. Writes run on threads of their own, outside the event
  loop's bounded pool, so one waiting at the gate never holds the worker a later claim needs
  to reach it. `lane-heartbeat`, which changes only gateway state and makes no GitHub call,
  holds no key and no longer runs alone. The fake GitHub serialises its own changes and file
  writes. The GitHub App keeps the id from a create's reply, so the attach that follows makes
  one fewer `GET`.
- **Client.** `scripts/issue-claim.mjs` waits 150 s for `issue-claim` and `issue-release`
  (60 s for other calls). When its own call goes unanswered (`GATEWAY_UNAVAILABLE`), it reads
  each issue back through `issue-get`. It reports the claim only when every issue shows this
  holder, a lease the call set and `status:in-progress` as its only status label. Otherwise,
  and after any failure the gateway answered, it reports the outcome as uncertain and says to
  retry the same claim. It never repeats the call itself.
  Botcore's `HostClient` keeps 330 s.
- **Measured** with the deterministic fake transport in `tests/gateway_virtual_time.py`
  (virtual seconds per GitHub call: full issue scan 18, create 2, attach 1, issue types 1,
  other 0.5). Four keyed filings under one parent were interleaved with four claims on
  unrelated issues, arriving every 0.5 s, and both runs made the same 44 GitHub calls:

  | | `writeOverlap` 1 (before) | `writeOverlap` 3 |
  |---|---|---|
  | Slowest claim, arrival to answer | 98.5 s (queue wait 96.0 s) | 7.0 s (queue wait 4.5 s) |
  | Slowest filing | 96.5 s | 44.0 s |
  | Whole burst | 102.0 s | 47.0 s |
  | Most writes admitted at once | 1 | 3 (two filings, one claim) |

  A claim's own GitHub time was 2.5 s in five calls and a filing's 23 s in six, in both runs.
  Serially, three of the four claims passed the 60 s client deadline and still landed, which
  matches the receipts.

  Every other write still runs alone, which limits the gain. With one `issue-label` added at
  1.25 s, the slowest claim took 100.5 s serially and 27.5 s at `writeOverlap` 3. The label
  waits for the two filings in flight, and the claims behind it wait for the label. That is
  still inside the 60 s deadline, but a burst with several such writes would come closer to
  it.
- **Verified 2026-12-17.** From `endpoints/botcore/plugins/botcore-factory`,
  `uv run --frozen pytest -q tests/test_gateway_write_overlap.py` passed 24 tests:
  - the serial reproduction and the overlap comparison, with identical trips and remote
    time, both deterministic, with and without an exclusive write in the burst;
  - a claim behind a blocked claim on one event loop with a one-worker pool, which leaves an
    unrelated claim free to finish;
  - one winner among six claims on one issue at overlap 1 and 3;
  - overlapping multi-issue claims, all or none, without deadlock;
  - one issue for three filings under one dedupe key;
  - a dropped label write and a dropped attach, each finished by the same call;
  - a restart after a lost marker reply, which reconciles from the saved intent;
  - the write budget refusing whole;
  - no lost `writes`, `claimMakers`, pending or journal entries, and a gapless journal
    `seq`;
  - the gate's key, fairness and kept-place rules, and the lock's outsider and insider
    rules, including a waiting outsider holding back new keyed writes.

  `tests/test_github_app.py` passed 100 tests (one new) and `node --test
  scripts/issue-claim.test.mjs` passed 43 (six new). Separately, a one-off run on the final
  code with the default set to 3 passed 1453 gateway, claim, hand-off and lane tests
  (`-k "gateway or github_app or real_gateway or claim or handoff or lane_merge"`). That
  setting is not committed, and the default stays 1.
- **Not done.** Other single-issue writes (`issue-label`, `issue-comment`, `issue-set`)
  still run alone (see Measured). Repository label and issue-type reads are not batched: each
  create already reads each once. The dedupe scan stays a full plain scan, because search lags writes and
  would break a retry's dedupe. Lushly's project linkage is not done in the gateway. Release
  and filing clients in Lushly are unchanged (follow-up below).
- **Rollout and rollback.** These belong to IT, after merge. Setting `writeOverlap` to 3 in
  `gateway.json` turns overlap on. Leaving it out or setting 1 turns it off. The state format
  does not change, so a revert needs no migration.

### 2026-12-14 · [#4365](https://github.com/lushly-dev/afd/issues/4365) step 3 local checks (PR [#5189](https://github.com/lushly-dev/afd/pull/5189))

Steps 3–5 remain open. From `endpoints/botcore/plugins/botcore-factory`,
`uv run --frozen --extra dev pytest -q tests/test_{writer_wiring,gateway_reviews,gateway_writers}.py`
passed 144 tests. The wiring tests cover writer selection, renewal and hand-off. The review
tests cover initial admission. The audit example counts one shared review and zero queue
pushes, leaving a successful writerless queue push untested in that example.

Twenty-seven additional cases passed in temporary fixtures, outside the committed suite.

- One writerless session queue push incremented `withoutWriter.queuePushes` to one
  and left the review count at zero in the fake gateway.
- With `writers.required` off and matching cell and session records, a clean AFD-style rebase and a clean Lushly-style
  merge selected the original head, branch and full writer record for `factory/review`.
  The fixtures seeded the record and pushed the result through the fake gateway's Git mirror.
  With writers required in the fixture, both paths published success for a matching cell
  record, failure for a missing writer and no check for a mismatched record or writer branch.
- In Botcore's `running` lane fixture with `review_writer = "bound"`, move main once to
  force a rerun, then change the review and move main again. For each entry kind, the lane
  kept the queued branch, head and session flag with an unchanged writer or a new writer ID
  of the same branch and kind. It ejected a mismatched record branch, writer branch, wrong
  kind or missing writer. The check runs at admission to a slot. In two separate cases,
  changing the writer branch during the rerun with main held steady still let the fixture
  open a PR for either entry kind.

Lushly's own retry logic and the full path from issuance through a retry in each deployed
adapter remain unverified locally. Factory Manager still needs evidence for the
[rollout](factory-gateway.proposal.md#g2-review-as-a-record).

1. **Step 3.** Confirm every foreman identifies its machine as `foreman@<host>`. For AFD
   and Lushly, show cell and session activity with scoped writers on the queued branch,
   including reviews and queue pushes across retries.
2. **Before step 4.** Give the dates and fleet activity for three days with no writes by
   shared `cell@<host>` actors across both repositories. Check all writes because
   `withoutWriter` counts only successful reviews and queue pushes. Revoking shared tokens
   and removing host files require prior owner approval.
3. **Before step 5.** Show both repositories' audit coverage and zero writerless reviews
   and queue pushes by any actor. Check session inbox hand-offs separately because
   `withoutWriter` excludes `ref-publish` to `refs/factory/inbox/*`. Confirm each used a
   writer and that `writer-list` shows no active session writer without an instance.
   After enforcement, verify the #4829 `WRITER_REQUIRED`
   refusal. No live audit or rollout action was part of these checks.

### 2026-12-13 · #5085 private recovery checkpoint (merged in #5102)

The offline fixture restores the retained commit and tree in an empty repository
after removing the source and upload. It compares the complete #5075 transition
with an independent digest, generation, claim incarnation and revision. The reopened
lane supplies its committed timestamp and #5090 pin. Both status views still
show an occupied seat before independent finalization. A terminal,
unreferenced checkpoint can be replaced with a digest that prevents reuse.
Uncertain outcomes retain the objects. No production reader or route is enabled.

The checkpoint suites passed 20 cases, including cross-cell conflicts, changed
runs and heads, incomplete publication, lost replies, unrelated work and cleanup.
From the factory plugin, run `uv run --frozen pytest -q tests/test_gateway_recovery_checkpoint.py tests/test_gateway_checkpoint_*.py`.

- 2026-12-13, [#5076](https://github.com/lushly-dev/afd/issues/5076), isolated
  [retained assignment write protection](retained-scope.md) in
  [#5096](https://github.com/lushly-dev/afd/pull/5096). The gateway serializes
  protection with write effects and preserves uncertain work through restart. Only the
  matching committed resumption with reacquired capacity can remove protection.
  Tests use synthetic authority. No command or production supplier is installed.
  Recovery checkpoints, direct writes and execution controls remain separate.
  Integration on #5088 checks the resolved claim before a forced release, both
  ends of a pending push and each affected review target. An unrelated revocation
  can progress while the protected target stays queued. The seven regressions
  failed before correction. A further restart regression exposed a resume deadlock.
  Review requests now retain their original ordering against prior fences so only
  deferred targets wait for resume. All 86 retained-scope cases passed with
  `uv run --frozen pytest -q tests/test_gateway_retained*.py` in the factory plugin.

- 2026-12-13, [#4012](https://github.com/lushly-dev/afd/issues/4012), synthetic attach contract.
  The fixture command accepted another launch on the same thread and instance.
  `tests/test_attach_launch_identity.py` keeps that control and exercises a proposed
  one-use comparison against an independent expected environment, thread and run.
  The foreman needs to retain the local `delegate_task` result (`childThreadId` and
  `childRunId`) together with the execution environment from trusted launcher context.
  For remote delegation, the parent record supplies `remoteChild.runId` for its child.
  Today's attach command carries the thread and omits the launch run. Neither a caller
  assertion nor the latest run or thread settings can replace that receipt.

  The isolated comparison in `tests/test_attach_current_attempt.py` pins the initial
  attempt and rechecks it at attachment. AFD still needs an isolated authenticated
  adapter for `orchestration.getThreadProjection` with `runs` and `attempts`. On the
  independently bound environment and thread, require the exact current nonterminal
  run, its `activeAttemptId` and that attempt's current `providerInstanceId`. A matching
  history row cannot authorize attachment after a retry, even on the same instance.
  The synthetic model uses two distinct read times and a shared in-memory spent set.
  It establishes neither durable exclusion nor permission to use the broader read scope.
  Claude-only staffing continues. No production attachment or provider change.
  From the factory plugin, 90 isolated tests passed with
  `uv run --frozen pytest -q tests/test_attach_current_attempt.py tests/test_attach_launch_identity.py tests/test_attach_opaque_thread.py tests/test_cell_instances.py`.

- 2026-12-13: offline verification of one enrolled attempt
  ([#5081](https://github.com/lushly-dev/afd/issues/5081)).
  - The trusted adapter in `gateway/enrollment.py` snapshots independently authenticated
    enrollment before issuing a challenge. It consumes one reply, checks the exact signed
    caller and holder, then checks enrollment and freshness again. An authentic refusal
    remains a refusal. Only the ordinary redacted verdict may leave the trusted boundary.
  - The reader must supply a schema-validated, current acquisition and complete assignment
    evidence independently of the caller. No reader or transport is installed. This proof
    grants no execution rights, changes no route and leaves deployment separate.
  - Verified both scopes with the isolated gateway harness using
    `uv run --frozen pytest -q tests/test_verifier_enrollment.py`.

- 2026-11-14: proposal, fifteen jobs and fixtures written and checked. Three readers walked them
  (the people, the job list, the calling agent, each with Opus 5.5 at medium effort); the revision
  that followed is recorded in the proposal's
  [Walking the paths](factory-gateway.proposal.md#walking-the-paths). Checks rerun after it.
- 2026-11-14: one independent review (Opus 5.5, high effort): 3 blockers, 9 improvements and 6
  nits, all fixed in the same pull request except one nit declined: a scenario for
  `VARIABLE_NOT_ALLOWED`, since `variable-set` belongs to the factory's job 02 and has no job here.
  A focused pass by a second fresh reviewer (Opus 5.5, high effort) then verified the fixes: eight resolved, four partly, with
  four new improvements and five nits; all were fixed. See the proposal's
  [Review](factory-gateway.proposal.md#review). Checks rerun after it: 15 files, 70 steps.

- 2026-11-14: proposal merged as #1222 (`57397cdb`). A new session on the always-on Mac took the work
  over from the proposal session on the Windows machine. Overlap check against open AFD pull requests and the four
  branches in flight on the Windows machine, read 2026-11-14:
  - `feat/botcore-host-catalog` merged as #1181 (plugin policies, input schemas in the catalog,
    named refusals), `feat/factory-plugin-intake` as #1183 and `feat/factory-plugin-queue` as
    #1185. These are on `main`; the host changes build on them.
  - `feat/factory-lane-loop` (`1ba67bb3`, 2026-11-13) is pushed with no pull request. It changes
    `botcore-factory` (the lane process, loop, hosts and report, and a rewrite of
    `real_world.py`), the root `botcore.toml`'s `[plugins.factory]` keys, and the software
    factory's scenario 10 with two new fixtures; it does not touch botcore's host. The gateway is added as new modules so the two do not
    collide; its claims, queue push and lane steps move onto the gateway after it lands.
  - No open pull request touches `endpoints/botcore/`.
  - So this work does the host changes once, for the gateway and the factory's Phase 1 together
    (the follow-up below).
- 2026-11-14: [#1230](https://github.com/lushly-dev/afd/pull/1230) opened with botcore's host
  changes 1, 2, 5 and 6. `pnpm verify` caught that a default kebab-case rename broke Alfred's
  host (56 tests), so names became opt-in; two independent reviews (Opus 5.5, high) found a
  crash on unresolvable type hints and Alfred choosing targets by the spelling called, both
  fixed. Its gates pass (botcore 782 tests, the factory plugin 229, Alfred 130, Health).
- 2026-11-14: the G1 skeleton, [#1232](https://github.com/lushly-dev/afd/pull/1232), stacked on #1230. Verified with
  `uv run --frozen pytest tests/test_gateway_scenarios.py` in `botcore-factory`: all fifteen
  jobs pass through AFD's TypeScript scenario runner (`scenarios/run.mjs`, now shared with the
  factory's jobs: `FACTORY_HARNESS` picks the harness and `FACTORY_SCENARIO_ENV` each job's
  route), each on the route its header names. Job 13 runs on the foreman's route throughout,
  since a file runs against one route; its third step's consumer is the lane by name. Unit
  tests (`tests/test_gateway_routes.py`) cover the route boundaries, the owner's `force`, the
  write budget, `GITHUB_UNAVAILABLE`, `CHECK_NOT_REQUIRED`, `NOT_MERGEABLE`,
  `NOT_FAST_FORWARD`, `VARIABLE_NOT_ALLOWED`, the built-in secret rules, the cutover window and
  the journal. One job changed: 09's `expect` referenced an earlier step, which AFD's runner
  resolves only in `input`, so it now asserts issue 105, as job 04 does; the checks the
  proposal session ran (`validate`, dry run) do not execute steps and could not catch it.
  Refusals added beyond the draft: `UPLOAD_NOT_FOUND` (no live upload for `branch-push`),
  `BODY_TOO_LARGE` (text over `body.maxBytes`), `RESERVED_MARKER` (caller text holding a
  claim, release or dedupe marker, which would otherwise forge one as the bot),
  `CLOSING_KEYWORD_IN_BODY` (`pr-open` writes the closing lines itself), `NOT_GATEWAY_PR`
  (`pr-open` updates only pull requests the gateway opened) and `PR_CLOSED` (`pr-merge` of a
  pull request closed without merging). `issue-release` takes `force` only on the owner's
  route, so elsewhere it is refused as an input the command does not take. The proposal's
  tables are not yet updated for these.
- 2026-11-14: one independent review of the skeleton (Opus 5.5, high): 5 blockers, 9
  improvements and 2 nits. All blockers fixed, each with a test: claim and release markers
  forged through `issue-comment` (now `RESERVED_MARKER`), a multi-issue claim left partial by
  the write budget (now spent before the first write; a retry after an outage completes it),
  `pr-merge` queuing a closed pull request (`PR_CLOSED`), holders, dedupe keys, refs and
  branch names reaching GitHub unchecked, and concurrent writes racing (one lock on the shared
  state, with a concurrency test). Improvements fixed: the GitHub port gained `merge_pull`,
  `enable_auto_merge`, `disable_auto_merge` and `create_revert` in place of the fake's field
  updates; `pr-open`'s two refusals above; ref format checks; release by branch and machine;
  `VALIDATION_ERROR` for a bad `cursor` or `since`; `cancel` before the head check; event
  reads off the event loop; Lushly's legacy lease counts the account's latest activity, not
  only its start. Deferred: claims are released when the gateway merges at once; a queued
  auto-merge that lands later is released from G3's merge events. A focused second pass verified
  every fix and approved, with four small improvements: three fixed (a merge racing a push is
  `HEAD_MOVED`, closing keywords with issue URLs are refused, legacy activity counts only
  before the cutover) and one left to the App adapter (it runs `git check-ref-format` rather
  than the skeleton's pattern).
- 2026-11-14: botcore's change 3 (each command as its own MCP tool) is written on
  `lush/botcore-command-tools` but held back: its review found that the MCP SDK's own argument
  model, which validates before the host, rejects `**kwargs` handlers, can stop the server
  from being built on an unresolvable hint, and answers bad input outside AFD's error shape
  while dropping unknown keys. The fix is to publish the catalog's schema and pass arguments
  through so the host is the only validator, which needs a different hook into the SDK.
- 2026-11-24: change 3 redesigned on `lush/host-command-tools`, replacing
  `lush/botcore-command-tools`. `create_host_mcp_server(host, command_tools=True)` subclasses
  the SDK's server (SDK 1 and 2) and overrides `list_tools`, which lists each command with the
  catalog's schema and its read-only or destructive hint, and `call_tool`, which hands a
  command tool's arguments whole to the `-call` meta-tool. The SDK never models them, so the
  host is the only validator: `**kwargs` handlers and unresolvable hints are served, bad input
  is refused as `VALIDATION_ERROR` with its suggestion, and no key is dropped. Commands are
  read per request; only the served spelling is a tool; SDK 2's `Mcp-Param` header check
  reads the catalog schema. The tests pass on SDK 2.3.0 and 1.30.0, over each SDK's in-memory
  client too. Reviewed by Opus and Gemini 4 Neon; their findings applied, the type-ignore
  blocker among them. The annotations are hints: `-call` still reaches every command.
- 2026-11-24: botcore's change 3 merged in [#2409](https://github.com/lushly-dev/afd/pull/2409)
  (`b62d874`), its content checked against the reviewed head. The gateway serves no MCP yet,
  so its callers keep the CLI.
- 2026-11-24: the lane's health in `gateway-status`, the gateway's side (job 16, "See a stopped
  lane instead of waiting on it", added for the owner's 2026-11-15 decision). `lane-heartbeat`
  (`/lane` and `/owner`) keeps each host's own report for a repository's lane (host, running,
  queued, `last_merge_at`) with the time it arrived, in `state.json`; `gateway-status` lists
  every served repository in `lanes[]`, `running` only while a report says so and is younger than
  `laneStaleMinutes` (5; the lane steps every 5 seconds). One entry per repository, since each
  has its own lane, where the proposal had one `lane`. Not a GitHub write: it spends no write
  budget, and it is not journaled (the journal is never pruned:
  [#2413](https://github.com/lushly-dev/afd/issues/2413)). A second host reporting for the same
  repository, its report also saying running and recent, shows in `otherHosts[]`; each host's
  report is kept apart, so a stopped host cannot hide a running one and a clean move between
  hosts is not two lanes (Gemini's review). `state.json` is now written to a side
  file and moved into place. No lane calls it yet. Merged in
  [#2414](https://github.com/lushly-dev/afd/pull/2414) (`dde05aa`) and deployed on the gateway host the
  same day by the runbook's code update, configuration kept: `gateway-status` lists
  `lushly-dev/afd` and `lushly-dev/lushly`, each `running: false` with `reportedAt: null`. Lushly's lane already runs on
  the gateway host (`merge-lane.mjs` from `~/github/lushly`, its foreman said on 2026-11-24); AFD has no
  lane running: its sessions merge through the merge queue.
- 2026-11-24: a `/heartbeat` route for the lanes' token. Lushly's foreman asked that the lane
  hold a token that can only report its health, since the lane runs queued branches' code as
  its own process and that code can read any token the lane can; a `/lane` token can merge.
  `/heartbeat` serves `gateway-status` and `lane-heartbeat` only, for the host its token's
  actor names (`lane-heartbeat@<host>`, else `HOST_NOT_TOKEN_S`). Opus's review found that
  any route could store uploads: a route that cannot push now takes none (`/foreman` too),
  refused in botcore's HTTP surface (`upload_routes`) before a slot is taken; Gemini's, that
  the host match must be exact and the read routes' docs said "every route".
  Not closed: Lushly's lane runs as the owner's account, which holds his gateway token and
  `gh` sign-in, so queued code can read those already; a separate OS user (G4) closes it.
  Merged in [#2427](https://github.com/lushly-dev/afd/pull/2427) (`4136c64`) and deployed on
  the gateway host at `6819de18` the same day: `gateway-status` answers with both lanes not yet
  reported, and `/heartbeat` refuses a call without a token (401). No `/heartbeat` token is
  issued yet.

- 2026-11-24: AFD's process check, `scripts/check-process.mjs`, run by the pre-push hook and
  `pnpm check`. It runs both of the proposal's checks for AFD from `process.json`:
  - **The manifest:** once a milestone is `landed`, each listed file must name its commands, each
    as a word of its own, so a script's path does not count.
  - **The door:** a GitHub write the gateway serves is refused in AFD's agent-facing files
    (`door.scope.afd`, new, by file type: instruction files, skills, runbooks, scripts, hooks,
    MCP configuration and Botcore's code, docstrings included). It covers the CLI, the REST
    API and GraphQL. Comments are not read, and the gateway itself is out of scope.
  Exemptions expire: an allowed file fails once its milestone lands, or once it holds no write.
  A scope glob that matches no file fails. Five files that write were not allowed. Each is now
  allowed until G1, which removes its write: the triage skill's `references/epics.md`,
  `scripts/issue-claim.mjs`, and the factory's `real_world.py`, `lane_merge.py` and `world.py`.
  The manifest gained G5, so its exemptions can expire. G1's list gained `scripts/issue-claim.mjs`
  and `run-fleet`. The manifest is now a factory gate path, so a repair cannot add an exemption.
  Not covered yet:
  - the cell hook, which G1 lists once it exists;
  - Lushly's own check (its half of the manifest moves to Lushly, a later entry that day);
  - proof that `.claude/settings.json` denies `gh` writes. G1's entry asks only that the file
    name `gh` and `git push`, which a read permission satisfies.
- 2026-11-24: `install.sh` builds beside the running gateway and switches (the follow-up of
  2026-11-21).
  - Each update builds a release of its own in `/Library/FactoryGateway/releases` while the old
    code serves.
  - The new code checks the configuration it will read (the installed one when none is staged)
    and a key passed to it. A staged launch daemon must parse and name its address and port.
    The owner's token is issued if there is none.
  - Only then does the daemon stop, `app` (now a link) switch and the daemon start. A failed
    build or check removes the new release and leaves the gateway running. A lock keeps to one
    run at a time, and a signal ends the run through the same cleanup.
  - The switch counts once the daemon's address answers HTTP. The script waits up to 15 minutes
    while launchd shows it running, since a first start fetches the mirrors before it listens,
    and fails after 10 seconds of launchd showing it not running.
  - The script keeps the new release, `app.last-good` (the last that answered, which a failed
    run never replaces) and the release `app` left. On a failure it prints a way back that
    starts the daemon whether or not launchd still holds it.
  - `gateway.json.prev` and the launch daemon's `.prev` keep the last good release's copies.
  - The first update moves the old `app` aside and removes it once the new release answers.
  - `reconfigure.sh` no longer ends at its state line when launchd prints none or the pipe
    closes early.

  An independent review (Opus 5.5) found three blockers, all fixed: a 30-second start window
  too short for a first start; a way back that only `kickstart`ed, which cannot start a daemon
  launchd no longer holds; and pruning that could delete a release the owner had gone back to.
  A second review (Opus 5.5) found no blocker and confirmed the eight earlier items fixed. Its
  improvements were taken: links read as the directories they name, so a link written by hand
  with a trailing slash still keeps its release; the wait counted in seconds, not passes; a
  daemon launchd restarts under a new process counted as a failed start; the plist's `Label`
  and account checked; and clearer messages and runbook text.
  Proved as a normal user against a scratch root, with stubs for `sudo`, `dscl`, ownership and a
  `launchctl` that refuses `kickstart` on an unloaded label and `bootstrap` on a loaded one. The
  real `uv` and the real gateway served `127.0.0.1`:
  - a first install with a generated key, and an update of a layout the old script installed;
  - a daemon that listens only after 45 seconds, waited on;
  - seven failures before the stop (a refused configuration, key, plist, a plist without an
    address, a failed build, a revision that is not a commit, a held lock), each leaving the
    same process answering with no call to `launchctl`;
  - a `SIGHUP` during the build (exit 129, release removed, lock freed);
  - a daemon that never starts, twice, and a `bootstrap` that fails: each printed way back
    brought the last good release up, and `gateway.json.prev` kept the good configuration;
  - a by-hand switch back, after which an update kept the release it ran;
  - launchd holding the daemon after `bootout`: the run ended with the start command;
  - after the second review: a by-hand switch back through links with a trailing slash and a
    relative path, a plist under another `Label` (refused before the stop), and a daemon that
    lives 25 seconds and is restarted (failed in 30 seconds, not 15 minutes).
  Merged in [#2465](https://github.com/lushly-dev/afd/pull/2465). First run as root on
  the gateway host the same day, updating the gateway from `6819de18` to `c22624e1`, after Lushly's
  foreman said go (its lane was in a coverage run, with no landing in flight). The old `app`
  directory is gone and `releases` holds only `c22624e14-20261125T000711Z`, which `app` and
  `app.last-good` link. The installed configuration, key and owner's token were kept, and the
  repository's plist, unchanged, was installed again. `gateway-status` then answered `success`
  as `lushly-factory-gateway[bot]`, with a rate limit of 5000 and `ages`. Not read: the
  gateway's log (root only) for the mirrors' fetch at start. Lushly's lane does not call the
  gateway yet: its foreman found no call in `scripts/merge-lane*.mjs`, and Lushly's `main`
  names the gateway only in `SETUP.md`.
- 2026-11-24: each repository keeps its own half of the process manifest (`process.json`
  version 2), by Lushly's foreman's direction. The manifest's Lushly entries had gone stale:
  Lushly's skills overhaul (lushly#2587) renamed `do-init-lushly`, `do-triage`, `do-run-fleet`,
  `do-end-session`, `do-prepare-pr` and `do-sweep`, and nothing in Lushly could see a copy kept
  in AFD.
  - **AFD's half** stays in this folder, holding only AFD's files.
  - **Lushly's half** moves to Lushly's `Docs/operations/factory-gateway/process.json`, built in
    Lushly's pull request for lushly#2392. Until that merges, no manifest lists Lushly's files.
    That half was prepared from the old entries, renamed, with a door scope at Lushly's paths. Run
    against Lushly's `main` at `f430fcc8`, AFD's checker found three writers nobody had allowed:
    - the triage skill's `references/epics.md`, now allowed until G1;
    - `scripts/issue-claim.mjs`, until G1;
    - `scripts/post-merge-backstop.mjs`, until G4. Only a workflow runs it, with Actions' own
      token. The proposal's G4 now lists the decision whether such scripts stay outside the door.

    With those three allowed, it passed: 603 files read, 13 allowed.
  - **The checker** now holds the door's patterns (`DOOR_PATTERNS`, unchanged), so Lushly's
    sync of the one file carries them.
  - **New checks:**
    - Every listed file must be tracked, whether or not its milestone has landed, so a rename
      fails until the manifest follows it.
    - Every allow entry needs a `reason` and an `issue` (a GitHub issue URL). AFD's entries link
      the epic, and Lushly's G1 entries link lushly#2392.
    - Exclusions are now exemptions like the rest. Each gives its reason, and fails once it
      removes nothing in scope (`.github/workflows/**`, `**/*.test.ts` and `**/tests/**` went
      for that reason). A scope glob that reads no file once exclusions apply fails too.
    - The shape is checked strictly: all six milestones, no unknown key (a version-1 leftover
      fails), a clear message for a missing manifest. `repo` must name the origin remote's
      repository.
  - **Docstrings:** two of the factory's, in `lane_merge.py` and `world.py`, only said the lane
    never uses `gh pr merge`. They are reworded and their allow entries deleted, so AFD now
    allows 9 files.
  - **Watched it fail:** a listed path renamed back to `do-run-fleet` and an allow entry without
    its issue each failed with its message, then passed once restored. Eight mutations of the
    new rules each failed a test.
  - **Reviews:** Opus 5.5 reviewed the stale entries' fix (approved) and then the split
    (approved). Its improvements were taken: exclusions, the strict shape, `repo`, the
    reasons, and four mutations the tests had missed.
- 2026-11-14: filed [lushly#2392](https://github.com/lushly-dev/lushly/issues/2392), Lushly's side
  of G1 (claim script, lane steps, flake filer, process files and checks), as G1 started.

- 2026-11-19: `pr-merge` queues instead of merging behind a merge queue on `main` (#1627, for
  [#1598](https://github.com/lushly-dev/afd/issues/1598)). A required queue refuses the REST merge.
  Where a pull request's base has one (GitHub's `isMergeQueueEnabled`, no configuration), nothing
  merges at once: `enqueuePullRequest` with the expected head when the required check passed, and
  auto-merge bound to the head, which GitHub turns into a queue entry, while it still runs. The
  answer is `state: queued` with `mergeQueue {required, queued, state?,
  position?}`; `pr-status` carries the same while the pull request is open, with `removed {at,
  reason}` once a queue let it go, and `cancel` takes it out of the queue and reports what GitHub
  then shows. Without a queue nothing changed. Verified with
  `uv run --frozen pytest tests/test_gateway_routes.py tests/test_github_app.py` against the fake
  GitHub and a mocked App; no real queue has been written to. Open, and blocking a gateway on a
  repository with both a queue and AFD's `ci-ok`: the App opens the pull request, so the queue's
  squash, which takes no body, may credit the owner as a co-author and fail the group (G0's
  squash-credit test must cover the queue); whether the App may read the merge-queue fields, which
  every pull request read now asks for on every repository, and call `enqueuePullRequest`,
  without another permission. Not done, as before: nothing releases a
  queued or auto-merged pull request's claims when it merges (`pr-merged` is only an event).

- 2026-11-26: issue types and sub-issues added to G1 by the owner's decision on
  [#2515](https://github.com/lushly-dev/afd/issues/2515): the proposal drafts `type` and `parent`
  on `issue-create` and a new `issue-set` (foreman and owner; the lane's `issue-create` takes the
  fields too), with their retry rules and `type`, `parent` and `subIssues` on `issue-get`, and
  names them in G1's builds and process. `process.json` lists `epics.md` among G1's files and moves
  its exemption to G5, for sessions. Checked with `node scripts/check-process.mjs`. Two reviewers
  (Opus 5.5 high, Gemini 4 Neon high) walked triage's epic path; their blockers (retry of a filing
  with a parent, and no route for a session) are fixed in the same pull request. Not built: the commands, their job and the App adapter are
  [#2729](https://github.com/lushly-dev/afd/issues/2729). Lushly's copy of the triage skill moves
  with G1's Lushly process work ([lushly#2392](https://github.com/lushly-dev/lushly/issues/2392)).

- 2026-11-27: Lushly's half of the process check landed: lushly-dev/lushly#3096 merged as
  `2163c895`, closing [lushly#2961](https://github.com/lushly-dev/lushly/issues/2961).
  - **What runs.** `pnpm check:process` is in Lushly's `check-invariants` lefthook group, so
    pre-push, the lane's preflight and its final all run it. It first checks that
    `scripts/check-process.mjs` is the byte copy of AFD's file that
    `scripts/check-process.source.json` records (`pnpm process:sync <afd commit>` updates both,
    from a commit on AFD's `main` only). It then runs it against Lushly's half,
    `Docs/operations/factory-gateway/process.json`. Checked by content on Lushly's `main`: the
    record names AFD `4f36a6fe`, and the scripts, the hook and the manifest are present.
  - **The ejection.** Lushly's lane ejected the branch on 2026-11-25:
    `check-gate-justifications` (lushly#2734), which landed after the branch was cut, wants a
    leading `Standard-tool-first:` note in every `check-*` script. The note went into AFD's
    checker ([#2807](https://github.com/lushly-dev/afd/pull/2807), `4f36a6fe`) and was synced
    from there.
  - **New allow entries.** Lushly's `main` had meanwhile gained 13 door writes in seven files:
    its merge-queue mode (lushly#3063) and a Dependabot freshness check. Each is allowed with
    its milestone:
    - the lane's queue writes until G1;
    - `Docs/operations/merge-queue.md`'s owner steps until G5;
    - the freshness check, which only a workflow runs with Actions' token, until G4.
  - **Result.** On the branch: 606 files read, 20 allowed. Two reviewers (`lushly-reviewer` and
    `lushly-security-auditor`, Opus 5.5 high) found no blockers on the repair.
  - **One gap, filed as [#2809](https://github.com/lushly-dev/afd/issues/2809)** (corrected by the
    `pr-merge` entry below: the code already dequeued; the record of it was the gap). G1's
    `pr-merge` `cancel` turns auto-merge off. It does not take a pull request out of a merge
    queue that has already accepted it (`dequeuePullRequest`), which Lushly's queue mode does
    when it ejects. The entry above (2026-11-24) said no manifest listed Lushly's files until
    this merged; one does now.
- 2026-11-27: Lushly's lane heartbeat ([lushly#2979](https://github.com/lushly-dev/lushly/pull/2979),
  `scripts/merge-lane-heartbeat.mjs`) merged on 2026-11-25 at 10:04Z.
  - **Reload.** The lane reloaded cleanly 12 seconds later: `definition-reload`, `run-stopped`
    and `run-started` in its `events.jsonl`.
  - **Still off.** It waits for the `gateway.url` dial and a `/heartbeat` token at
    `~/.config/factory-gateway/heartbeat.token`. Neither exists yet, because issuing the token
    needs the owner's sudo on the gateway host.
  - **Coordination.** Lushly's foreman, which asked to be told before the dial is set, no longer
    runs, so that step is the owner's.
- 2026-11-27: Lushly's lane reports to the gateway. Superseding "Still off" above.
  - **The token.** The owner ran sudo on the gateway host, and the `/heartbeat` token was issued with
    `token issue --route heartbeat --kind service --actor lane-heartbeat@<host>`. Its id is
    `d4c0945d`, issued at 09:54Z.
  - **Where it lives.** The token went straight into `~/.config/factory-gateway/heartbeat.token`
    (0600, outside the repository and the lane's worktrees). It was never printed.
  - **The dial.** Set at 09:54Z, in the same session as the token: `node scripts/merge-lane.mjs
    dial gateway.url <the gateway's URL>`.
  - **When it started.** The lane reads its dials only between steps, so the first beat came
    once the coverage run on `main` it was in had finished.
  - **Verified.** `gateway-status` (owner route) at 11:12Z: `lushly-dev/lushly` on the gateway host,
    `running: true`, `stale: false`, `queued: 5`, `lastMergeAt` 09:48Z. The lane's `lane.log`
    says `heartbeat: reporting to the gateway`.
  - **Not yet reporting:** AFD's lane, which reports once botcore's lane runs for AFD.
    Superseded on 2026-11-29: botcore's lane runs for AFD on the always-on Mac (the alias
    rollout entry below) but does not call `lane-heartbeat` yet
    ([#3467](https://github.com/lushly-dev/afd/issues/3467)).
- 2026-11-27: `pr-merge`'s `cancel` and the merge queue
  ([#2809](https://github.com/lushly-dev/afd/issues/2809), in
  [#2857](https://github.com/lushly-dev/afd/pull/2857)). The code already took a queued pull
  request out of the queue with `dequeuePullRequest` (since #1627, 2026-11-19); the proposal's
  command table still said only that it turned auto-merge off, and nothing recorded which of the
  two a cancel did.
  - **Now.** The answer carries `dequeued`, the journal keeps it with the input's `cancel` (the
    audit redaction kept neither), and the reasoning names each step taken. The proposal's row and
    the gateway's `docs` topic say a queued pull request is dequeued, and job 05 expects
    `dequeued: false` for a cancel outside a queue.
  - **For Lushly.** The lane's ejection (`scripts/merge-lane-queue-github.mjs`) can call
    `pr-merge` with `cancel` once it is on the gateway, so its direct `dequeuePullRequest` holds
    only until G1, as its manifest allows.
  - **Checked** with `uv run --frozen pytest -q` in `botcore-factory` against the fake GitHub; no
    real queue was written to. ~~The gateway host serves the change after the owner's update.~~
    Served since 2026-11-28 (`9488cfc4`).
- 2026-11-27: issue types and parents through the gateway
  ([#2729](https://github.com/lushly-dev/afd/issues/2729), in
  [#2869](https://github.com/lushly-dev/afd/pull/2869)), by the owner's decision on
  [#2515](https://github.com/lushly-dev/afd/issues/2515).
  - **Built.** `issue-create` takes `type` and `parent` and answers both; `issue-set` (foreman and
    owner) changes or clears either, and a field left out is kept; `issue-get` gives `type`,
    `parent` and `subIssues { total }`. Both check the type and parent before writing, and write
    the parent first, so a refused attach changes neither. A retry its `dedupe_key` matches sets
    whatever the issue still lacks. An attach GitHub refuses or does not answer names the issue
    it filed; that `GITHUB_UNAVAILABLE` is retryable only with a `dedupe_key`. The App adapter
    writes the type by name over REST, offers only enabled types, and writes sub-issues through
    `POST .../sub_issues` with `replace_parent` and `DELETE .../sub_issue`; the type, parent and
    count come only on the one-issue read, never in a scan.
  - **Beyond the draft.** `PARENT_IN_OTHER_REPO` (a parent in another repository, shown as
    `owner/name#number`, can be replaced but not detached) and `VALIDATION_ERROR` for an
    `issue-set` given neither field; the proposal's row says so. `issue-create` moved from
    `service.py` to `gateway/issue_tree.py` with `issue-set`.
  - **Job 17** (`mvp`, foreman route) files an epic and a part, retries the part, attaches an
    open issue, counts the parts, types an open issue `Epic`, moves a part, detaches it twice and
    refuses an unknown type and a missing parent. The proposal's Jobs table and G1's list carry it.
  - **The door check** now finds `addSubIssue`, `removeSubIssue` and `updateIssueIssueType`
    beside `mutation` or `(input:` (`scripts/check-process.mjs`). Watched failing: a planted
    `addSubIssue` mutation in `docs/operations/factory-gateway.md` passed before and was named
    after; `epics.md`'s two calls are now found, and its `door.allow` entry to G5 covers them.
    Lushly's byte copy takes it with `pnpm process:sync` once this merges. The door still misses
    `pr-merge`'s own queue and auto-merge mutations:
    [#2848](https://github.com/lushly-dev/afd/issues/2848).
  - **Carried from #2809's review:** the generic `STILL_QUEUED` keeps GitHub's refusal in its
    details, with a test of that branch.
  - **Checked** against the fake GitHub and a mocked App only: no real issue type or sub-issue
    has been written. ~~Open: the owner's update of the gateway host (the runbook step), then a real
    `issue-set` on a test issue~~ (done, in the 2026-11-28 entry below). Open:
    `triage-issues`' `references/epics.md` moves to these commands
    when G1's process lands, in both repositories.
- 2026-11-27: the door check finds `pr-merge`'s own writes
  ([#2848](https://github.com/lushly-dev/afd/issues/2848), in
  [#2908](https://github.com/lushly-dev/afd/pull/2908)), superseding the "still misses" line
  in the issue types entry above. `scripts/check-process.mjs` now
  refuses `dequeuePullRequest`, `enablePullRequestAutoMerge` and `disablePullRequestAutoMerge`
  beside `mutation` or `(input:`, as it does `enqueuePullRequest`, and, from the second review,
  `clearLabelsFromLabelable` (`issue-label`'s GraphQL twin), `createRef` and `updateRef`, and
  REST writes to `git/refs` (`branch-push`'s API twins). Watched failing: a planted
  `dequeuePullRequest` mutation in `docs/operations/factory-gateway.md` passed before and was
  named after, and so did a planted `PATCH .../git/refs/...`, `createRef` and
  `clearLabelsFromLabelable`; reading a ref stays allowed. Nothing in AFD's scope makes these writes outside the gateway's own code, which
  `door.exclude` leaves out, so no allow entry is added. `node --test
  scripts/check-process.test.mjs` passes 22 of 22, and every name is now tested in the bare
  `name(input:` form too. Lushly's copy follows with `pnpm process:sync`, which also brings
  #2729's sub-issue names: this script, run against Lushly's half at `4a46cac` with
  `node scripts/check-process.mjs --manifest Docs/operations/factory-gateway/process.json`,
  passed (615 files read, 20 allowed), the new names finding only
  `scripts/merge-lane-queue-github.mjs` and `Docs/operations/merge-lane.md`, both allowed until G1.
- 2026-11-27: an unanswered write without a `dedupe_key` is no longer called retryable
  ([#2850](https://github.com/lushly-dev/afd/issues/2850), in
  [#2933](https://github.com/lushly-dev/afd/pull/2933)). When GitHub does not answer an
  `issue-create` or `issue-comment` that has no `dedupe_key`, it may still have made the write,
  and repeating the call would make it twice. That answer is now `GITHUB_UNAVAILABLE` with
  `retryable: false` and a suggestion to look first (the issue list, or `comment-list`). With a
  key, nothing changed: a repeat finds the first write. The proposal, the gateway's `docs`
  topic and the runbook name the exception. `issue-comment` had the same hazard as the filing,
  so both are covered. An outage GitHub cannot have acted on (a connection that never opened,
  no installation token, a rate limit) stays retryable: `GitHubUnavailable` now carries `sent`.
  The filing's suggestion names a read (`gh issue list --search`) and, with a `parent`, the
  `issue-set` that attaches what it finds.
  - **Checked** with `uv run --frozen pytest -q` in `botcore-factory`, against the fake GitHub
    and a mocked App only. Watched failing: the new test's two cases without a key fail on
    `main`'s code.
  - ~~**Open:** the gateway host serves it after the owner's update.~~ Served since 2026-11-28
    (`9488cfc4`).
- 2026-11-27: the unanswered filing's search is safe to paste
  ([#2907](https://github.com/lushly-dev/afd/issues/2907)). The suggestion put the title raw
  inside single quotes, so an apostrophe broke the command and a crafted title could run one;
  it also matched the title's words anywhere and named no repository. The search
  (`in:title "<title>"`, one phrase) is now `details.search`, and the suggestion says to pass it
  as one argument to `gh issue list --repo <repo> --state open --search`; no part of the title
  is in a command line. Windows PowerShell 5.1 still splits the phrase at its double quotes when
  it passes the argument to `gh`, so the suggestion says to escape them there as `\"`.
  `shlex.quote` was tried and dropped: it holds only in a POSIX shell, and
  Windows PowerShell 5.1 split a quoted multi-word phrase and ended a string at a curly
  apostrophe (both reviewers, and the CI bug-sweep session's reviewer, ran it). A double quote
  or a line break in the title, which a search phrase cannot hold, becomes a space. The
  proposal now says an attach without a `dedupe_key` is not retryable even when it never
  reached GitHub, and G4's builds record that a gateway issue search replaces this `gh` read.
  - **Checked** with `uv run --frozen pytest -q` in `botcore-factory`; the new test (a plain
    title, one with an apostrophe, a command substitution and double quotes, and one with a
    curly apostrophe) fails on `main`'s code.
  - ~~**Open:** the gateway host serves it after the owner's update.~~ Served since 2026-11-28
    (`9488cfc4`).
- 2026-11-27: the door check finds the other ways to write a branch
  ([#2906](https://github.com/lushly-dev/afd/issues/2906)). `scripts/check-process.mjs` now
  refuses GraphQL `updateRefs`, `deleteRef`, `createCommitOnBranch`, `mergeBranch` and
  `updatePullRequestBranch`, and REST writes to `contents`, `git/commits`, `git/trees`,
  `merge-upstream` and `branches/<name>/rename` (a name with a slash too), and the CLI's `gh pr update-branch` and
  `gh repo sync <repo>`, which move or commit to a branch and so skip
  `branch-push`'s owner-author check. `\bupdateRef\b` had not matched `updateRefs`, nor
  `\bupdatePullRequest\b` `updatePullRequestBranch`. A quoted method (`-X 'GET'`) now reads as
  that method, so a quoted `GET` with fields stays a read. Reads of contents, commits and a
  branch's protection stay allowed. Kept as it was: a name anywhere after `gh api graphql` is
  refused, so a search string naming a mutation is refused too, since narrowing it lost the
  tested case of a mutation named in a comment beside `-f query=@file`.
  - **Checked:** a plant of `updateRefs`, `deleteRef`, `createCommitOnBranch` and a `PUT`
    to `contents` in `docs/operations/factory-gateway.md` passed before the change and was
    named after it, then removed; the later names' test lines fail on the earlier patterns;
    `node --test scripts/check-process.test.mjs` passes 22 of 22; Lushly's half at `cbb6dfdbc`
    still passes (615 files read, 20 allowed), so no Lushly file makes these writes.
  - **Open:** Lushly's copy follows with `pnpm process:sync` once this merges.
- 2026-11-27: the door check reads a call's method as gh sends it, and every `gh repo sync`
  destination ([#2985](https://github.com/lushly-dev/afd/issues/2985), raised by Lushly's
  reviewers of the `ce206da` sync). A `GET` anywhere in a `gh api` call made it a read, so
  `-X GET --method PATCH -f state=closed`, which gh sends as a `PATCH`, passed; now only the
  last method flag counts, and a `GET` that ends a field's quoted value is not a flag. `-X=POST`,
  a method in escaped quotes (`-X \"POST\"` in a JSON string) and a method after two spaces or a
  continuation are writes without fields too, and a flag on the next line without a
  continuation is not the call's. `gh repo sync` is a write when any argument is not a flag's
  value: a URL (`git@github.com:o/r` too), a quoted repository or a variable (`$DEST`,
  `%DEST%`) as well as `o/r`,
  with a short flag's value joined to it or not (`-s"o/up"`, `-b$BR`). `gh repo sync --source
  o/r` and `gh repo sync -so/r`, local syncs, are no longer refused.
  - **Checked:** a plant of `gh repo sync "$DEST"`, `-X GET --method PATCH` and `-X=POST` in
    `docs/operations/factory-gateway.md` passed `main`'s script and was named by the new one,
    then removed; 18 of the 25 new write lines fail on `main`'s patterns (the other 7 guard
    forms it already refused, two of which a first draft lost), and seven reads `main`
    refused pass;
    `node --test scripts/check-process.test.mjs` passes 22 of 22; AFD's half (404 files read,
    9 allowed) and Lushly's half at `69435e064` (615 files read, 20 allowed) pass. Both
    reviewers checked the method and `repo sync` claims against gh with `GH_DEBUG=api`.
  - **Still not seen:** a `GET` inside a field's value with more of the value after it
    (`-X PATCH ... -f q="a -X GET x"`), and a later method flag after a `;`, `&`, `|` or
    backtick inside a quoted value (`-X GET ... -f body="| a |" -X PATCH`), since the patterns
    do not read quotes.
  - **Refused, though a read:** a whole call quoted in JSON or JavaScript that ends in its
    `GET` (`"gh api ... -X GET"`), read as a field's value; and a `GET` call whose quoted field
    value after it names a method flag (`-X GET ... -f q="say -X POST"`), read as a later
    flag. Both are loud, and no file in either half does them.
  - **Open:** Lushly's copy follows with `pnpm process:sync` once this merges.
- 2026-11-28: the door check reads quoted values, merged in [#3092](https://github.com/lushly-dev/afd/pull/3092)
  ([#3039](https://github.com/lushly-dev/afd/issues/3039), raised by Lushly's review of the
  `74af168` sync). `74af168` read a `gh repo sync` flag's value as one bare word, so a quoted
  value with a space (`--branch "$(git branch --show-current)" o/r`, `-b "${{ inputs.branch }}"
  o/r`) hid the destination, which `ce206da` had caught. A flag's value may now hold quoted
  parts and `$(…)` or `${{ }}` substitutions, read both as JSON reads `\"` and as the shell
  reads its escapes; a quote ends at its line or a backtick, and one that nothing closes is a
  character. A short flag's `=` is only a separator unless it is the whole value (`-b=`), so a run
  of `-b=x` reads one way, not 2^k. `gh api` is a read only when its last method flag is `GET`
  both with quotes read and without: a `-X GET` inside a field's value no longer makes a `PATCH` a
  read, a `;` or `|` inside one no longer hides a later method flag, and quotes paired across two
  commands cannot lend one the other's `GET`. A field joined to its flag (`-fbody=x`) is a write.
  - **Checked:** 18 of the 29 new write lines pass `main`'s patterns and are refused now (the
    other 11 guard forms `main` refused and a first draft lost, found by the two reviewers); no
    read is newly refused; the long-line test runs in a child with a 5 s deadline, which `main`'s
    patterns exceed (24 `-b=x` took 384 ms, 40 is 2^16 times that); `node --test
    scripts/check-process.test.mjs` passes 23 of 23; AFD's half (404 files read, 9 allowed) and
    Lushly's half at `09188150a` (626 files read, 20 allowed) pass.
  - **Supersedes** the 2026-11-27 entry's "Still not seen". **Still refused, though reads:** a
    whole call quoted in JSON or JavaScript that ends in its `GET`, and a `GET` call whose quoted
    value names a later method flag (`-X GET ... -f q="say -X POST"`). **Still not seen:** a
    `repo sync` flag value whose spaces sit inside backticks, or an escaped quote inside double
    quotes (`"a\"b c"`).
  - **Open:** Lushly's parked `claude/process-sync-afd-74af168` branch syncs this fix.

- 2026-11-28: the launch daemon's bind address leaves the repository
  ([#2472](https://github.com/lushly-dev/afd/issues/2472), item 1). The tracked plist carries
  `LISTEN_ADDRESS` and `LISTEN_PORT`; each host keeps its own in
  `/Library/FactoryGateway/etc/listen`, root's alone. `install.sh` renders a staged plist from it
  or checks the installed one, and `reconfigure.sh` refuses a plist that has drifted from it,
  both before anything changes (`botcore_factory.gateway.listen`). Tested as a normal user only:
  46 tests, each guard and both scripts' ordering mutation-checked. Merged in [#3094](https://github.com/lushly-dev/afd/pull/3094).
  - **Open, the host's step:** write `etc/listen` from the installed plist (the runbook's
    migration block in Update the code), then update the code; until then `install.sh` refuses
    to run and the running gateway is unchanged. Done on the gateway host on 2026-11-28, next entry.
- 2026-11-28: the gateway host serves `9488cfc4` and `issue-set` wrote real issues. The first
  `install.sh` run refused as above (no `etc/listen`) and left `c22624e1` running. The
  migration block wrote the host's address and port (root's, `0644`, no access control list), and the
  second run built beside the running code, switched and answered; the `c22624e1` release is
  kept to go back to. `gateway-status` lists `issue-set` among the writes. The host now serves
  #2729 (types and parents), #2809 and #2857 (`pr-merge`'s `cancel`), #2850 and #2907; the run
  below exercised #2729's types and parents only, since GitHub answered every call.
  - **Checked live** on `lushly-dev/afd`, every write through the owner route:
    - `issue-create` with an unknown type refused `TYPE_UNKNOWN` before writing, naming the
      organization's Task, Bug, Feature and Epic.
    - It filed [#3193](https://github.com/lushly-dev/afd/issues/3193) as a Task, and
      [#3194](https://github.com/lushly-dev/afd/issues/3194) as a Bug under it. The same call
      with the same `dedupe_key` again answered `created: false` with nothing new.
    - Four `issue-set` calls on #3194, in this order by their answers: one changed its type
      (`feature`, matched to `Feature`); one with the same values answered `changed: false`;
      one detached its parent with `null`; and one set the parent back while clearing the type.
      The first and third are in the same second on GitHub's timeline.
    - It refused no type and no parent (`VALIDATION_ERROR`) and an unknown parent
      (`PARENT_NOT_FOUND`). A cycle (#3193 under #3194) came back `GITHUB_REFUSED` with
      GitHub's message, and #3193 stayed without a parent.
    - GitHub's timeline shows `lushly-factory-gateway` as the actor of every type and parent
      change. Both issues are closed as not planned.
  - **Open:** `triage-issues`' `references/epics.md` moves to these commands when G1's process
    lands, in both repositories.

- 2026-11-28: the deployment's details leave the documents
  ([#2472](https://github.com/lushly-dev/afd/issues/2472), items 2, 3, 4 and 6). The runbook,
  this file and the proposal no longer name the address, the App and installation IDs or the
  machines; callers read `FACTORY_GATEWAY_URL` from their environment, and the runbook's
  [Where callers keep the address](../../../operations/factory-gateway.md#where-callers-keep-the-address)
  says where it lives on each machine. `gateway.example.json` holds `0` for both IDs (it still
  validates), and `rate-replay/gw.py` exits without the variable. Machine names became roles
  across the feature, Loam, Umbel and operations documents. `scripts/check-tailnet-literals.mjs`
  refuses an address in the tailnet's ranges in any tracked file. The values went to the private
  operations repository ([lushly-ops#72](https://github.com/lushly-dev/lushly-ops/pull/72)).
  - **Open:** the claim comments' machine name and session (item 5, the third pull request);
    `FACTORY_GATEWAY_URL` set on each calling machine. Superseded: both done 2026-11-29 (next
    entry), except the variable on the Windows machine.
- 2026-11-29: claim comments stop naming the machine and the session
  ([#2472](https://github.com/lushly-dev/afd/issues/2472), item 5; [#3299](https://github.com/lushly-dev/afd/pull/3299)). `scripts/issue-claim.mjs` and
  `cell-register` publish the machine as `FACTORY_MACHINE_ALIAS` when the operator set it, else
  as a random `host-` alias the first claim writes to `~/.config/factory/machine-alias`, which
  both writers read (a hash of the host name was rejected in review: the names are guessable,
  and the old comments list them); the session script publishes `s-` and 12 hex digits of
  the SHA-256 of the session id, and still reads a claim written with the raw id as its
  session's. A cell's own record keeps the machine's name. The gateway publishes the
  `holder.machine` its caller passes; its guide now says to pass the alias. Comments already on
  issues stay as written, by the owner's decision. `FACTORY_GATEWAY_URL` is set in `~/.zshenv`
  on the always-on Mac and the laptop; `gateway-status` answered through it on the always-on
  Mac.
  - **Open:** ~~`FACTORY_GATEWAY_URL` on the Windows machine~~ (done 2026-11-29: the owner set
    it as a user variable, and the gateway answered through it from there); the old values stay
    in public git history; ~~the factory's host readiness refs on origin are still named after
    each machine ([#3288](https://github.com/lushly-dev/afd/issues/3288))~~ (done 2026-11-29,
    in the next entry).
- 2026-11-29: the factory's readiness records and lane host go by alias too
  ([#3288](https://github.com/lushly-dev/afd/issues/3288), [#3380](https://github.com/lushly-dev/afd/pull/3380)). `lane-host-probe` publishes
  `refs/factory/hosts/<alias>` (the alias claim comments use), then deletes the machine's
  record under its host name and, when `FACTORY_LANE_HOST` holds that name, rewrites it to the
  alias. Until then every lane-host check accepts any name the machine answers to (alias, the
  alias file, its own name), so the lane host is never unset. A record's `name` carries over
  only when it differs from the machine's names.
  `FACTORY_MACHINE_ALIAS`, when set, is also written to the alias file, so a process started
  without it (the launchd lane) goes by the same alias; the alias it replaces is kept in
  `machine-alias.previous`, and the machine answers to it until a probe moves its record and
  the variable off it and forgets it, so another machine may take it later. A host record's fetch prunes, so a
  record deleted on origin leaves every machine's list. `lane-host-set <alias>` over the same
  machine's old name is a rename, not a move. The wake webhook names the host by its alias.
  - **Open:** ~~each machine runs `lane-host-probe` once on a build with this change, to move
    its own record~~ (done 2026-11-29, below). ~~On the lane host, restart the lane on that
    build first~~ (done, below): a lane still running older code compares `FACTORY_LANE_HOST`
    with its host name and stops once the probe rewrites it. A retired machine that will not probe again keeps its record until someone
    deletes it (since 2026-12-04, the owner route's `ref-delete` of `refs/factory/hosts/<name>`,
    [#3851](https://github.com/lushly-dev/afd/issues/3851)), and GitHub may keep the deleted
    refs' commits reachable for a while. A drain set to a machine's host name before it
    probed writes that name to `FACTORY_LANE_HOST` when it completes; that machine's next
    probe moves it to the alias.
- 2026-11-29: the alias rollout of [#3380](https://github.com/lushly-dev/afd/pull/3380) is
  done on all three machines. On the always-on Mac, `~/afd` was on a main with the change, so
  the lane was stopped with `lane-stop` (its running validation finished first), started again
  on that build, and then probed: `FACTORY_LANE_HOST` moved from the Mac's host name to its
  alias and its old record was deleted. The owner then ran `lane-host-probe` on the laptop and
  the Windows machine. Origin now holds only `refs/factory/hosts/host-…` records, one per
  machine, each reachable and missing nothing, and `lane-status` on the new lane reports
  `isLaneHost: true` under the alias. No retired machine's record was left to delete.
- 2026-11-29: Lushly's copy of the process check now syncs only from a real AFD checkout
  ([lushly#3158](https://github.com/lushly-dev/lushly/pull/3158), merged as `4c6827c`).
  `scripts/process-sync.mjs --from` used to accept any `origin` ending in `lushly-dev/afd`.
  It now parses the URL the way git does and requires the host `github.com` and the repository
  `lushly-dev/afd`. That refuses other hosts, look-alike hosts, `http:` and `file:` URLs, extra
  path segments, queries and fragments. Its error drops the user and token from the URL.
  Two reviewers (`lushly-reviewer` and `lushly-security-auditor`, Opus 5.5 high) found no
  blockers on the second pass.
- 2026-11-29: Lushly's lane heartbeat went stale twice in a day. The lane died minutes after
  an agent session started it, at 19:33 Pacific on 2026-11-28 and at 10:17 Pacific on
  2026-11-29, and recorded no event either time. Only `gateway-status`'s `stale: true` for
  `lushly-dev/lushly` showed it. A lane the owner started from a terminal, at 11:23 Pacific,
  kept running. The suspected cause, the agent harness ending the lane, is filed as
  [lushly#3164](https://github.com/lushly-dev/lushly/issues/3164). The same day, a dead final's
  exclusive hold ejected lushly#3158 from the merge queue once: filed as
  [lushly#3173](https://github.com/lushly-dev/lushly/issues/3173).
- 2026-11-30: MCP routes and `.mcp.json` registration
  ([#3466](https://github.com/lushly-dev/afd/issues/3466), G1, merged in
  [#3525](https://github.com/lushly-dev/afd/pull/3525) as `9777aa49`). `botcore.host_http.create_host_http_app` serves stateless
  Streamable HTTP MCP at `/<route>/mcp` behind the same per-caller bearer token and route checks
  as `/<route>/call`, refusing browser `Origin` headers and bodies over `max_call_bytes`,
  listing only that route's admitted commands (plus AFD's meta-tools) and binding every
  `tools/call` to the verified token's actor via a fail-closed AFD context hook.
  `botcore.host_mcp_proxy.StdioMcpProxy` bridges stdio JSON-RPC to `/<route>/mcp` using the
  standard library only (no redirects, token never printed, concurrent dispatch, modern
  `server/discover` and legacy `initialize` support), exposed as `factory-gateway mcp` and
  `factory-gateway mcp --check` and registered as `"gateway"` in `.mcp.json` via
  `scripts/factory-gateway-mcp.mjs` with no URL or token in the repository (serving a minimal
  stdio setup stub when unconfigured so fresh worktrees never sync `.venv` and agents read the
  refusal and suggestion). Runbook updated with [Enable MCP on a machine](../../../operations/factory-gateway.md#enable-mcp-on-a-machine).
  Note: the live gateway on the always-on Mac needs a code update after merge before its
  `/<route>/mcp` routes answer.

- 2026-11-30: G0 marked landed in AFD's `process.json` ([#3529](https://github.com/lushly-dev/afd/pull/3529)), by
  the owner's decision of the same day: the two process checks it waited on have run in both
  repositories since 2026-11-27. `node scripts/check-process.mjs` passed with G0 landed (452
  files read). Lushly's half is [lushly#3180](https://github.com/lushly-dev/lushly/issues/3180).
  The owner also answered question 5: G3's events come from polling with conditional requests
  ([#3471](https://github.com/lushly-dev/afd/issues/3471)).
- 2026-11-30: Cell read-only token, cell hooks (`.claude/settings.json` and `.codex/hooks.json`),
  and `ages.readOnlyToken` ([#3465](https://github.com/lushly-dev/afd/issues/3465), G1, merged in
  [#3557](https://github.com/lushly-dev/afd/pull/3557)). `scripts/factory-cell-hook.mjs` +
  `scripts/factory-cell-command.mjs` provide a cooperative G1 shell denylist guardrail (reusing
  `DOOR_PATTERNS` from `scripts/check-process.mjs` for GitHub writes and adding `git push` /
  `git send-pack` / `git subtree push` / `git config alias.*` rules across Bash and PowerShell),
  refuse `gh` auth/alias/extension mutations (including `gh auth status -t`/`--show-token`) and
  token tampering, guard Write/Edit tool changes to hook files (`guard-edit`), and require
  verified read-only token provenance (`SessionStart` token-hash proof for Claude Bash; matching
  process `GH_TOKEN` for PowerShell and Codex) while leaving interactive sessions unaffected until
  G5. Both `.claude/settings.json` and `.codex/hooks.json` resolve from the `.git` worktree root
  and exit `2` on load failure. `cells.attach` records `worktree` and writes `.factory/cell.json`
  with `O_NOFOLLOW`; `botcore_factory.cell_env.build_cell_env` strips parent GitHub/gateway
  credentials and binds the private read-only token; `factory-gateway-admin serve
  --read-only-token <path>` validates the token file on one descriptor and re-reads its mtime on
  `gateway-status` so `ages.readOnlyToken` updates on rotation without a restart. Follow-up: T3
  Code's `delegate_task` does not yet pass custom launch env vars (`build_cell_env`) before a
  child session starts; provision `~/.config/factory-gateway/read-only.token` (mode `0600`) on
  lane hosts and trust `.codex/hooks.json` in Codex (`/hooks`) before relying on cell hooks.
- 2026-11-30: Factory plugin GitHub port (`real_world.py`) routed through the factory gateway
  ([#3464](https://github.com/lushly-dev/afd/issues/3464), G1, merged in
  [#3645](https://github.com/lushly-dev/afd/pull/3645)). Added `real_gateway.GatewayBridge` (using public
  `botcore.host_client.resolve_remote_client`) for lazy fail-closed `HostClient` resolution on
  each caller's route (`factory-cell` defaults to `cell`; `lane_main` binds `lane` via
  `FACTORY_GATEWAY_LANE_TOKEN_FILE` or `~/.config/factory-gateway/lane.token` when launched from a
  foreman env; `FACTORY_GATEWAY_ROUTE` overrides default route), bundle upload with detached-HEAD
  temporary ref cleanup, consumed-upload quota reconciliation and one-shot full-bundle fallback,
  and authoritative `strip_closing_lines`. Routed issue/PR/verification/variable writes
  (`issue-claim`, `issue-release`, `issue-label`, additive `issue-set` assignees, `issue-comment`
  on issues and PRs with `/pull/` audit URLs, `issue-create`, `pr-open` with `base`,
  `verification-record`, `pr-merge` with `enqueue_only` and async post-merge cleanup, `pr-revert`,
  `variable-set`) and branch/queue-ref pushes (`branch-push` with gateway-owned `expected_head`
  lease on `/lane` and `/owner` for `#1809` folded repairs) through the gateway; routed
  `cells._claim` through one multi-issue `issue-claim` (resumable after partial failure),
  `cells._park_issues` through `issue-claim` + plain park comment (with `is_factory_comment`
  recognizing gateway claim/release markers) + additive `issue-set` + `issue-label`,
  `lane_merge.push_and_open` through `branch-push` + `verification-record` + `pr-open`,
  `lane_coverage.queue_empty` drain cleanly on `/lane`, and reads through `claim-list`,
  `issue-get`, paged `comment-list` and `pr-status` (falling back to check-runs API when `checks`
  is absent on merged PRs). Unreachable or unconfigured gateway surfaces `GATEWAY_UNAVAILABLE`
  (`retryable=True`) across commands (`cell-register`, `lane-drop`, `cell-park`, `lane-enqueue`,
  `lane-handoff`, `lane-host-set`, `lane-revert`) with zero `gh` or `git push` write fallback;
  `machines.readiness` checks both `gh` sign-in (for remaining reads) and gateway reachability.
  Removed `real_world.py` from `door.allow` in `process.json`. Fixed `GitHubApp.check_runs`
  sorting so a newly queued re-run with `started_at: None` is not shadowed by an older cancelled
  run (`#3292`). Follow-ups filed under `#1550`: queue-ref deletion and handoff inbox/ejection
  refs ([#3608](https://github.com/lushly-dev/afd/issues/3608); host-record refs were expected
  to move to `lane-heartbeat` in [#3467](https://github.com/lushly-dev/afd/issues/3467), which
  did not move them; superseded 2026-12-04: they go through `ref-publish` and `ref-delete`,
  [#3851](https://github.com/lushly-dev/afd/issues/3851)) and Actions
  workflow reruns ([#3609](https://github.com/lushly-dev/afd/issues/3609), `needs:decision` on
  `actions: write` App permission). Note: deploy the updated gateway code to the gateway host
  before running the live factory lane on this port.
- 2026-11-30: Routed queue-ref deletion (`delete_queue_ref`) and remote hand-off refs
  (`handoff_git.py`: `refs/factory/inbox/*`, `refs/factory/handoff/status`,
  `refs/factory/handoff/ejected/*`, `refs/factory/handoff/branches/*`) through caller-scoped
  gateway operations (`ref-publish`, `ref-delete`, and `branch-push` for hand-off branches) with
  fail-closed `GATEWAY_UNAVAILABLE`, `expected_head` leases on queue deletion, and secret/size
  checks ([#3608](https://github.com/lushly-dev/afd/issues/3608), merged in
  [#3676](https://github.com/lushly-dev/afd/pull/3676)).
- 2026-11-30: Implemented AFD lane `lane-heartbeat` reporting on `/heartbeat`
  (`HeartbeatBridge` reading `FACTORY_GATEWAY_HEARTBEAT_TOKEN_FILE` /
  `~/.config/factory-gateway/heartbeat.token`, reporting on startup, every ~60 s or on
  queue/merge change, and `running: false` on stop without ever failing the lane) and interactive
  `/session` hand-offs (`lane_handoff(..., session=True)` / `lane_enqueue(..., session=True)`,
  unseated session entries not counted toward `cells.max`, landing via `pr-merge(enqueue_only=True)`
  behind GitHub's merge queue as sole writer to `main`) plus runbook and factory docs
  ([#3467](https://github.com/lushly-dev/afd/issues/3467), merged in
  [#3682](https://github.com/lushly-dev/afd/pull/3682); live gateway-host deploy and `/heartbeat`
  token issuance held until owner confirmation).
- 2026-11-30: Added `/lane` & `/owner`-only `workflow-rerun` gateway command restricted to open
  bot-authored PR heads (verifying PR open state, bot authorship, exact head SHA, `pull_request`
  workflow run membership, latest run per workflow, and cancelled or sibling-cancelled eligibility
  with idempotent skipping of already-live runs and audit indexing under `pr#<n>`) and routed
  `GitHubRerunMixin._post_reruns` through `GatewayBridge` with fail-closed `GatewayUnavailable`
  ([#3609](https://github.com/lushly-dev/afd/issues/3609), merged in
  [#3683](https://github.com/lushly-dev/afd/pull/3683); live App `actions: write` grant and
  gateway-host deploy held until owner confirmation).
- 2026-12-01: Moved AFD's G1 process files onto the factory gateway and dropped the G1 `door.allow`
  exemptions ([#3468](https://github.com/lushly-dev/afd/issues/3468), code on
  `lush/gateway-process-files-3468`): updated `AGENTS.md` (`factory gateway`),
  `.claude/skills/triage-issues/SKILL.md` (`issue-label`, `issue-comment`, `issue-set`, removed
  `gh issue edit`), `.claude/skills/triage-issues/references/epics.md` (`issue-create`,
  `issue-set` on foreman/owner routes; session keeps `gh` until G5),
  `.claude/skills/prepare-pr/SKILL.md` (`branch-push` & session `lane` mode default),
  `.claude/skills/start-session/SKILL.md` (`issue-claim`, `issue-release`),
  `.claude/skills/run-fleet/SKILL.md` (`claim-list`, `gateway-audit`),
  `endpoints/botcore/plugins/botcore-factory/src/botcore_factory/docs.py` (`issue-claim`,
  `branch-push`, `pr-open`, `verification-record`, `pr-merge`, `pr-status`), and routed
  `scripts/issue-claim.mjs` `claim`/`release` writes through the factory gateway `/session` route
  (`issue-claim`, `issue-release`) with zero `gh` write fallback (moving GitHub Actions'
  `GITHUB_TOKEN` closed-issue cleanup inline in `.github/workflows/clear-closed-claim.yml`);
  removed `scripts/issue-claim.mjs` and `.claude/skills/triage-issues/SKILL.md` from `door.allow`
  in `process.json` (leaving `milestones.G1.landed: false` for `#3469`'s G1 exit run).

- 2026-12-01: Lushly's half of G0 merged on 2026-11-30 at 17:06 (2026-12-01T01:06Z) in
  [lushly#3214](https://github.com/lushly-dev/lushly/pull/3214) as `2aeec781`, closing lushly#3180.
  Its session ran `pnpm check:process` with G0 landed on its commit `f61e3031b`, and the
  lane's final validation, `ci-ok` and `linux` passed on the merge. Read on Lushly's `main`:
  `Docs/operations/factory-gateway/process.json` marks G0 landed. G0 has now landed in both
  repositories.

- 2026-12-02: [#3892](https://github.com/lushly-dev/afd/issues/3892), the gateway on Linux
  (Ubuntu 24.04, systemd), in #3898, written on the Linux lane host. Added beside the macOS
  files, which are unchanged: `install-linux.sh`, `reconfigure-linux.sh`, the unit
  `factory-gateway.service` (`/opt/factory-gateway`, `/var/lib/factory-gateway`,
  `/etc/factory-gateway`, the journal; account `factorygw`; `Restart=always`, `ProtectSystem=strict`
  and the rest of systemd's sandbox, exposure 2.9 by `systemd-analyze security`) and
  `import-data-linux.sh`, the receiving half of the runbook's new "Move the gateway to the Linux
  host". `listen.py` renders and checks a systemd unit (`render --format systemd`, `--unit`).
  The Python service needed no platform change: its paths are relative to `--data`, the key
  check is by uid and mode, and Linux ACLs were already read through `getxattr`. Verified with
  `pytest tests/test_gateway_linux.py tests/test_gateway_listen.py` (the scripts run as copies
  under a temporary root with root's tools stubbed, the import end to end) and a rootless
  rehearsal on the Linux lane host: `install-linux.sh` built a release, rendered and verified
  the unit, issued the owner's token and started the gateway under the user's systemd on a
  loopback port, where `gateway-status` on the owner route answered (`GITHUB_REFUSED` for the
  throwaway App, as expected); an update kept the installed files and the release before; a
  refused configuration left the running release; a start that could not bind was caught after
  12 seconds and the printed rollback brought the last good release back; `reconfigure-linux.sh`
  installed a configuration and restarted. The migration was rehearsed from a stand-in Mac
  gateway (fake GitHub, a claim on an issue, three tokens, a journal day, a mirror with macOS's
  git settings, an AppleDouble file): after `import-data-linux.sh`, the stand-in's tokens opened
  the Linux gateway, `claim-list` listed the same four claims, a second holder got
  `ALREADY_CLAIMED`, the journal continued, the mirror kept its `main` without the macOS
  settings, and the AppleDouble file was left out; archives with a member or link outside the
  directory were refused before the service stopped. Not run: anything as root (the account,
  `/opt`, `/etc`, the system unit and its namespace and capability sandbox, which a user
  manager cannot apply), the Mac-side `tar` and the cut-over itself, all the owner's.
  Review (GPT-6.2 Astra and Claude Opus 5.5, then a focused pass on the fixes) changed the
  scripts:
  - The import rebuilds each mirror in a new bare repository from the archive's objects and
    refs, so no git configuration, hook or alternate from the other host comes with it.
  - It refuses a token store the gateway would not read, takes the install lock, and keeps the
    replaced owner token as `owner.token.before-import`.
  - The install checks `app.pem`'s owner and mode and the existing account (home, other groups,
    a locked password) before it stops anything, verifies the owner's token against the store
    before keeping it, and counts a start only when the service's own process answers 401 on
    the port.
  - All three scripts refuse a unit that systemd would run differently from the checked file:
    drop-ins, or a change not yet loaded.
  - The unit parser follows systemd on blank lines and escaped backslashes.

  The rehearsal was repeated on the fixed scripts:
  - An update installed and answered.
  - A key with mode 640 was refused before the lock.
  - A foreign listener answering 401 on the port did not count as a start: it was caught in
    17 seconds, and `app.last-good` stayed on the release that had answered.
  - A foreign owner token was reissued, and the old one kept.
  - A drop-in that replaced `ExecStart` was refused by all three scripts.
  - Importing an archive whose mirrors carried a hook and `core.fsmonitor` left neither, and
    the hook never ran.

- 2026-12-03: Lushly's half of G1's exit run
  ([#3469](https://github.com/lushly-dev/afd/issues/3469)), on the always-on Mac, with the lane on
  lushly#3248's code or later. G1 stays unlanded until AFD's half, which is combined with the
  factory's Phase 1 measured run ([#3279](https://github.com/lushly-dev/afd/issues/3279), the
  owner's decision of 2026-12-02) and scheduled on the Linux lane host for 2026-12-05.
  - **Before it:** the owner updated the Mac's gateway to `deb152204` and issued that machine's
    `lane`, `session`, `foreman` and `cell` tokens on 2026-12-02. `gateway-status` answered on each
    route.
  - **The run:** one foreman and two cells (Opus 5.5 `medium`), 08:42Z to 11:13Z. lushly#2856 merged
    as [lushly#3264](https://github.com/lushly-dev/lushly/pull/3264) (`1030b671`) and lushly#2987 as
    [lushly#3269](https://github.com/lushly-dev/lushly/pull/3269) (`8529a5db`), with no ejection.
    Two more issues were planned in turn, and other sessions claimed both first.
  - **The bot made every write:** GitHub's timelines of both issues and both pull requests since
    07:14Z hold only the bot and GitHub's merge queue, and the repository's activity log shows the
    bot creating and deleting both branches. Both cells report no direct write, made or skipped.
  - **The journal holds them:** for these two issues, two `issue-claim`, two `branch-push`, two
    `verification-record`, two `pr-open` and four `pr-merge` (the second of each pair runs after the
    merge and releases the claim), and the foreman's two `issue-create` and one `issue-comment`.
  - **`gateway-audit`** for `lushly-dev/lushly`, from 07:14Z to 11:13Z: 36 entries from every
    caller, 35 of them successful. By command: `branch-push` 5, `verification-record` 5, `pr-open` 5
    (one refused, below), `pr-merge` 7, `issue-claim` 6, `issue-create` 3, `issue-comment` 2,
    `issue-label` 3. `outside` had four rows: the queue removing the two pull requests as it merged
    them, and a comment on each of lushly#2363 and lushly#2380 from the owner's account, made by
    other sessions' work on issues they had claimed. An earlier read also listed a label removed
    from lushly#2363 the same way. Sessions may write as the owner until G5, so these are reported
    here and not counted as this run's.
  - **Requests per merge, before:** Lushly kept no summary, but the lane writes each command it runs
    for a branch to that attempt's log, and [`lushly_requests.py`](rate-replay/lushly_requests.py)
    counts the `gh` commands and pushes there. In queue mode on the old code, from 2026-11-26 to
    2026-12-02: 42 merges, 90 queuings and 71 ejections, with 7.3 writes, 128 reads of the merge
    queue and 21 other reads a merge. A failed attempt's requests count towards the merges. Three of
    the queued attempts are left out of the request counts: two whose merged pull requests the lane
    still reads every minute (lushly#3266), and lushly#3248's own landing, which finished on the new
    code.
  - **Requests per merge, in the run:** the same script counts no direct write, 91.5 reads of the
    queue and 8.5 other reads a merge, for two merges on their first queuing. In place of the writes
    the lane made 5 gateway calls a merge, and one gateway call can be several GitHub requests.
  - **Not measured: the gateway's own requests.** Both budgets were read every two minutes. The
    App's showed 76 REST requests and 123 GraphQL points used, but it read zero just after writes
    the journal holds, so the true figure is higher by an unknown amount. The owner's budget is
    shared by every session on the account. Neither gives a figure per merge.
  - **What the comparison shows:** the lane's direct writes are gone. The fall in reads is not the
    gateway's doing: the lane still reads the queue with `gh` about once a minute for each queued
    pull request, and neither of these was queued twice. For each time a branch was queued, the lane
    read the queue 62 times before and 91.5 in the run. G3 replaces that polling. Two merges are too
    few for a rate.
  - **The gateway moved during the run.** The owner's cut-over to the Linux lane host
    ([#3892](https://github.com/lushly-dev/afd/issues/3892)) stopped the Mac's daemon at 08:48Z, and
    the lane paused at its next push with `GATEWAY_UNAVAILABLE`, with nothing pushed another way.
    The new host answered with the same claims, journal and tokens. The lane resumed at 08:52Z and
    pushed the same branch.
  - **Found:** the gateway refused to update a pull request that the owner's account had opened
    before Lushly's lane used the gateway (`NOT_GATEWAY_PR`, lushly#3239), so the lane ejected that
    branch, which was another session's. Its message asks the owner to close such a pull request or
    take it over. Screenshots still go to GitHub by a direct push of `refs/evidence/*`
    ([#3963](https://github.com/lushly-dev/afd/issues/3963)); the run used issues with no visual
    change, so it does not cover that path. `gateway-audit` shows only the first issue of a claim on
    several, and its `outside` list changes between reads
    ([#3964](https://github.com/lushly-dev/afd/issues/3964)).
  - **Checks:** every gateway scenario passes (`pytest tests/test_gateway_scenarios.py`, 20 tests),
    and `check-process.mjs` passes in both repositories.
- 2026-12-03: Cells hold only the read-only GitHub token
  ([#4007](https://github.com/lushly-dev/afd/issues/4007), with
  [#4006](https://github.com/lushly-dev/afd/issues/4006); merged in
  [#4019](https://github.com/lushly-dev/afd/pull/4019)). AFD's measured run on the Linux lane host
  found cells on the owner's sign-in: `factory-cell`'s own `gh` inherited it, and `SessionStart` ran
  before `cell-attach` marked the worktree. `factory-cell` now binds the token or refuses; the cell
  brief's `Factory cell: <branch>` line marks the worktree at the first prompt; and a guard in every
  Claude Code session's Bash takes the token once the worktree is marked. A cell refused
  `FACTORY_LANE_HOST` reads the lane host from the lane's published status.
  - **Checks:** `tests/test_cell_credentials.py` runs the real `factory-cell` with a stub `gh` under an
    inherited `GH_TOKEN` and a `gh` sign-in; `scripts/factory-cell-hook.test.mjs` covers the first
    session. ~~Not yet seen in a cell `delegate_task` started on a cell host.~~ (superseded
    2026-12-12: verified in the `#4040` rollout entry below.)
  - **Open:** Antigravity runs no repository hooks and Codex no prompt hook, so a cell's own shell
    there keeps the host's sign-in
    ([#4012](https://github.com/lushly-dev/afd/issues/4012)).
- 2026-12-03: Factory Gateway moved from the always-on Mac to the Linux lane host
  ([#3892](https://github.com/lushly-dev/afd/issues/3892), steps 1–10 of the runbook's
  [Move the gateway to the Linux host](../../../operations/factory-gateway.md#move-the-gateway-to-the-linux-host);
  downtime about 70 s, 08:47:53Z to 08:49:04Z, no rollback).
  - **Install and sandbox check (steps 1–4, while the always-on Mac kept serving):**
    `install-linux.sh` ran as root on the Linux lane host from `origin/main` (`REVISION`
    `0fd9e50dd`), creating the `factorygw` system account, `/opt/factory-gateway`,
    `/etc/factory-gateway` and `/var/lib/factory-gateway`, and installing the hardened systemd unit
    (`systemd-analyze security factory-gateway` exposure score **1.5 (OK)**). `gateway-status` on
    the owner route answered as `lushly-factory-gateway[bot]` for both repositories
    (`lushly-dev/afd` and `lushly-dev/lushly`); the service was then disabled and stopped until the
    cut-over. `app.pem` was streamed over SSH from the always-on Mac and its temporary home-folder
    copy removed after install.
  - **Cut-over and import (steps 5–9):** stopped `dev.lushly.factory-gateway` on the always-on Mac
    (`launchctl bootout`) and moved its plist to `dev.lushly.factory-gateway.plist.off`; streamed
    `/Library/FactoryGateway/data` (`tar --no-mac-metadata --no-xattrs`) over SSH and imported it
    with `import-data-linux.sh` (15 tokens, 6 journal days and 2 bare mirrors migrated;
    `factory-gateway.service` active and enabled; the Linux host's `owner.token` reissued against
    the imported store). Verified on the Linux lane host: `gateway-status` passes on both `owner`
    and `foreman` routes with journal size unchanged at 819,993 bytes; `claim-list` counts matched
    before and after (6 in `lushly-dev/afd`, 10 in `lushly-dev/lushly`, same issue numbers); and
    `gateway-audit` for `lushly-dev/afd` retained the always-on Mac's prior writes. One Lushly
    branch (`claude/2856-seed-pack-duplicates`,
    [lushly#3264](https://github.com/lushly-dev/lushly/pull/3264)) hit `GATEWAY_UNAVAILABLE` at
    08:48:45Z during the 70 s window, paused without falling back to `gh`, resumed at 08:52:38Z and
    merged at 09:50:15Z.
  - **Caller addresses repointed (step 10, last address updated 2026-12-03 at 22:29 PST /
    2026-12-04T06:29Z; verification partial):**
    - Linux lane host (`lane.env`, `t3.env`, `shell.sh`, `60-factory-gateway.conf`, user systemd
      env; `afd-lane` restarted; `factory-gateway mcp --check` exited 0; a doubled-URL edit in
      `shell.sh` was repaired afterward);
    - always-on Mac (`.zshenv`, `launchctl setenv`, Lushly merge lane's `gateway.url` dial;
      `factory-gateway mcp --check` exited 0);
    - Windows workstation (`FACTORY_GATEWAY_URL` user env var; confirmed HTTP 401 without token;
      `mcp --check` skipped because no route or token is configured there);
    - cell hosts (T3 sessions restarted on the new address; `mcp --check` not run);
    - laptop (`.zshenv` and `launchctl`; confirmed HTTP 401 without token; `mcp --check` skipped
      because no tokens exist on the laptop; open apps and shells still need a restart).
    - Both lanes (`lushly-dev/afd` on the Linux lane host and `lushly-dev/lushly` on the always-on
      Mac) reported `running: true, stale: false` to the Linux gateway, and the private operations
      record was updated ([lushly-ops#73](https://github.com/lushly-dev/lushly-ops/pull/73),
      [lushly-ops#74](https://github.com/lushly-dev/lushly-ops/pull/74)).
  - **Not yet verified:** a full reboot of the Linux lane host to confirm boot start after
    `tailscaled.service` (the runbook's
    [Restart and boot](../../../operations/factory-gateway.md#restart-and-boot) check) has not been
    tried yet.
  - **Open (owner step 11):** replace the GitHub App private key
    ([Replace the App's key](../../../operations/factory-gateway.md#replace-the-apps-key)), since
    `app.pem` left the always-on Mac over SSH, and delete the old key on GitHub (plus any old
    `.pem` download on the Windows workstation); on or after ~2026-12-07, remove
    `~/factory-gateway-data.tar`, `~/gateway.json`, `/var/lib/factory-gateway.before-import-*` and
    `~/.config/factory-gateway/owner.token.before-import-*` on the Linux lane host, and remove the
    always-on Mac's old install (keeping `~/.config/factory-gateway` while it calls the gateway).
- 2026-12-04: Three route gaps from AFD's measured run and Lushly's exit run, closed in one
  pull request (built and tested against the fake GitHub and real git; not yet deployed to the
  gateway host, so none has run live).
  - **Follow-ups and closing ([#4043](https://github.com/lushly-dev/afd/issues/4043)).** The cell
    route gains `issue-create`, limited to a keyed follow-up: a `dedupe_key`, and a `parent` or
    the `needs:repro` label (`NOT_A_FOLLOW_UP` otherwise). The foreman and owner gain
    `issue-state`, which closes an issue with a reason (`completed`, `not_planned`, `duplicate`)
    or reopens it; the journal keeps its direction (`state`) for the audit.
  - **Host records ([#3851](https://github.com/lushly-dev/afd/issues/3851)).** `ref-publish` and
    `ref-delete` take `refs/factory/hosts/<alias>` (`host.json` only, its `id` the alias, at most
    16 KiB) on `session`, `foreman`, `lane` and `owner`; the session route gains `ref-delete` and
    the foreman `ref-publish` for them. Each record is bound in the gateway's state to the
    machine the first writer's token names (the actor after `@`), so another machine's record
    is `FORBIDDEN`, except to the owner; a record pushed before this change is taken by the
    first machine that writes it. `CliGit.publish_host_record` and `delete_host_record` call the
    gateway and fail closed with `GATEWAY_UNAVAILABLE`; no `git push` remains for factory refs.
    #3467 never moved them, as the 2026-11-30 entry expected.
  - **UX captures ([#3963](https://github.com/lushly-dev/afd/issues/3963), the gateway's half).**
    `evidence-publish` on `cell`, `session` and `owner` publishes an uploaded capture commit to
    `refs/evidence/issue-<n>` for the holder of that issue's claim, after reading it from the
    mirror (flat PNG, JPEG, WebP and GIF matching their type, 5 MiB each and 20 MiB in all, an
    optional secret-scanned `README.md`, its only parent the ref's tip). Open: Lushly's
    `pr-evidence.mjs` and the lane's `refs/notes/lushly-web-bundle` push, in Lushly.
  - **Owner steps:** deploy the gateway at this change before a cell files a follow-up or a
    machine probes on a build with it: a probe against the running gateway is refused
    (`REF_NOT_ALLOWED`) and fails closed. Each machine's token must name its machine
    (`<role>@<machine>`) for the lane and a session on one machine to share its record's
    binding.
- 2026-12-04: The foreman takes a pull request out of the merge queue with `pr-dequeue`
  ([#4047](https://github.com/lushly-dev/afd/issues/4047), branch
  `t3/gateway-foreman-dequeue-4047`). It runs the cancel `pr-merge` runs, so its only GitHub writes
  turn auto-merge off and dequeue, and it is refused `HEAD_MOVED` for a head other than the one
  given, checked first and again before a second write (GitHub's dequeue takes no head). The
  journal keeps `dequeued`, and `gateway-audit` lists the call under the pull request. AFD's
  `run-fleet` runbook points at it.
  - **Checks:** `tests/test_gateway_routes.py`: the foreman route serves `pr-dequeue` and still
    refuses `pr-merge`; with `merge_pull`, `enable_auto_merge`, `enqueue_pull`, `add_comment` and
    `set_labels` made to fail, `pr-dequeue` succeeds on a queued, an auto-merge, a green unqueued
    and a merged pull request; a stale head is refused in every state and on the second write.
  - **Open:** the gateway on the lane host serves it only once updated to the merged commit
    ([Update the code](../../../operations/factory-gateway.md#update-the-code)); then Lushly's
    `run-fleet` skill and `merge-lane.md` point at it.
- 2026-12-04: AFD's half of G1's exit run
  ([#3469](https://github.com/lushly-dev/afd/issues/3469)), combined with the factory's Phase 1
  measured run ([#3279](https://github.com/lushly-dev/afd/issues/3279)) on the Linux lane host
  (`host-0a77e34c`). The owner's decision of 2026-12-03 moved it forward from 2026-12-05. G1 is
  marked landed (below).
  - **The run:** the runId is `run-6`, followed by `run-7` and `run-8` after two lane restarts made
    by the Loam OS session. The UTC window was 2026-12-03T19:28:41Z to 2026-12-04T15:08:42Z, with
    three cells on Opus 5.5 `medium` and a foreman that changed sessions twice. The three cells
    merged through GitHub's merge queue, with none dropped: #551 as
    [#4036](https://github.com/lushly-dev/afd/pull/4036), #1085 as
    [#4056](https://github.com/lushly-dev/afd/pull/4056) and #921 as
    [#4026](https://github.com/lushly-dev/afd/pull/4026). The lane's numbers and the host's
    conditions are in the
    [software factory status](../software-factory/STATUS.md#fleet-runs).
  - **`gateway-audit`** for `lushly-dev/afd` since 19:28:41Z (limit 200, 2 pages): 289 journal
    entries (seq 28 to 316), from every caller. 285 succeeded.
  - **Journal writes by command** (succeeded/failed):

    | Command | Writes |
    | --- | --- |
    | `ref-publish` | 74/0 |
    | `issue-claim` | 50/0 |
    | `issue-label` | 27/0 |
    | `branch-push` | 26/0 |
    | `ref-delete` | 23/0 |
    | `issue-release` | 22/0 |
    | `issue-create` | 19/3 |
    | `issue-comment` | 12/0 |
    | `issue-set` | 10/0 |
    | `pr-open` | 9/1 |
    | `verification-record` | 7/0 |
    | `pr-merge` | 6/0 |

    Each failed `issue-create` was followed by a successful retry. Two of them were `LABEL_UNKNOWN`,
    for `area:factory` and `risk:low`. The failed `pr-open` was the lane's for #551:
    `CLOSING_KEYWORD_IN_BODY: The body holds a closing keyword; the gateway writes those from
    closes[]` ([#4034](https://github.com/lushly-dev/afd/issues/4034)).
  - **By actor:** the lane host's `lane` 126, its `foreman` 94, its `cell` 13 and its `session` 3;
    sessions on three other machines 21, 16 and 15; owner 1. The lane host's `foreman` actor covers
    every session there that inherits the T3 service's foreman route, not only the lane's foreman.
  - **`outside`: all settled, none of it factory work.** From the run's start to 03:22Z, it held
    the owner's interactive sessions on two other machines (the #4007 fix, and #3697 and #3700), and
    the claim-release workflow on #4006 and #4007. The final read held 67 entries from 08:36Z, as
    the window had moved ([#3964](https://github.com/lushly-dev/afd/issues/3964)):
    - 12 comments by the owner's account from interactive sessions;
    - 9 issue closes GitHub made when owner-authored session pull requests with closing keywords
      merged;
    - 8 commit references from session branches;
    - 28 comments and 9 label removals by the claim-release-on-close workflow;
    - the merge queue's removal of #4026 as it merged.

    The owner also closed pull requests #3686, #3681 and #3687 by hand at about 19:40Z, which the
    audit does not list.
  - **No direct pushes by the lane or the cells:** their queue, branch and hand-off refs went
    through the gateway. `branch-push` wrote 19 `refs/factory/queue/*` and 7 `refs/heads/fleet/*`.
    `ref-publish` wrote 72 `refs/factory/handoff/*` and 2 inbox refs. The `refs/factory/hosts/*`
    host records are still pushed directly by each machine's host probe
    ([#3851](https://github.com/lushly-dev/afd/issues/3851)), outside the journal. Three of the four
    were last written on 2026-11-30, before the run; the lane host's own was last written after it.
    [#4091](https://github.com/lushly-dev/afd/pull/4091) routes them through `ref-publish` (merged
    11:13:38Z, during the run; not yet deployed, per the entry above). By the owner's decision of
    2026-12-02 ([on #3469](https://github.com/lushly-dev/afd/issues/3469#issuecomment-7367853385)),
    #3851 does not block G1's exit and stays a follow-up after G1. The cells made no `gh` write,
    and the foreman used `gh` only to read.
  - **Refused, word for word:** `GATEWAY_UNAVAILABLE: Could not read FACTORY_GATEWAY_TOKEN_FILE
    (unreadable (FileNotFoundError))` for cell #551 at about 19:45Z, before the cell token was on
    the host. The two `LABEL_UNKNOWN` refusals read "area:factory is not a label lushly-dev/afd
    defines" and "risk:low is not a label lushly-dev/afd defines".
  - **Skipped for lack of a command:** cell #921 could not file a `needs:repro` issue, because the
    cell route had no `issue-create`, so the foreman filed
    [#4035](https://github.com/lushly-dev/afd/issues/4035). No command closes an issue, so #4015
    was commented on and left for ops. Both gaps are
    [#4043](https://github.com/lushly-dev/afd/issues/4043).
  - **Credential finding:** cells that `delegate_task` started ran on an inherited owner-level
    credential ([#4007](https://github.com/lushly-dev/afd/issues/4007)). Their `factory-cell`
    `gh variable get` read `FACTORY_LANE_HOST` where the read-only token was refused. These were
    reads; no write went around the gateway. It was fixed by
    [#4019](https://github.com/lushly-dev/afd/pull/4019), merged 2026-12-03T23:58:33Z during the
    run (see the 2026-12-03 entry above).
  - **Requests per merge:** cannot be measured for AFD's run. Every session on the host draws on
    the owner's token, so its use cannot be split between factory work and session work, and the
    owner's REST quota ran out from about 09:40Z to 10:11:56Z. G1's requests-per-merge comparison
    with the count from before the gateway rests on Lushly's run, in its entry of 2026-12-03. The
    owner accepted AFD's run without the figure on 2026-12-04 ("agree with both, go ahead",
    relayed by the #1550 epic session).
  - **G1 landed:** `process.json` marks G1 `landed`, and `check-process.mjs` passes with it.
    Lushly's half is [lushly#3416](https://github.com/lushly-dev/lushly/pull/3416), which marks G1
    landed in Lushly's `Docs/operations/factory-gateway/process.json`. It merged on
    2026-12-04 (2026-12-05T03:34:33Z) as `e378522a`, after its two agent review lanes approved it,
    and this pull request waited for that merge before entering AFD's queue. Lushly's check also passed with G1
    flipped in a scratch copy of its `main`. The files and the pull requests that changed them are
    in the G1 row under Milestones.
- 2026-12-05: G2 started ([#3470](https://github.com/lushly-dev/afd/issues/3470), branch
  `t3/factory-gateway-g2-review-record`), once G1's exit was recorded in #4124 and Lushly's flip
  merged (lushly#3416).
  - **Gateway:** `review-record` refuses a passing review whose lanes are all `self` or
    `self-review` (`REVIEW_NOT_INDEPENDENT`), as `scripts/review-record.mjs` does, a lane named
    twice in any case (`LANE_REPEATED`) and a blank one. Reviews are kept per repository, where
    they were kept per SHA alone, so a record from before this change is not found and is recorded
    again (the old entries stay in the gateway's state, unread). `factory/review` is published by
    the same rule (`gateway/reviews.py`), not by a stored verdict, with the rule's reason as its
    summary. Lane, model and effort are now one line of at most 100 characters, as the script
    takes them (255 before). The gateway compares lane names trimmed and in any case; the script
    compares them exactly, so it is the looser of the two until the lane reads the gateway. The `session` route serves it, so a session records the review of the
    branch it hands off. The gateway's `docs` topic gains a Reviews section.
  - **Factory plugin:** `factory-cell call review-record {worktree, lanes, session?}` records the
    worktree's clean, committed head through the gateway (`DIRTY_WORKTREE` otherwise; the
    gateway's refusals keep their codes). The adapter's new `review_source` (`evidence`, the
    default, or `gateway`) makes `lane-enqueue` refuse `REVIEW_MISSING` and the lane eject
    `review-unverified` unless `review-get` shows a passing record of the exact head with a lane
    besides a self-review. A gateway that cannot answer pauses the lane rather than ejecting, and a
    hand-off needs no carried record. No verifier from the branch or the base runs in that mode.
  - **Process:** `prepare-pr`'s lane mode records the review both ways until AFD's `botcore.toml`
    sets `review_source = "gateway"`.
  - **Checks:** `tests/test_gateway_reviews.py` (the rules, the session route, the GitHub port, the
    lane, `lane-enqueue` and the cell command) and the existing gateway, lane, queue and hand-off
    suites.
  - **Open, in order:** update the gateway on the lane host to the merged commit; set
    `review_source = "gateway"` in AFD's `botcore.toml` and drop the worktree record from
    `prepare-pr`; see `factory/review` published on a real push; name `review-record` in
    `review-code` (a Botcore-sourced skill, so a Botcore change with its provenance record);
    Lushly's side (`review-code-lushly`, `review-lanes.md`, `prepare-pr`,
    `check-review-lanes.mjs --verify-handoff`); making `factory/review` required, under each
    repository's gate rules; then the exit fleet run and `landed` in both `process.json` files.
  - **Follow-up (raised in review, 2026-12-05):** any caller on the `cell` or `session` route can
    replace the record of any head in a repository, another cell's included, and the record's
    `branch` is not checked against the queued branch. A cell already writes its own verdicts, so
    this is no weaker for its own head; binding a record to its first writer, or to the head of
    `refs/factory/queue/<branch>`, would close it before the lane reads the gateway's records.
- 2026-12-05 (later): #4257 merged as `85d815b`, and the owner updated the gateway on the lane host
  to that release. Branch `t3/factory-gateway-g2-review-source` makes the switch.
  - **Adapter:** AFD's `botcore.toml` sets `review_source = "gateway"` in place of
    `review_evidence`. Once that is on `main` and the lane restarts, `lane-enqueue` and the lane
    read each head's review from the gateway's `review-get`; `scripts/review-record.mjs` no longer
    decides one (it stays for now, unused by the lane; retiring it is a later step).
  - **Process:** `prepare-pr`'s lane mode records the review only with `factory-cell call
    review-record`; the fleet runbook's `review-unverified` row and the gateway runbook's session
    hand-off say the same.
  - **Cutover (owner's decision, 2026-12-06 ~00:35Z, relayed by the CI/lane hub):** land the
    switch and accept the ejections it causes. Session (`t3/*`) branches now land as ordinary pull
    requests through GitHub's merge queue, not the lane, so this branch does too; cells
    (`fleet/*`) and the Loam OS planted branches stay in the lane. The lane reads the new adapter
    only when it restarts, so the foreman restarts it as soon as this merges, timed with the
    #4321 host deploy. Until then the lane checks the old way: a cell that records only through
    the gateway is ejected `review-unverified`, and a head queued before the switch is ejected
    when it next reaches validation. Both are migration ejections, which the foreman excuses
    (`ejection-excuse`) so they do not count toward `cells.maxEjections`. The cell records again,
    after `pnpm base:sync` and a fresh review if its `factory-cell` predates #4257, and enqueues
    again. The fleet runbook's `review-unverified` row says this.
  - **Queued heads (`review-get`, 2026-12-06):** of the 10 heads in AFD's lane queue, two had a
    passing gateway record (`lush/intake-author-rule` and `t3/hosted-violet-key-namespaces`) and
    eight had none. An earlier read at 2026-12-05 10:41Z found none for any of the 10 heads queued
    then.
  - **Records are not bound to their writer
    ([#4365](https://github.com/lushly-dev/afd/issues/4365), from the review of this switch):**
    any `cell` or `session` caller can write or replace the review of any head, and the lane does
    not compare the record's `branch` with the queued branch. The worktree record had the same
    gap on the lane host, where every cell runs as one OS user, but the gateway widens who can
    write a record from that one host's user to every `cell` and `session` token holder in the
    fleet, on any machine. The impact stays low, since a cell could already invent passing lanes
    for its own head. The gateway cannot yet tell cells apart (all cells on a host share one
    `cell.token`), so closing it needs a per-cell identity first. (Superseded 2026-12-08: the
    owner decided to give each writer its own credential; the design and rollout are G2's
    amendment, in the 2026-12-08 entry below.)
  - **Checks:** `tests/test_adapter.py` pins AFD's `review_source = "gateway"`;
    `tests/test_lane_git.py`'s two tests of `scripts/review-record.mjs` now take the evidence mode
    from AFD's adapter explicitly, since AFD's adapter no longer names it.

- 2026-12-06: Lushly's side of G2 merged (lushly#3789, `22c7fb0`): `review-record.mjs` records
  through the gateway and `check-review-lanes.mjs --verify-handoff --head` reads `review-get`. The
  first live `factory/review` (success) was published at 14:39:53Z on a Lushly lane push. The owner
  then decided (2026-12-06): make `factory/review` required in Lushly now, and hold AFD until its
  lane pushes through the gateway.
  - **Why the gateway must carry a review:** Lushly's merge lane merges `origin/main` into each
    branch (`merge-lane-worker.mjs`'s `integrate`) before it pushes through `branch-push`. The
    pushed head is therefore not the head the cell recorded, the gateway publishes no check on it,
    and a required `factory/review` would take nearly every lane pull request out of the queue.
  - **Gateway (branch `t3/factory-gateway-g2-review-carry`):** `branch-push` publishes
    `factory/review` on a head with no record of its own from the record of the nearest commit it
    was made from by clean merges of main (`uploads.mirror_merged_from`, at most
    `MAX_CARRIED_MERGES` = 8 merges back). Each merge must have two parents, its second on the
    mirror's `main`, and a tree equal to what `git merge-tree --write-tree` writes for those
    parents. A hand resolution, an edit in the merge or a merge of anything not on main carries
    nothing. The check's summary names the reviewed head. `review-get` still answers only for the
    head recorded, and the nearest record wins (the merge's own first). The walk stops at the first
    commit with a record, runs within `CARRY_GIT_SECONDS` (20) since it runs inside a push under
    the state lock, and keeps the links it read when a later git call fails; any other failure
    carries nothing and leaves the push standing. Lushly's `.gitattributes` names no merge driver
    and ghostwheel's git is 2.43 (`merge-tree --write-tree` needs 2.38).
  - **Review:** one independent lane (Opus 5.5, high): no blocker; the deadline, the early stop,
    the partial chain, the push-standing catch and six more tests came from it. Noted, not
    changed: the mirror's main is refreshed per upload, so a main rewound within an upload's hour
    still counts; and the carry covers lane-pushed heads only, not GitHub `merge_group` commits
    (main first), so `factory/review` stays out of a GitHub ruleset's required checks.
  - **Checks:** `tests/test_gateway_review_carry.py` (18 tests against a real bare mirror; the
    three carry tests fail without the change), and the gateway suites.
  - **Open:** deploy the gateway release on ghostwheel; then Lushly's pre-queue guard requires
    `factory/review` on lane-queued heads behind its own switch, turned on once queued heads show
    the check.

- 2026-12-05: the owner's token off disk (#4175, under #4142; the owner's decision on #4169).
  Install and import no longer issue an owner token or write `~/.config/factory-gateway/owner.token`
  or its copies; they report the data's active owner tokens through a new admin command,
  `token owner`. The owner issues or rotates one with its `--issue` or `--rotate`, from a terminal
  of their own: shown there once, never on standard output, in a log or in a file, and revoked
  unless acknowledged with Enter. `lane-host-probe` lists any `owner.token*` left in that
  directory among what the machine lacks. The runbook's owner-route calls take a token file
  given for that call. ~~Not live until the gateway is reinstalled from `main`.~~ (superseded
  2026-12-06: merged as [#4419](https://github.com/lushly-dev/afd/pull/4419) and reinstalled on
  the gateway host from `main` the same day). A file already on a host stays until the owner
  deletes it, and the probe names it until then. After the reinstall the owner rotated the token
  from their own terminal (the first live run of the handover through `sudo -u`), the
  `owner.token` still on the host was deleted, and `lane-host-probe` reported the host ready
  with nothing missing.

- 2026-12-07: `review-record` keeps the reviewed base
  ([#4456](https://github.com/lushly-dev/afd/issues/4456), from lushly#3786; in
  [#4550](https://github.com/lushly-dev/afd/pull/4550)). It takes an optional `base` (a full SHA, not the head:
  `VALIDATION_ERROR`), stores it on the record and returns it from `review-record` and
  `review-get`; records without one stay valid. Lushly's `review-record.mjs` then passes the
  branch's merge-base with `origin/main`, and `check-review-lanes.mjs --verify-handoff --head`
  refuses a narrower caller-supplied `--base` once `record.base` is present. The gateway does not
  check that `base` is an ancestor of the head (it may not hold the objects before the push), so
  the base is the recorder's word, bound to the head like the verdicts.
  - **Checks:** `tests/test_gateway_reviews.py` (kept and returned, absent stays valid, a base
    equal to the head or not a full SHA refused).

- 2026-12-07: the review carries across a clean rebase onto main
  ([#4595](https://github.com/lushly-dev/afd/issues/4595), branch `t3/gateway-carry-rebase-4595`).
  AFD's first lane push after the carry was deployed, afd#4490 at `c86d3e823` (18:06Z), got no
  `factory/review`: AFD's lane rebases a branch's one commit onto main where Lushly's merges, and
  the walk above follows merges only. `c86d3e823` is a clean rebase of the reviewed `bd49b6db1`
  (the same patch-id, and `git merge-tree --write-tree --merge-base=9e718dfa9 68627ebaf bd49b6db1`
  writes its tree exactly; reported by the Factory Manager). `branch-push` now carries, for a
  head of one commit with no record and no merge to walk, the record of the newest reviewed head
  of the same branch (the record's `branch`, from `refs/heads/<branch>` or the lane's
  `refs/factory/queue/<branch>`) it is a clean rebase of
  (`uploads.mirror_rebased_from`, at most `MAX_REBASE_CANDIDATES` = 8 tried). The head's parent
  must be on the mirror's `main`, the reviewed commit's parent an ancestor of it, and
  `git merge-tree --write-tree --merge-base=<reviewed parent> <head parent> <reviewed>` clean
  and equal to the head's tree. The summary says "carried across a clean rebase onto main". It
  runs under the mirror's lock with its own `CARRY_GIT_SECONDS` deadline after the merge walk's,
  so a push without a record of its own spends at most twice that in git; a candidate the mirror
  lacks passes to the next, and any other failure carries nothing and leaves the push standing.
  `merge-tree --merge-base` needs git 2.40 on the gateway host (ghostwheel has 2.43). The lane
  pushes the rebase from a bundle that holds only it (`^origin/main H`), hours after the cell's
  queue push, whose upload has expired and been pruned by then, so an expiring upload's heads
  with a review record are kept under `refs/reviewed/<sha>` (the newest `MAX_KEPT_REVIEWED` =
  256 per mirror, by commit date). On the live commits (a bare mirror over this clone's objects)
  the merge walk finds nothing and the rebase check finds `bd49b6db1`.
  - **Review:** Opus 5.5 (high) found the blocker the keep fixes: the reviewed commit was pruned
    before the lane pushed, which the first tests missed by uploading it just before; also the
    untested parent-ancestry rule, the record order and the deadline wording, all now covered.
    It traced the soundness questions (a head with unreviewed content cannot carry; `main` is
    only fetched from GitHub; records are per repository; a forged record's `branch` carries
    only onto content equal to what it names) and found them sound. Gemini 4 Neon (high) stood
    in for GPT-6.2 Astra, whose usage limit was reached: no blocker; from it, a candidate `main`
    already holds carries nothing (a re-application after its revert wrote the reviewed tree),
    records of one second are read newest first (a record made again moves to the end), and the
    expiry reads the records under the state lock. Noted, not changed: the keep's bound orders
    by commit date, not record time (it fails closed), and the rebase tests share the carry
    tests' fixture by import, with `noqa` lines, rather than moving it.
  - **Split:** merged with main's #4552, `service.py` reached 1527 lines, past the 1500-line
    gate, so the review's publication and carry (`publish_review`, `review_for`) moved to
    `gateway/service_reviews.py`, beside `service_refs.py`, and `REVIEW` to `reviews.py`.
  - **Checks:** `tests/test_gateway_review_rebase.py` (22 tests against a real bare mirror; the
    three carry tests fail without the rebase check, the expiry test without the keep, and the
    one-second and landed-candidate tests without their fixes) and
    `tests/test_gateway_review_carry.py`.
  - **Open:** the Botcore release and the gateway update on ghostwheel are the owner's; then an
    AFD lane push shows the carried check, which G2's exit waits on.
- 2026-12-07: a claim is bound to the token that made it
  ([#4080](https://github.com/lushly-dev/afd/issues/4080)). `issue-claim` keeps the maker's
  actor and route in `state.json` (`claimMakers`, never in the public comment; a record is
  dropped at release, or a week after its lease); renewing or releasing the claim, or
  `evidence-publish` on it, with another token refuses `CLAIM_NOT_YOURS`. Exceptions: the owner
  route; the lane (it acts for every queued entry, so `pr-open` and `pr-merge` keep the
  branch-only `CLAIM_LOST`); and a cell on its foreman's or lane's claim, only when both actors
  name the same machine (`cell@<machine>`), until per-cell tokens
  ([#4365](https://github.com/lushly-dev/afd/issues/4365)). The owner's own claims are recorded;
  a renewal keeps the maker; the record is written before the comment and dropped at a merge's
  release. A claim with no record keeps working, unbound, until its lease runs out.
- 2026-12-08: the lane's exemption covers only queued entries
  ([#4634](https://github.com/lushly-dev/afd/issues/4634)). The lane route renews or releases a
  claim another token made only while that branch has a `refs/factory/queue/<branch>` ref, and at
  merge; any other claim is checked as any caller's (`CLAIM_NOT_YOURS`). `lane-drop` releases
  before it deletes the queue ref, which `test_real_gateway.py` pins. The ref's existence is the
  whole test: binding it to its pusher was declined, since the lane token can already push and
  merge. Merged in [#4738](https://github.com/lushly-dev/afd/pull/4738).
  - **Checks:** `tests/test_gateway_claim_makers.py` (release and renewal by another session
    token refused, the owner, a legacy claim, the maker off GitHub) and
    `tests/test_gateway_evidence.py` (another session token, and a cell on another machine's
    foreman claim, publish nothing).
  - **Open:** the Botcore release and the gateway update on the lane host are the owner's.
    Before the update, any cell or foreman token whose actor names no machine is issued again
    as `cell@<host>` / `foreman@<host>`, or its cells' `evidence-publish` refuses. Session claims
    made before the update stay unbound until their lease ends. The lane may still release or
    renew any claim directly; narrowing it to queued entries is
    [#4634](https://github.com/lushly-dev/afd/issues/4634).

- 2026-12-08: each writer its own credential, written as G2's amendment
  ([#4365](https://github.com/lushly-dev/afd/issues/4365)).
  - **The decision.** The owner decided, relayed through Focus, to retire the shared `cell.token`
    and give each writer its own credential. The change is written into the proposal before
    anything is built, and no live secret is rotated or revoked without asking the owner.
  - **The design.** The proposal now holds:
    - [Writers](factory-gateway.proposal.md#callers-tokens-and-policy) and the three `writer-*`
      commands;
    - the `review-record` and `review-get` changes, in the commands table;
    - a Security row;
    - job 21;
    - [G2's amendment](factory-gateway.proposal.md#g2-review-as-a-record), with its builds, its
      process files, a five-step rollout and the exit.

    A writer token is bound to one repository and one branch. Its actor (`cell:<branch>@<machine>`
    or `session:<branch>@<machine>`) keeps the `@<machine>` suffix, which the claim-maker rule of
    [#4649](https://github.com/lushly-dev/afd/pull/4649) (open on 2026-12-08) uses.
  - **The plan:**
    1. Build, with both switches off: `writers.required` and AFD's `review_writer`.
    2. The owner releases Botcore and updates the gateway.
    3. Cells and sessions start issuing writer tokens, and `gateway-audit` reports writes without
       one.
    4. The owner approves revoking the shared `cell@<host>` tokens and removing `cell.token`.
    5. Turn both switches on, and remove the fallback.
  - **Review of the design (Opus 5.5, high).** It found four blockers, all fixed in the proposal
    before any build:
    - a session or foreman could take over another branch's writer; now only the claim holder
      issues, and only the issuer replaces;
    - a foreman could name any machine; the machine is now the issuer's;
    - the bearer check lives in Botcore's token store, so writer tokens are a scope there, a
      Botcore release;
    - a cell started before it is attached had no path to a token; it now waits on
      `WRITER_MISSING`.

    Its improvements were also taken: what a writer token opens, records outliving their writer,
    carried reviews keeping their writer, Lushly's own switch, lazy session writers, and the
    reading of "ask before revoking", which is left for the owner to confirm.
  - **Open:**
    - Steps 1–5. Step 1 is the next pull request, and its scenario file (job 21) lands with it,
      since the scenarios run against the gateway.
    - Step 2 is the owner's release and update.
    - Step 4 waits on the owner, by the decision.
    - The owner is also asked to confirm that automatic writer-token revocations are outside the
      ask-first rule.

- 2026-12-08: writer rollout step 1a, Botcore's scoped tokens and the gateway's writers
  ([#4365](https://github.com/lushly-dev/afd/issues/4365)).
  - **The owner's decisions.** The owner confirmed the reading of the ask-first rule, and asked
    for step 1 with the checks off (Owner decisions, above).
  - **Botcore.** `host_tokens.TokenRecord` takes an optional `scope` (`repo`, `branch`, `kind`,
    `issuer`) and `expiresAt`. A lapsed token, or one whose scope or expiry this version cannot
    read, is not active. `host_http.current_token()` gives a command the verified token behind
    the call, over either surface.
  - **The gateway (`gateway/writers.py`).** It adds:
    - `writer-issue`, `writer-revoke` and `writer-list`;
    - the binding of a writer's `review-record`, `branch-push` and inbox `ref-publish` to its
      branch;
    - `RECORD_NOT_YOURS`;
    - a writer acting as its issuer for claims;
    - `writers.required` (off), which also gates the merge carry's branch check and the
      `failure` publish of a record no writer made.

    `review-record` keeps `writer`, and `review-get` returns it with `branch`.
  - **Checks:**
    - `tests/test_gateway_writers.py`;
    - one HTTP test in `test_gateway_server.py`;
    - Botcore's scope tests in `test_host_tokens.py` and `test_host_http.py`;
    - job 21 (`scenarios/21-…`, on the session route).

    With the switches off, every gateway test that ran before passes unchanged.
  - **Open:**
    - Step 1b: the lane's switch, issuing at `cell-attach` and in the session clients,
      revocations, and the audit.
    - Step 2, the owner's Botcore release and gateway update. It needs this Botcore, since the
      gateway imports `current_token`.

- 2026-12-09: writer rollout step 1b, the factory's side of the writers
  ([#4365](https://github.com/lushly-dev/afd/issues/4365)). Step 1a landed in #4688.
  - **The lane.** The adapter's `review_writer` (`any`, the default, or `bound`). With `bound`
    the lane accepts only a record of the queued branch whose writer was bound to it: a `session`
    writer for a session's entry and a `cell` writer otherwise.
  - **Cells.** `cell-attach` with a worktree issues the cell's writer on the foreman route into
    `<worktree>/.factory/cell.token` (`0600`) and keeps its id in the cell record, or
    `writerRefused` with the gateway's reason; the attach never fails for it. `factory-cell`
    prefers that token to the host's `cell.token`, and a cell with neither is refused
    `WRITER_MISSING`.
  - **Sessions.** `factory-cell` on the session route issues the session's own writer lazily, at
    its first review record, queue push or inbox hand-off, keeps it in
    `.factory/session-writer.token`, and issues again for another branch, near its lapse or when
    the gateway answers `UNAUTHORIZED`. Only those writes go through it: claims and host records
    keep the session's own token. A gateway that issues none leaves the session's token in use.
  - **Revocations.** `lane-drop` and `cell-park` revoke the branch's writers and remove the
    worktree's `cell.token`, and the lane does when the branch lands. Each is best effort: a
    writer left active lapses. A parked cell is attached again before it resumes, and a lapsed
    cell writer is never presented (`cell-writer.json` keeps its lapse). The session route now
    serves `writer-list`, so a session's own `lane-drop` revokes its writer; a foreman's drop of a
    session's entry leaves the session's writer to lapse or to the lane's landing.
  - **The audit.** `gateway-audit` answers `withoutWriter`, the reviews and queue pushes made by a
    token that is no writer, by actor.
  - **Checked:** the journal never holds a writer's token (it keeps a write's `success` only),
    now a test in `test_gateway_server.py`.
  - **Open:** Lushly's `scripts/review-record.mjs` issues the session writer in Lushly's
    repository. Step 2, the owner's Botcore release and gateway update. Step 3 waits on every
    foreman token naming its machine.

- 2026-12-09: G2 landed ([#3470](https://github.com/lushly-dev/afd/issues/3470)), its original exit
  met; the amendment ([#4365](https://github.com/lushly-dev/afd/issues/4365)) stays open with its
  own exit.
  - **The rebase carry is live.** [#4602](https://github.com/lushly-dev/afd/pull/4602) runs on the
    gateway since 2026-12-08 07:32:55Z (release `9a2207de3`, from the source checkout; the
    rollback is `4b690249a`). The first AFD lane push whose cell recorded its review after that,
    [#4795](https://github.com/lushly-dev/afd/pull/4795), pushed `b1e05a782`, a one-commit rebase
    of the reviewed cell head `3e5161885`. Its `factory/review` from `lushly-factory-gateway` is
    `success`: "pass (the review of 3e51618…, carried across a clean rebase onto main)".
    `review-get` on the lane head answers `NOT_FOUND`, as intended: a carry publishes the check
    and records nothing. Checked by hand as well: the head's parent is on main, the cell's parent
    is its ancestor, and `git merge-tree --merge-base` gives the head's tree.
    [#4595](https://github.com/lushly-dev/afd/issues/4595) closed with that evidence.
  - **Before the deploy.** [#4660](https://github.com/lushly-dev/afd/pull/4660) (fleet/1747)
    merged 2026-12-08 with no `factory/review` on its rebased lane head: the gateway then ran
    `4b690249a`, which carries only across a merge. AFD's main requires only `ci-ok`, so nothing
    was held.
  - **Both halves.** Lushly's `process.json` marks G2 landed in
    [lushly#3949](https://github.com/lushly-dev/lushly/pull/3949), and AFD's in
    [#4798](https://github.com/lushly-dev/afd/pull/4798). `check-process.mjs` passes in both with
    `landed: true`.
  - **The amendment's builds are not deployed:** [#4688](https://github.com/lushly-dev/afd/pull/4688)
    and [#4725](https://github.com/lushly-dev/afd/pull/4725) are in neither Botcore 0.22.0
    (`52f1e1999`, tagged 2026-12-08 and on PyPI) nor the gateway's `9a2207de3`, so its deploy
    needs a later Botcore release and gateway update. Superseded 2026-12-09: deployed in
    `339db7173` (below).
  - **Open:** the amendment ([#4365](https://github.com/lushly-dev/afd/issues/4365)) and its exit.
    With G2's `landed` true, its process files (the cell start, the session clients, the runbook's
    token section) are not in `process.json`; they are tracked under the amendment's Process list.

- 2026-12-09: the G2 amendment covers two sessions on one machine taking one branch
  ([#4829](https://github.com/lushly-dev/afd/issues/4829)).
  - **The case.** Two sessions on one machine launched with the same branch name (lushly#3951,
    lushly#3952). The gateway took them as one claim holder, and both did the work. Trillium (#186)
    now refuses duplicate batch launches, but leaves unique branch names to the gateway.
  - **Checked against main (`dd6cb51`).** Even with `writers.required` on, the second session is
    not refused. Both sessions call with the machine's one session token, so they are one issuer.
    An issuer's `writer-issue` replaces its own active writer, and the client issues again on
    `UNAUTHORIZED`, so the two would take turns.
  - **Planned.** A session writer names its worktree's instance, kept in a file the client never
    removes. `writer-issue` replaces only the same instance's writer and refuses another with
    `WRITER_ACTIVE`; the client then raises it instead of writing with the machine's token, and with
    `writers.required` on a session's queue push or hand-off without a writer is refused. Lushly's
    `review-record.mjs` shares the instance file. The amendment's exit gains the case
    ([the proposal](factory-gateway.proposal.md#g2-review-as-a-record)). An independent review
    (Opus 5.5) found the kept-instance and fallback holes in the first draft; both are in the plan.
  - **Open:** the build, on #4829. Built on 2026-12-10 (the entry below).

- 2026-12-09: the gateway on ghostwheel runs `339db7173`, live since 2026-12-09 22:19:54Z, with
  the amendment's steps 1a and 1b ([#4688](https://github.com/lushly-dev/afd/pull/4688),
  [#4725](https://github.com/lushly-dev/afd/pull/4725)) and `writers.required` off, as the Factory
  Manager reported. Its rollback is `9a2207de3`. It was brought forward from the lane report
  because the lane was ejecting every entry over #4771's missing `pr-status` fields. Superseded
  2026-12-11: moved to `ec891e216-20261210T062413Z` and then `79b440087-20261211T082823Z` (below).

- 2026-12-10: the #4829 build, on `lush/gateway-writer-instance`, in [#4866](https://github.com/lushly-dev/afd/pull/4866).
  - **The gateway.** `writer-issue` takes `instance` (8 to 64 of `A-Z a-z 0-9 _ -`), kept in the
    writer's scope (`host_tokens.SCOPE_KEYS` gains it) and shown by `writer-list`. An issuer's
    own writer is replaced only for the same instance. A session writer with no instance is
    replaced by its issuer only while `writers.required` is off. Any other pair is refused
    `WRITER_ACTIVE`, whose details name the writer and its instance. With `writers.required`, a
    session token that is no writer is refused `WRITER_REQUIRED` on a queue `branch-push` and an
    inbox `ref-publish`.
  - **A change from the plan.** The plan had a missing instance match only a missing one. The
    review (Opus 5.5) found that this locks a worktree out of the branch it holds, for up to the
    168-hour lease, when its writer was issued before instances. Until `writers.required` is on,
    an instance now replaces its issuer's writer that has none. This leaves no new opening: a
    client with no instance already replaces another one, as before #4829. Turning
    `writers.required` on needs those writers revoked first.
  - **The client.** `factory-cell`'s session writer keeps the worktree's instance in
    `.factory/session-instance`. The file is written whole beside its place and linked in, so
    two calls starting together keep one instance, and nothing removes it. It is read only as
    a regular file, never through a link. An instance that cannot be kept stops the write before
    anything is issued. It raises `WRITER_ACTIVE` instead of writing with the machine's token. On a 0.24.0 gateway, which
    refuses the field, it issues again without the instance, as before.
  - **Verified (2026-12-10).** The plugin's tests passed, including the gateway scenarios. The
    second session on one machine is refused and the first keeps its writer and instance file
    (`test_a_second_session_on_the_machine_is_refused_the_branch_another_session_writes`).
  - **Open:** ~~the pull request, a Botcore release and the gateway update, and Lushly's
    `scripts/review-record.mjs` sending the same instance.~~ Superseded 2026-12-11: all landed and
    deployed on `ghostwheel` (below).

- 2026-12-11: the `#4829` session-instance change is live on `ghostwheel` and verified (`#4829`
  was already closed as completed on GitHub at `2026-12-11T08:21:45Z` on its merged builds and
  release; this entry records its live verification).
  - **Landed and released.** AFD's half merged on 2026-12-10 in
    [#4866](https://github.com/lushly-dev/afd/pull/4866) (`ec338ea42`), Lushly's
    `scripts/review-record.mjs` half merged on 2026-12-10 in
    [lushly#4136](https://github.com/lushly-dev/lushly/pull/4136) (`f3ca72f`, closing
    [lushly#4121](https://github.com/lushly-dev/lushly/issues/4121)), and `lushly-botcore` 0.25.0
    released in [#4905](https://github.com/lushly-dev/afd/pull/4905) (tag `botcore-v0.25.0`,
    published to PyPI at `2026-12-11T07:51Z`).
  - **Deploy (`ghostwheel`).** Prior to this update, `ghostwheel` had already moved from
    `339db7173` to `ec891e216-20261210T062413Z` (`#4850` live). On 2026-12-11, Hardware IT
    deployed `79b440087c6525c87fedde6ea73bb713dc9b48aa` (release `79b440087-20261211T082823Z`,
    rollback `ec891e216-20261210T062413Z`; superseded 2026-12-11 by `cb243290c-20261211T102322Z`,
    see [outside-trust status](../../complete/outside-trust/STATUS.md)), live since `2026-12-11T08:28:31Z` (listening at
    `08:28:34Z`), as reported by Factory Manager. `gateway.json` is unchanged (no `writers` key,
    so `writers.required` stays at its default `false` in `gateway/config.py`; AFD's
    `botcore.toml` leaves `review_writer` unset, at its default `"any"` in `adapter.py`), and no
    token was issued, rotated or revoked. Hardware IT's runbook checks passed (the owner-route
    check was not run, since it needs the owner's token).
  - **Verified live (2026-12-11, `shadow-1` session route, `08:30Z`).** `gateway-status` answered
    healthy with both lanes running. Against `lushly-dev/afd` on a throwaway branch
    (`lush/verify-4829-instance`): `writer-issue` with `instance = "verify4829a"` issued
    `e9da6708` (`08:30:18Z`), which `writer-list` returned with `"instance": "verify4829a"`; a
    second `writer-issue` with `instance = "verify4829b"` was refused `WRITER_ACTIVE` naming
    writer `e9da6708` and instance `verify4829a`; renewing with `"verify4829a"` issued `189057a0`
    (`replaced: "e9da6708"`); and `writer-revoke` revoked `189057a0` (`08:30:38Z`,
    `changed: true`), leaving 0 active `shadow-1` session writers on `lushly-dev/afd`. Session
    writers issued before `08:28Z` on `lushly-dev/lushly` remain active without `instance` until
    re-issued, lapsed, or revoked before `writers.required` is turned on.
  - **Open:** G2's amendment ([#4365](https://github.com/lushly-dev/afd/issues/4365)) stays open
    for rollout steps 3–5 ([the proposal](factory-gateway.proposal.md#g2-review-as-a-record)):
    step 3 (every foreman token naming its machine, `foreman@<host>`, and cells/sessions in both
    repositories using writer tokens), step 4 (after three clean days in `gateway-audit`, owner
    approval to revoke shared `cell@<host>` tokens and remove `cell.token` from each host), and
    step 5 (once the audit shows no review or queue push without a writer, turning on
    `writers.required` and both adapters' `review_writer = "bound"`, removing the host `cell.token`
    fallback, and verifying `#4829`'s `WRITER_REQUIRED` refusal).

- 2026-12-12: read-only cell token rollout completed across all four cell hosts and verified in a
  real `delegate_task` Claude Code cell ([#4040](https://github.com/lushly-dev/afd/issues/4040),
  deploying [#4019](https://github.com/lushly-dev/afd/pull/4019) `587a8f729`).
  - **Host updates (all four hosts hold `read-only.token` and `cell.token` at mode `0600` with no
    `~/.netrc`):**
    - `shadow-1` (2026-12-03, `2026-12-04T06:11Z`): primary checkout fast-forwarded to `main`
      (`4d6aa8eff`, includes `587a8f729`) and `uv sync --frozen --extra dev` run in
      `botcore-factory`; no lane runs there.
    - `shadow-2` (2026-12-04, `2026-12-04T08:09Z`): primary checkout updated (`09f7db85f`,
      includes `587a8f729`); a Claude Code cell started via `t3_thread_launch` in a worktree with
      `Factory cell: cell/4040-token-check` wrote `.factory/cell.json` and matched the
      `read-only.token` digest on its first turn.
    - `shadow-3` (2026-12-04, `2026-12-04T08:15Z`): primary checkout updated (`09f7db85f`,
      includes `587a8f729`); a Claude Code cell started over Tailscale SSH (`claude -p`) in a
      worktree with `Factory cell: cell/4040-token-check-b` and `.nvmrc` Node on `PATH` reported
      `MARKER_PRESENT` and `DIGEST_MATCH` (an initial attempt without Node on `PATH` failed open,
      filed on 2026-12-04 and closed in `#4232` on 2026-12-04, `2026-12-05T04:01Z`, as
      [#4073](https://github.com/lushly-dev/afd/issues/4073)).
    - `ghostwheel` (verified 2026-12-12, after [#3279](https://github.com/lushly-dev/afd/issues/3279)
      closed on 2026-12-04, `2026-12-05T04:41Z`): primary checkout is clean on `main` @
      `d3d77ae4a` (`2026-12-11`, includes `587a8f729` and `#4073`), `botcore-factory/.venv`
      matches `--extra gateway` (`uv run --frozen --no-sync` imports editable `botcore_factory`;
      `uv sync --check --frozen --extra dev` exits 1 reporting only the 12 dev-only lint/test
      packages absent and no runtime packages outdated), both token files are `0600` regular files
      with no `~/.netrc`, and `afd-lane.service` has been active since `2026-12-11 09:14:39 PST`
      and reports healthy in `gateway-status` (gateway release `cb243290c`).
  - **Live `delegate_task` Claude Code cell check (2026-12-12, `shadow-3`):** launched via
    `delegate_task` with `isolation: "worktree"` (`claude-opus-5-5`, `medium`, from `819893c2e`)
    with first line `Factory cell: cell/4040-delegate-check` (remote `delegate_task` on linked
    `ghostwheel` refuses `isolation: "worktree"`, so `shadow-3` ran the local worktree check).
    On its first turn, in a dedicated git worktree (`.git` is a file): `.factory/cell.json` was
    written with `{"branch": "cell/4040-delegate-check", "readOnlyToken": true}`; `FACTORY_CELL=1`;
    `GH_TOKEN` and `GITHUB_TOKEN` were both non-empty and matched the SHA-256 digest of
    `~/.config/factory-gateway/read-only.token` (prefix `dc2fb088ea12`, no token printed);
    env-injected git config (`GIT_CONFIG_*`, reported by `git config --list --show-origin` as
    `command line:`) cleared `credential.helper` and `http.https://github.com/.extraheader` and
    rewrote SSH GitHub URLs to HTTPS; and `gh issue view 4040 --repo lushly-dev/afd --json
    number,state` succeeded under `PreToolUse` provenance verification.
  - **Open:** Antigravity and Codex cells' own shells remain tracked under
    [#4012](https://github.com/lushly-dev/afd/issues/4012) until G4
    ([#3472](https://github.com/lushly-dev/afd/issues/3472)) removes owner credentials from cell
    hosts.

- 2026-12-12: pre-start issue reservations and authoritative admission verification
  ([#4976](https://github.com/lushly-dev/afd/issues/4976), in
  [#4998](https://github.com/lushly-dev/afd/pull/4998), branch
  `t3/factory-gateway-security-admission`).
  - **Gateway (`gateway/reservations.py`, `commands.py`, `config.py`, `records.py`, `state.py`,
    `github_app.py`, `cache.py`, `owner_holds.py`, `docs.py`):** added `issue-reserve`,
    `issue-reservation-get`, `issue-reservation-verify`, and `issue-reservation-release`.
    Reservations live only in `state.json` (never writing to GitHub, never claiming an issue,
    never setting `status:in-progress` or creating a lane entry) and issue an HMAC-SHA256
    authenticated receipt signed with `<data_dir>/reservation.key` (owner-only file checks on
    POSIX and `open_private` ACLs on Windows; read-only verify never creates the key) bound to
    repository, issue number, exact scope, authenticated holder (`actor`, `route`, `tokenId`),
    monotonic generation and expiry. Acquisition runs atomically under `state.lock`, returns the
    same reservation without extending lifetime on identical retry, and enforces existing admission
    gates and live ownership checks (closed, `status:parked`, unaccepted outside authors, live
    claims, `status:in-progress`, assignees, open/merged closing PRs, stale or uncertain evidence
    including `GitHubApp.issue` `closedByTruncated` on pagination or `null` nodes). Verification
    authenticates the receipt, re-validates slot, expiry, active holder token (`HOLDER_REVOKED`)
    and freshness under `state.lock` after live GitHub reads, and rejects tampered receipts,
    mismatched fields (including a `proposal` receipt for `implementation`), stale generations,
    expired holds, changed ownership (including intervening claim/release and close/reopen cycles),
    and stale/uncertain/unavailable evidence. `GatewayState.put` now writes/fsyncs/replaces before
    publishing to in-memory state. Journal redaction omits receipt signatures.
  - **Checks:** JTBD scenario `22-reserve-issue-before-work-starts.scenario.yaml` (on the foreman
    route), `tests/test_gateway_reservations.py`, `tests/test_github_app.py` (`closedByTruncated`),
    and HTTP + journal-redaction tests in `tests/test_gateway_server.py`.
  - **G4 blocker link:** linked G3 ([#3471](https://github.com/lushly-dev/afd/issues/3471)) as a
    native GitHub `blocked_by` dependency on deferred G4
    ([#3472](https://github.com/lushly-dev/afd/issues/3472)).
  - **Open:** Botcore release and gateway deploy on `ghostwheel` (owner); Trillium consumption is
    tracked separately.

- 2026-12-12: Lushly `factory/security-review` publication/reconciliation
  ([#4981](https://github.com/lushly-dev/afd/issues/4981)) and restricted provider instance
  binding checkpoint ([#4012](https://github.com/lushly-dev/afd/issues/4012)), branch
  `t3/factory-gateway-cell-auth`.
  - **Lushly `factory/security-review` (`#4981`, `gateway/reviews.py`, `config.py`, `github.py`,
    `github_app.py`, `service_security_reviews.py`, `service.py`, `service_merge.py`, `records.py`,
    `commands.py`, `server.py`):** scoped to `securityReviewRepos` (default `lushly-dev/lushly`)
    with `factory/review` unchanged and ordinary PRs unaffected. Publishes `factory/security-review`
    on pushed `refs/heads/<branch>` heads only when a valid passing review for the exact repo and
    branch (preserving `#4365` writer binding) carries exactly one explicit passing
    `lushly-security-auditor` lane; prefers direct records and carries only across proven clean
    merges of `main` (nearest controlling record wins). Reconciles `review-record` replacements
    without another push across direct and affected carried heads, persists monotonic generations
    and `pending=True` before GitHub calls (covering overlapping/out-of-order writes, partial API
    errors, same-head retries, startup recovery, and transition back to pass), and refuses
    `pr-merge` admission while a revocation or refresh is pending. Verified with synthetic records
    and `FakeGitHub` in `tests/test_gateway_security_reviews.py`; staged rollout documented in
    [factory-gateway.md](../../../operations/factory-gateway.md#security-auditor-check-factorysecurity-review).
  - **Restricted instance binding & shared-plan quota (`#4012` first engineering checkpoint,
    `cell_env.py`, `cell_instances.py`, `world.py`, `real_system.py`, `cells.py`, `commands.py`):**
    added `build_instance_env` (first-command read-only GitHub/git isolation and non-secret SHA-256
    digest without pinning a single branch), `launch_restricted_child` (fail-closed pre-launch
    binding of host/role/provider/dedicated instance/approved config revision + T3 Code
    `providerInstances` check + credential-free arg guard, keeping Codex prohibited for `cell`
    workers and verifying worker vs reviewer separately), second check at `cell-attach`, and
    shared-plan quota reconciliation (`reconcile_shared_plans` + `T3Plans`). Verified in
    `tests/test_cell_instances.py` with an inert launcher (zero calls on rejection) and real Linux
    subprocess checks using stub `gh` and `git` across valid, missing, invalid and rotated
    synthetic identities.
  - **Open:** `#4981` staged rollout (IT gateway deploy, live Lushly observation, Lushly consumer
    verification, operator activation). `#4012` remains open for IT host provisioning of dedicated
    instances and live multi-host Linux delegation proofs before lifting Claude-only AFD cells.
- 2026-12-12: request-bound reservation admission proofs and offline single-use challenge verifier
  ([#5019](https://github.com/lushly-dev/afd/issues/5019), branch
  `t3/reservation-request-challenge-5019`).
  - **Gateway & verifier (`gateway/admission.py`, `reservations.py`, `commands.py`, `docs.py`):**
    added an optional `challenge` (32–128 character unpredictable URL-safe nonce) input and
    optional `revision`/`membership` selection bindings to `issue-reserve` and
    `issue-reservation-verify`, preserving existing receipt semantics and legacy non-challenge
    verification when omitted. When `challenge` is passed, the gateway signs an additive,
    versioned (`version: 1`, `kind: "reservation-admission-proof"`) domain-separated HMAC-SHA256
    `admissionProof` using `<data_dir>/reservation.key` (tagged with domain-separated `keyId`)
    over the caller challenge, exact verification inputs (complete versioned receipt digest,
    receipt identity, generation, repository, issue, scope, revision, membership, receipt
    bindings, expected holder, evidence-age ceiling), authenticated caller and holder (left `null`
    on refusals before receipt verification), lossless RFC3339 nanosecond timestamps (`checkedAt`,
    canonical decimal string `checkedAtNs` for lossless JS/BigInt parsing), live `ownership`
    observation, and verdict (`admitted: true`, or
    `admitted: false` with `refusalCode` on domain refusals). `ReservationAdmissionVerifier`
    establishes trust exclusively through an out-of-band `AdmissionTrustAnchor` (documenting that
    symmetric HMAC verifiers share issuer authority and verify-only consumers require asymmetric
    keys), atomically consumes each challenge once under a lock (rejecting replay and concurrent
    reuse at the same timestamp and generation), rejects absent/unsupported versions, downgrade,
    legacy receipt-only evidence, bare partial wrappers, malformed/altered fields, bool-as-int
    confusion, holder substitution, missing trust, unattributed refusal replays, and authentic
    refusal proofs, and enforces independent exact selection (`revision`, `purpose`, `membership`),
    live ownership (including `statusLabels`/`outsideReason`), revocation, lossless nanosecond
    expiry (`expiresAt - 1` vs `expiresAt`), evidence age at both `checkedAt` and `finished_at`,
    and request-interval bounds with zero rounding or clock grace.
  - **Checks:** offline regression and Trillium-vector tests in `tests/test_gateway_reservations.py`
    (synthetic offline trust and fixtures only; no live credentials, gateway requests, rollout, or
    activation).
- 2026-12-12: G3 events, conditional REST polling, coalesced wakes, late-merge claim release, and
  event-driven lane/foreman wiring (AFD half of [#3471](https://github.com/lushly-dev/afd/issues/3471),
  branch `t3/factory-gateway-events-auth-recovery`).
  - **Conditional REST polling (`gateway/github_app.py`):** added bounded LRU `ETag` /
    `If-None-Match` conditional caching with HTTP `304 Not Modified` reuse across `check_runs`,
    `commit_statuses`, `workflow_runs`, `issue_events`, `comment_feed`, and `pull_rest`
    (deep-copying cached bodies and dropping stale ETags on `404` or missing `ETag`).
  - **Coalesced T3 Code wakes (`gateway/config.py`, `gateway/wake.py`, `gateway/server.py`):**
    added `wake` configuration (`enabled`, `coalesceSeconds`, `pollSeconds`, `kinds`) and
    `GatewayWake` reading `<data_dir>/webhook.json` (private `0600`/ACL regular file, never
    symlinks or logged secrets), coalescing bursts within `wake.coalesceSeconds` per repository
    into one compact `X-Factory-Signature: sha256=<hex>` POST with deterministic `eventId` replay
    keys and exponential retry backoff; wired into `build_gateway_app` lifespan when enabled.
  - **Late-merge claim reconciliation (`gateway/service_merge.py`, `gateway/wake.py`,
    `gateway/records.py`):** `gateway-wait` stays strictly read-only. `pr-merge` records queued PRs,
    heads, and exact `(branch, machine, at)` claim snapshots in `pendingMerges` before mutating
    GitHub; the authorized background wake worker (`reconcile_pending_merges_safe`) probes each
    watched PR via conditional REST `pull_rest` and releases only the recorded claims under
    `GatewayState.lock` (shared with `pr-merge`'s already-merged finalizer and deduplicated via
    `releasedMerges`), preserving any newer claims on reopened issues.
  - **Event-driven lane CI wait, stall pause without ejection, and foreman `owner-replied`
    (`real_github.py`, `fixture_parts.py`, `lane_merge.py`, `lane.py`, `events.py`):**
    `GhGitHub.check_status` preserves `stalled` from gateway `requiredCheck` and exposes
    `gateway_events` (`gateway-wait`); `lane_merge.py` consumes `gateway-wait` events and pauses
    with `LaneTrouble` without ejecting on `checks-stalled` or `status == "stalled"`; `lane.py`
    surfaces gateway `owner-commented` events as deduplicated `owner-replied` lane events carrying
    `sharedAccount: true`.
  - **AFD process docs (`docs/operations/factory-gateway.md`, `.claude/skills/run-fleet/SKILL.md`,
    `gateway/docs.py`):** documented `gateway-wait`, `ETag` polling, `wake.coalesceSeconds`, and
    event-driven wakes. Kept `G3.landed: false` in `process.json` and left `#3471` open.
  - **Remaining for `#3471` exit:** Lushly's process files (`run-fleet`, `merge-lane.md`,
    `end-session`, `lushly-worktree-discipline`), gateway deploy to `ghostwheel`, and live fleet
    exit verification (foreman wakes from gateway events; Actions stall pauses lane without
    ejection).
- 2026-12-13, [#5071](https://github.com/lushly-dev/afd/issues/5071), merged in [#5077](https://github.com/lushly-dev/afd/pull/5077).
  Both scopes reproduced a competing ordinary claim after successful verification.
  The gateway now checks all members under the write lock and journals reserved transitions
  before effects. Isolated `uv run --frozen pytest -q tests/test_gateway_claim_commit.py`
  covered both arrival orders, races, changed authority and interrupted writes across restart.
  Grant enrollment and deployment remain separate. No live conversion was exercised.

- 2026-12-13, [#5074](https://github.com/lushly-dev/afd/issues/5074), isolated comparison.
  Both scopes first reproduced a missing command after a verified reserved claim and restart.
  `tests/test_gateway_claim_outcome.py` now checks exact read authority, durable history
  and independent fresh ownership, including missing membership and interrupted batches.
  Replacement and release invalidate the attempt seal before dispatch so a delayed
  marker cannot reestablish ownership after a lost reply or same-holder reacquisition.
  A trusted reader must supply the original binding. Production registration stays disabled.

- 2026-12-20, [#5501](https://github.com/lushly-dev/afd/issues/5501), merged in
  [#5502](https://github.com/lushly-dev/afd/pull/5502), offline only.
  Reproduced first with the real commands over the fake GitHub. A 502 before the claim comment was
  stored held the issue with `CLAIM_UNCERTAIN` for its caller, the owner and a forced release, past
  the lease and across a restart. A reply lost after the comment was stored was finished by the
  caller's own retry, as #5071 built it, and still is.
  `issue-claim-pending` and `issue-claim-recover`, on the owner route only, free an attempt that
  GitHub is shown never to have recorded
  ([runbook](../../../operations/factory-gateway.md#recovering-a-claim-github-never-recorded)).
  `tests/test_gateway_claim_recovery.py` covers late markers, restarts, expiry, repeats, races,
  renewals, batches and each refused read, and job 23 walks it on the owner route.
  Not deployed, and no live claim was recovered. A claim whose comment arrived but whose lease ran
  out before its caller's retry, and a batch whose comments arrived in part, stay held.
  Superseded in part by the entry below: the first of those can now be settled.

- 2026-12-21, [#5504](https://github.com/lushly-dev/afd/issues/5504), offline only. The three
  claims #5501 left held, told apart by `issue-claim-recover` with no new route or command
  ([operator note](../../../operations/factory-gateway/held-claims.md)).
  Recorded whole with its lease over: settled as `lapsed`, on the exact comment on every issue and
  everything #5501 requires. Recorded in part, or altered: refused, naming each issue. A
  comment by the App or an unnamed account that was deleted, or now edited: refused. The last two have no way out yet;
  the note says what evidence they would need.
  `tests/test_gateway_held_claims.py` covers late and altered comments, partial batches, deletions,
  restarts, failed saves and races, and job 24 walks it on the owner route.
  Not deployed, and no live claim was settled. The runbook's Limits paragraph still describes
  #5501 alone, because #5503 is editing that file: link the note there once it lands.

## Follow-ups not yet issues

| Raised | By | Follow-up |
|---|---|---|
| 2026-11-14 | Proposal session | ~~A Lushly issue tracking Lushly's side of G1 (claim script, lane steps, flake filer, process files and checks), filed when G1 starts~~. Superseded: filed as [lushly#2392](https://github.com/lushly-dev/lushly/issues/2392) on 2026-11-14 |
| 2026-11-14 | Proposal session | botcore's host changes ([What botcore needs](factory-gateway.proposal.md#what-botcore-needs)) overlap the factory's Phase 1 host changes; whichever starts first does them once for both. Superseded: taken 2026-11-14 by the gateway's G1 session on the gateway host: the gateway's host changes are done once, for both |
| 2026-11-18 | Commit-credit session | `lushly-dev/afd` now allows squash merges only, at the owner's direction: a merge commit or rebase merge carried branch commits, co-author lines included, onto `main` unchanged ([#1523](https://github.com/lushly-dev/afd/pull/1523)). A gateway that serves AFD needs `"mergeMethods": {"lushly-dev/afd": "squash"}`. Its default merge commit is now refused with `MERGE_METHOD_NOT_ALLOWED`. Its squashes already give their own commit message ([#1520](https://github.com/lushly-dev/afd/pull/1520)). Superseded: the merge queue rebases since 2026-11-22 ([#1809](https://github.com/lushly-dev/afd/issues/1809)), and the gateway's `mergeMethods` for AFD is `rebase` since 2026-11-23 |
| 2026-11-21 | Gateway session, from the runbook's review | ~~The install script removes the running code before it builds the new, so a failed build leaves the gateway down: build beside it and switch~~ (done 2026-11-24, session log). Its update form ran as root on the gateway host on 2026-11-24; its first-install form and a real key passed in have not run as root in its present shape (the first install ran only against a scratch root). ~~`reconfigure.sh`'s state line can still end its run after the restart~~ (fixed 2026-11-24). ~~Separately, `gateway-status` does not report the key's age the proposal promises: [#1833](https://github.com/lushly-dev/afd/issues/1833)~~ (merged in [#2303](https://github.com/lushly-dev/afd/pull/2303) on 2026-11-23: `ages { appKey, token }` on every route, plus `rateLimit.graphql` when GitHub supplies the GraphQL budget; the gateway host serves them since its update to `3fe08c00` on 2026-11-23) |
| 2026-12-02 | Linux gateway session ([#3892](https://github.com/lushly-dev/afd/issues/3892)) | ~~Owner steps: the runbook's "Move the gateway to the Linux host", steps 1–4, install as root on the Linux lane host and check `gateway-status` while the Mac keeps serving (#3898), which is the first run of the account, `/opt`, `/etc` and the system unit with its full sandbox; then the cut-over by the runbook's "Move the gateway to the Linux host", whose Mac-side `tar --no-mac-metadata --no-xattrs` has not run. Record both here.~~ The cut-over ran on 2026-12-03, seen from the Mac's side in that day's session-log entry; ~~the host's own checks and the runbook's clean-up (step 11) are still to record~~ Superseded 2026-12-03: the Linux host's install, cut-over and caller checks are recorded in the 2026-12-03 cut-over session-log entry above (closing `#3892`). Still open: Linux host reboot verification and step-11 owner actions (replace the GitHub App private key; on or after ~2026-12-07 remove the Linux migration backups and the always-on Mac's old install) |
| 2026-12-17 | #5373 session | Lushly's `scripts/factory-gateway-client.mjs` waits 60 s for every call (`DEFAULT_CALL_TIMEOUT_MS`), and some callers wait 55 s. Give `issue-claim` and `issue-create` a deadline above 120 s, as AFD's `issue-claim.mjs` now does (150 s), and after an unanswered write read back (`issue-get`, or `issue-create` again with the same `dedupe_key`) instead of reporting a failure or repeating blindly. For the owner to file in Lushly. IT turns `writeOverlap` on after merge |
