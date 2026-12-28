# Factory Gateway runbook

For the operator of the Factory Gateway: the service that makes the software factory's GitHub
writes as one GitHub App. Agents and sessions do not need this page; the gateway's own `docs`
topic tells a caller how to use it. What is built and what is not is in the
[status](../features/active/factory-gateway/STATUS.md), and the design in the
[proposal](../features/active/factory-gateway/factory-gateway.proposal.md).

## What runs where

The gateway runs on one host. It has run on the always-on Mac (macOS, launchd) since G0, and can
run on the Linux lane host (Ubuntu 24.04, systemd) with the same guarantees;
[Move the gateway to the Linux host](#move-the-gateway-to-the-linux-host) is how it moves. Every
procedure below gives both.

| | macOS | Linux |
|---|---|---|
| Host | The always-on Mac, reached over the tailnet at the address in its `listen` file | The Linux lane host, the same way |
| GitHub App | `lushly-factory-gateway`, installed on `lushly-dev` and limited to `lushly-dev/afd` and `lushly-dev/lushly`. Its writes appear as `lushly-factory-gateway[bot]` | The same App |
| Service | The launch daemon `dev.lushly.factory-gateway`, which runs `factory-gateway-admin serve` and is set to start at boot | The systemd unit `factory-gateway.service`, the same command, enabled at boot and run with systemd's sandboxing ([Restart and boot](#restart-and-boot)) |
| Account | `_factorygw` (user and group 450): hidden, no login shell, no home | `factorygw`, a system user and group (`useradd --system`): shell `/usr/sbin/nologin`, home `/nonexistent`, no other member |
| Code | `/Library/FactoryGateway/app`, a link to the release that runs, in `/Library/FactoryGateway/releases` | `/opt/factory-gateway/app`, a link into `/opt/factory-gateway/releases` |
| State | `/Library/FactoryGateway/data`, the service's alone | `/var/lib/factory-gateway`, the service's alone (0700), the only path the unit may write |
| Configuration | `/Library/FactoryGateway/etc`: `gateway.json`, `app.pem`, `listen` | `/etc/factory-gateway`: the same three files, with the same owners and modes |
| Log | `/Library/FactoryGateway/log/gateway.log`, readable by the service only: `sudo tail` it | The journal: `journalctl -u factory-gateway`, readable by root and the `adm` and `systemd-journal` groups. The gateway logs no tokens or keys |

On both, each release is named for its commit and the time it was built, and holds the source
(`src`), its own Python (`python`), the environment (`venv`) and `REVISION`, the commit of
`main` it was built from. All of it is owned by root so the service cannot change what it runs.
`app.last-good` links to the last release that answered after an install, and `.install.lock`
is held while one runs. The state is `state.json`, the journal, `tokens.json`, uploads and one
bare mirror per repository; its paths are relative, so the directory moves whole between hosts.
`gateway.json` is root's, readable by the service; `app.pem`, the App's private key, is the
service's at mode 0600 (the gateway refuses to start if anyone else can read it); `listen`, the
address and port the service binds, is root's and writable by root alone.

The files beside this page are what is installed:

| | macOS | Linux |
|---|---|---|
| Install or update | [`install.sh`](factory-gateway/install.sh) | [`install-linux.sh`](factory-gateway/install-linux.sh) |
| Change the configuration | [`reconfigure.sh`](factory-gateway/reconfigure.sh) | [`reconfigure-linux.sh`](factory-gateway/reconfigure-linux.sh) |
| The service | [the launch daemon](factory-gateway/dev.lushly.factory-gateway.plist) | [the unit](factory-gateway/factory-gateway.service) |
| Take another host's data | | [`import-data-linux.sh`](factory-gateway/import-data-linux.sh) |

Both use [the example configuration](factory-gateway/gateway.example.json).

Run the commands on this page from the root of an AFD checkout on the gateway host. The scripts run
as root and trust the account that stages them: root runs the staged `uv` and installs the
staged service definition. So each procedure takes the scripts from `origin/main`, never from a
branch, and installs straight after staging.

## Check it

The owner route's token comes from the owner's password manager for this one call, never
from a file kept on the machine ([Callers and tokens](#callers-and-tokens)). The client reads
only a regular file, so it goes in a private one, which the subshell removes however it ends. An
agent gets that file from the owner through T3 Code's secret request with file delivery, and
removes it once the call is done.

```bash
(
  umask 077
  TOKEN_FILE=$(mktemp "${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}/gateway-token.XXXXXX")
  trap 'rm -f "$TOKEN_FILE"' EXIT
  trap 'exit 1' INT TERM HUP
  read -rsp 'Owner token: ' token && printf '%s' "$token" > "$TOKEN_FILE"; unset token; echo
  FACTORY_GATEWAY_ROUTE=owner FACTORY_GATEWAY_TOKEN_FILE=$TOKEN_FILE \
    uv run --frozen --project endpoints/botcore/plugins/botcore-factory factory-gateway call gateway-status
)
```

A healthy answer has `success: true`, `identity` `lushly-factory-gateway[bot]`, both repositories,
GitHub's remaining REST rate limit (`rateLimit`, plus `rateLimit.graphql` when GitHub supplies
the GraphQL budget), and `ages` (`appKey`: seconds since the private key file was installed or
replaced; `token`: seconds left on the current installation token). From a machine without a
checkout, the same call
is one request:

```bash
(
  read -rsp 'Owner token: ' token; echo
  printf 'Authorization: Bearer %s\n' "$token" |
    curl -s -H @- -H 'Content-Type: application/json' -d '{"command":"gateway-status"}' \
      "$FACTORY_GATEWAY_URL/owner/call"
)
```

The header goes in on standard input so the token is never an argument another process can
read.

On the gateway host itself, macOS:

```bash
cat /Library/FactoryGateway/app/REVISION                    # the commit it runs
launchctl print system/dev.lushly.factory-gateway | grep -E 'state|pid|last exit'
sudo tail -30 /Library/FactoryGateway/log/gateway.log
```

Linux:

```bash
cat /opt/factory-gateway/app/REVISION                       # the commit it runs
systemctl status factory-gateway --no-pager                 # state, pid, last exit
journalctl -u factory-gateway -n 30 --no-pager
```

At startup the gateway fetches each repository's `main` into its mirror. It logs
`Could not fetch <repo>'s main yet` when that fails and nothing when it works; an upload fetches
again.

### Where callers keep the address

The commands above take the gateway's address from `FACTORY_GATEWAY_URL`; the client refuses
to run without it. This repository does not name the address. Read it once on the gateway host,
where `etc/listen` holds `<address> <port>`:

```bash
sudo cat /Library/FactoryGateway/etc/listen   # macOS: <address> <port>
sudo cat /etc/factory-gateway/listen          # Linux
```

The URL is `http://<address>:<port>`, with an IPv6 address in brackets
(`http://[<address>]:<port>`). Quote it in every command below: unquoted, zsh reads the
brackets as a pattern and stops.

Then keep it on each calling machine, outside any checkout:

- **macOS or Linux shells:** an `export FACTORY_GATEWAY_URL='http://<address>:<port>'` line in
  `~/.zshenv` (for bash, in both `~/.bashrc` and `~/.profile`). zsh reads `~/.zshenv` for every
  shell, login or not, so an agent's `zsh -c` commands see it too.
- **macOS apps:** an app started from the Dock or Finder inherits launchd's environment, not a
  shell's; run `launchctl setenv FACTORY_GATEWAY_URL '<url>'` after each login for such an app,
  or start it from a terminal.
- **Linux services:** a systemd unit starts no shell, so give it the URL in a file its
  `[Service]` section names, which holds `FACTORY_GATEWAY_URL=http://<address>:<port>` (no
  `export`, no quotes). systemd does not expand `~`, and in a system unit `%h` is root's home
  whatever `User=` says, so the line takes an absolute path: the lane's unit on the Linux lane
  host, which is the owner's and not in this repository, carries
  `EnvironmentFile=/home/<owner>/.config/factory-gateway/lane.env`. After changing the file,
  restart the service, the lane with `sudo systemctl restart afd-lane` when it is idle. A user
  service (`systemctl --user`) and an app the desktop session starts read
  `~/.config/environment.d/*.conf` in the same form, from the next login (or
  `systemctl --user set-environment FACTORY_GATEWAY_URL=<url>` for the running session).
- **Windows:** a user environment variable, set once from PowerShell with
  `[Environment]::SetEnvironmentVariable('FACTORY_GATEWAY_URL', 'http://<address>:<port>', 'User')`.
  Programs started after that see it.

A process started by launchd or a scheduled task starts no shell, so it is given the URL its own
way: Lushly's merge lane, for example, reads its `gateway.url` dial
(`node scripts/merge-lane.mjs dial gateway.url 'http://<address>:<port>'`). The deployment's
address, App ID and installation ID are also recorded in the owner's private operations
repository.

A claim comment is public too, so it names a machine by an alias, never its host name. Each
writer (`scripts/issue-claim.mjs`, `cell-register`) uses `FACTORY_MACHINE_ALIAS` when it is set
the same way as the URL, else the random alias in `~/.config/factory/machine-alias`, which the
first claim on the machine writes. `cat` that file on a machine to tell which one holds a
lease. A caller of the gateway's `issue-claim` passes the same value as `holder.machine`; a
gateway claim made under a host name renews and releases only under that name until its lease
runs out.

A holder is public, so the gateway does not take the caller's word for it. It keeps, in its
own state and never in the comment, the actor of the token that made each claim, and refuses
`CLAIM_NOT_YOURS` when another token renews or releases that claim or publishes its evidence
(`evidence-publish`) ([#4080](https://github.com/lushly-dev/afd/issues/4080)). A cell acts on
the claim its foreman (or lane) made only when both tokens name the same machine (issue cell
and foreman tokens as `cell@<host>` and `foreman@<host>`), since all cells on a host share one
token ([#4365](https://github.com/lushly-dev/afd/issues/4365) gives
each its own). The lane acts for every queued entry: it renews or releases another token's claim
only while that branch has a `refs/factory/queue/<branch>` ref
([#4634](https://github.com/lushly-dev/afd/issues/4634)), and `pr-open` and `pr-merge` still check
only that a claim has not moved to another branch (`CLAIM_LOST`). Any other claim is checked as
for any caller, so the lane cannot release a session's claim outside the queue by mistake; the
ref's existence is the whole test, and a cell or session may push one, which widens only the
lane's reach. The owner route acts for any holder; the owner's own claims are bound to it. A renewal keeps the claim's maker. A claim made
before this binding keeps working, unbound, until its lease runs out.

### Checking support for a video walkthrough

`evidence-publish` publishes images for an issue. It cannot attach a video to a pull request, and
no setting turns that on. Its check-only mode reports what is shown so far
([#5456](https://github.com/lushly-dev/afd/issues/5456)):

```bash
factory-gateway call evidence-publish --args '{"repo": "<owner/name>", "number": <issue>,
  "holder": {"branch": "<branch>", "machine": "<alias>"}, "head": "<tested pull request head>",
  "check_walkthrough": {"pr": <number>}}'
```

It checks the claim as a publish does and makes only read requests, so a maintenance hold does not
refuse it and `gateway-audit` does not list it as a write. It answers three things apart:

| Result | What shows it | What does not |
|---|---|---|
| `artifactRead` | The App listed the pull request's artifacts | |
| `documentPublication` | The App's own `UI walkthrough` artifact, for the tested head | An artifact another account saved or edited, or one for another commit |
| `nativeAttachment` | Nothing the gateway reads. It is at most `reported`: a pilot's receipt with exit status 0, the App as uploader, the clip played or fully decoded, and the clip a paragraph of its own in that document, with blank lines around it | A read, a saved document, a download alone, or another account's upload |

The pull request must be open, belong to the holder's branch and still be at the tested head when
the check ends. A result is otherwise `supported`, `unsupported`, `unproven` or `failed`.
`WALKTHROUGH_PARTIAL` means the Markdown was saved but its clip failed, which is not a published
walkthrough. `WALKTHROUGH_FAILED` means no Markdown was saved for that head either, or the gateway
could not read whether it was. `uploads` is always `off`.

**The gap, as of 2026-12-20.** GitHub documents the
[artifact endpoints](https://docs.github.com/en/rest/pulls/artifacts), and its
[extension](https://github.com/github/gh-pr-artifact) says publishing a document works with
installation tokens. A clip goes through a separate upload. The extension has a grant step for
Actions tokens there, and nothing found says whether an App's installation token may upload outside
Actions. An upload by a signed-in user does not answer it. Settling it takes a pilot that is
authorized on its own, run by the App outside Actions. The pilot's runner supplies the receipt,
and the gateway cannot check its exit status, uploader or playback. The pilot's own record
therefore decides support, not this check. Until then, publish stills with `evidence-publish` and put the coverage and the
upload gap in the pull request, as the [walkthrough guide](pr-walkthroughs.md) says.

### Resolving a reserved claim

The gateway serializes reservation and claim writers on the same gateway state. Run one
gateway writer process per state directory. A reservation covers every issue in its membership
until release or expiry. An ordinary `issue-claim` that overlaps it returns
`RESERVATION_CONFLICT`. Check all members before changing an assignment. A successful
`issue-reservation-verify` describes the observation at verification time only.

A conversion needs the original holder's token, the exact signed `reservation` with a revision
and explicit membership, and an independently authorized `attempt`. The trusted enrollment must
bind the caller, repository, sorted issue list, branch, machine, lease request, receipt digest
and validity. The gateway has no public grant writer. Without enrollment the conversion refuses
with `CLAIM_NOT_AUTHORIZED`. Ordinary claims on unrelated issues keep their existing behavior.

Before either kind of claim writes to GitHub, the gateway records a pending attempt and a unique marker in its
durable state. Preserve that state across restarts. GitHub writes can fail partway through
a batch. On `CLAIM_UNCERTAIN`, keep all members protected, including after lease expiry.
An ordinary retry can finish a status swap only after confirming every marker for the same
caller and request. A reserved request can confirm a previous write only when every live claim and
status matches that attempt. A recovered result reports `reconciled: true`. Reserved reconciliation issues no new
writes to GitHub. A committed replay returns `CLAIM_REPLAY`. Neither response is a signed
admission proof. If proof is incomplete, preserve the state and refer the discrepancy to the
gateway operator. Do not clear the journal, substitute a holder or replay partial writes.
For an ordinary claim the operator then follows
[Recovering a claim GitHub never recorded](#recovering-a-claim-github-never-recorded).

### Recovering a claim GitHub never recorded

When GitHub answers a claim comment with a 5xx, or the reply is lost, the gateway cannot know
whether the comment was stored. It keeps the attempt pending, and every issue it names answers
`CLAIM_UNCERTAIN` to everyone, past the lease and across restarts. `issue-claim-recover` frees an
ordinary claim whose comment never arrived ([#5501](https://github.com/lushly-dev/afd/issues/5501)).
Only the `owner` route serves it. It never writes to GitHub. Never edit `state.json` instead.

1. **Have the original caller repeat its `issue-claim` unchanged.** If the comment arrived and its
   lease still runs, that finishes the claim with `reconciled: true` and there is nothing to
   recover.
2. **Read the attempt**, with the owner's token:

   ```bash
   factory-gateway call issue-claim-pending --args '{"repo": "<owner/name>", "number": <n>}'
   ```

   Check with whoever `caller` names that the attempt is dead.
3. **Open the recovery.** Pass `numbers`, `holder`, `caller` and `attempt` exactly as step 2
   answered them:

   ```bash
   factory-gateway call issue-claim-recover --args '{"repo": "<owner/name>", "numbers": [<n>],
     "holder": {"branch": "<branch>", "machine": "<alias>"},
     "caller": {"actor": "<actor>", "route": "<route>", "tokenId": "<id>"},
     "attempt": "<attempt>"}'
   ```

   It answers `state: settling` and `settlesAt`, 90 minutes on. The issues stay held.
4. **Repeat the same call after `settlesAt`**, once the gateway has commented on any issue of the
   repository since then (another claim does). It answers `state: resolved` with its evidence,
   and the issues can be claimed again.

**Why two calls.** A missing comment or elapsed time does not prove that GitHub stored nothing. The
first call holds the gateway's write lock alone, so the attempt is no longer being sent. Anything
still on its way carries an installation token made before then, which
[expires after an hour](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app),
and GitHub [ends a request after 10 seconds](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api).
A comment by the App from after `settlesAt` then shows that its later writes arrive and can be
read, while two whole reads of each issue still lack this one and GitHub lists no deleted comment
that could have been it.

| Refusal | Meaning | What to do |
|---|---|---|
| `CLAIM_RECOVERY_MISMATCH` | Some part of the identity differs, or the claim is a reserved one | Run step 2 again and copy every field. A reserved claim is never recovered here |
| `CLAIM_APPLIED` | The comment is on GitHub | Step 1, while its lease runs. After that see the limits below |
| `CLAIM_EVIDENCE_MISSING` | The App has not commented since `settlesAt` | Wait for its next comment on any issue, then call again. Do not post one by hand: only the App's counts |
| `CLAIM_EVIDENCE_DELETED` | A comment by the App, or by an account GitHub no longer names, was deleted from an issue, and may have been this claim's. The gateway does not compare dates, so an old deletion refuses too | Keep the issues held and report it. Calling again cannot clear it |
| `OWNERSHIP_UNCERTAIN`, `OWNERSHIP_EVIDENCE_STALE`, `GITHUB_UNAVAILABLE` | A read was partial, disagreed, was old or failed | Call again once GitHub answers |
| `OWNERSHIP_CONFLICT` | Another claim, status, assignee or pull request is on an issue | Settle that with its holder |
| `RESERVATION_CONFLICT`, `CLAIM_UNCERTAIN` | A reservation or another unresolved attempt covers an issue | Resolve that one first |

A refusal changes nothing. The resolution drops the pending attempt and its private maker record in
one write and keeps the attempt, who opened and resolved it, the evidence and the removed maker
records in the gateway's state. `issue-claim-pending` shows it under `recovered`, and
`gateway-audit` shows both calls. A renewal that never arrived gives the holder's earlier claim its
maker back.

**Limits.** This settles only a claim whose comments all never arrived. A claim whose comment
arrived but whose lease ran out before its caller's retry, and a batch of which only some comments
arrived, are refused with `CLAIM_APPLIED`. Nothing finishes either yet, so the issues stay held:
report them to the Factory Manager and do not edit the state. A comment that turns up after the resolution grants nothing
in the gateway. Readers of the public comments that do not ask the gateway, such as
`scripts/issue-claim.mjs check`, may still show it until its lease ends.

### Comparing a reserved claim offline

An isolated session, foreman or owner host can inject a trusted `claim_reader`. Ordinary
hosts omit it and do not expose `issue-claim-outcome`. The caller repeats the original
`issue-claim` arguments, including the ordered list selected before reservation, even for
one issue. The reader looks up the authenticated caller, repository and attempt and returns
an independently pinned `claim_commit.binding` under `binding` and a current UTC
`validUntil`. Never build permission from the submitted request or the journal. The host
checks it before and after inspection. A mismatch returns `CLAIM_READ_REFUSED`.

Only the matching durable batch commit gives `history: confirmed`, even after release or
expiry. An unresolved send gives `pending-partial` with zero, some or all markers visible.
Missing or inconsistent history gives `unknown`. Independently check `ownership` for
every issue. Each row has `issue`, `state` (`matching` or `changed-rival`), and a half-open
UTC millisecond interval from `observedAt` to `validUntil`. An empty list or expired
observation means unknown. Keep unresolved work held. The command never retries a write,
grants admission or changes the journal. No live reader or additional signature is supplied.

A positive observation also requires the private maker record for this exact claim
attempt. A replacement or renewal supersedes that evidence even when the holder and
expiry match. Release clears the evidence before sending the request, keeping maker
authorization separate. A lost release reply or a legacy maker without this evidence
cannot establish current ownership from a delayed marker. Historical results remain
independent of that check.

## Callers and tokens

A caller needs the URL, its route and a token for that route. The routes are `cell`,
`session`, `foreman`, `lane`, `owner` and `heartbeat`; the proposal says what each may do, and a
token opens only its own route. `heartbeat` serves only `gateway-status` and `lane-heartbeat`, for
the host its actor names (`--actor lane-heartbeat@<host>`), and takes no uploads (no route that
cannot push does). It is the token a lane's loop reads: the lane runs queued branches' code as
its own process, and that code can read whatever the lane can. Keep its file outside the
repository and the lane's worktrees, mode 0600, and read it only inside the call.

What such code could do with it: mark its own host's lane running or stopped until the real
lane's next heartbeat corrects it (the token is bound to that host, so it cannot add another
to `otherHosts`), and read `gateway-status` (rate limits, credential ages, the App and the
repositories). `token issue --route heartbeat` refuses an actor that names no host. It adds
nothing more, but it takes nothing away either: while the lane runs as the owner's own account,
that code can also read the owner's gateway token and `gh` sign-in. Only a separate OS user
for the lane (G4) closes that. The gateway keeps a digest of each token, never the token.

**The owner's token is kept in the owner's password manager**, never in a file on any machine
(the owner's decision on [#4169](https://github.com/lushly-dev/afd/issues/4169)). Agents on a
gateway or lane host run as the owner's account and can read any file it can. No install or
import issues one, since its output may be an agent's: each says which owner tokens the data
holds. The owner issues the first, or replaces them, from a terminal of their own that no agent
records, as below; the token is shown there once and the screen cleared when Enter is pressed,
and one not acknowledged with Enter is revoked. An agent that needs the owner
route asks the owner for the token for that one command (in T3 Code, the secret request with
file delivery), passes the file it gets as `FACTORY_GATEWAY_TOKEN_FILE` and never keeps it.
`lane-host-probe` lists any `~/.config/factory-gateway/owner.token` or `owner.token.*` among what
the machine lacks, so a machine holding one is not ready to host the lane.

**Writer tokens** (#4365) are not issued here: the gateway issues them over its routes
(`writer-issue`), one per cell or session, bound to one branch, with a lease. They are kept in the
same store, so `token list` shows them too: a writer row has a `scope` and an `expiresAt`, and an
operator-issued token has neither. The gateway revokes writers itself (`writer-revoke`); the
operator revokes only the tokens issued here, and revoking a shared `cell@<host>` token is the
owner's step 4 of the [writer rollout](../features/active/factory-gateway/factory-gateway.proposal.md#g2-review-as-a-record).
The factory issues them for itself:

- **A cell's:** `cell-attach` with the cell's worktree issues it on the foreman route and writes
  it to `<worktree>/.factory/cell.token` (mode `0600`, ignored by git). `factory-cell` prefers it
  to the host's `cell.token`. A cell with neither is refused `WRITER_MISSING` and waits for the
  foreman to attach it.
- **A session's:** `factory-cell` issues the session's own on the session route at its first
  `review-record`, queue push or inbox hand-off, for the branch it is on then, and keeps it in
  `.factory/session-writer.token` beside `session-writer.json`. It issues again for another
  branch, near the writer's lapse, or when the gateway no longer accepts it. Sessions on one
  machine share its session token, so each worktree keeps an instance id in
  `.factory/session-instance` (made once, never removed) and passes it: a second session on a
  branch another session writes is refused `WRITER_ACTIVE`, and the write fails rather than
  falling back to the machine's token (#4829). A writer naming no instance, issued before
  instances, is replaced by its session while `writers.required` is off, so revoke those
  (`writer-list` shows no `instance`) before turning it on. Lushly's `scripts/review-record.mjs`
  reads the same file ([lushly#4136](https://github.com/lushly-dev/lushly/pull/4136)).
- **Revoked:** by `lane-drop` and `cell-park` (the foreman's), and by the lane when the branch
  lands. A gateway that issues no writer (one older than `writer-issue`, or a token that names
  no machine) leaves both on their route's own token, and `gateway-audit`'s `withoutWriter`
  counts those writes by actor.

Issue every other token on the gateway host, straight into a file only its user can read, so it
is never printed. The commands below name the service account, the release's tools and the data
by three variables; set them for the host first:

```bash
# macOS
SVC=_factorygw GW=/Library/FactoryGateway/app/venv/bin DATA=/Library/FactoryGateway/data
# Linux
SVC=factorygw GW=/opt/factory-gateway/app/venv/bin DATA=/var/lib/factory-gateway
```

```bash
(umask 077; mkdir -p ~/.config/factory-gateway)
sudo -u $SVC $GW/factory-gateway-admin token issue \
  --data $DATA --route lane --kind service --actor "lane@$(hostname -s)" \
  --label "the lane on $(hostname -s)" |
  (umask 077; python3 -I -c 'import json,sys; print(json.load(sys.stdin)["token"], end="")' \
    > ~/.config/factory-gateway/lane.token)
```

`--kind` is `human`, `agent` or `service`; `--actor` is the name the journal records for every
write the token makes. Name every `session`, `foreman`, `lane` and `cell` token on one machine
`<role>@<machine>`, with the same `<machine>` (as above, `$(hostname -s)`): the gateway binds a
machine's host record (`refs/factory/hosts/<alias>`) to the part after `@` of the first token that
writes it, so a token naming another machine, or none, is refused that record (`FORBIDDEN`) and
the probe or the lane's capacity measurement stops there. The owner route writes any record and
binds none; delete a wrongly bound record on it (`ref-delete`) and the machine's next probe binds
it again ([#3851](https://github.com/lushly-dev/afd/issues/3851)). Move a token to another machine over SSH, never through chat or a pull
request.

When `lane-start` launches the detached `botcore_factory.lane_main` process from a foreman shell,
`lane_main` binds `FACTORY_GATEWAY_ROUTE=lane` and reads `FACTORY_GATEWAY_LANE_TOKEN_FILE` (else
`~/.config/factory-gateway/lane.token` when present) so the lane never runs on a foreman token
(unless already launched with `FACTORY_GATEWAY_ROUTE=lane` or `owner`). If a lane drains on the
`/lane` route, which does not serve `variable-set`, `queue-empty` stops the lane cleanly and sets
`drainPendingHost` for the foreman's `lane-host-set`.

```bash
sudo -u $SVC $GW/factory-gateway-admin token list --data $DATA
sudo -u $SVC $GW/factory-gateway-admin token revoke --data $DATA <token id>
```

A revoked token is refused from the gateway's next call; no restart is needed for a new or a
revoked token. To rotate one, issue its replacement into a new file as above, move that file
over the caller's, then revoke the old token by the id `token list` shows for its label.

The owner's token, from your own terminal on the gateway host. `--issue` issues the first one
and refuses while any owner token is active. `--rotate` issues a new one, and once you press
Enter revokes every other active owner token, those another host's data brought along included.
Either shows the new token once: save it in your password manager before you press Enter. Then
[check it](#check-it) with the new token. A host whose sudoers sets `log_output` or
`log_ttyout` keeps what `sudo` shows in its I/O log: run these with it off for the call, or
rotate the token once it is. Without a flag, `token owner` only lists the active
owner tokens' ids.

```bash
sudo -u $SVC $GW/factory-gateway-admin token owner --data $DATA --issue --label "owner on $(hostname -s)"
sudo -u $SVC $GW/factory-gateway-admin token owner --data $DATA --rotate --label "owner on $(hostname -s)"
```

## Enable MCP on a machine

Each route also serves Streamable HTTP MCP at `/<route>/mcp` behind the same bearer token and
route policy: a caller sees only the commands its route admits (plus AFD's meta-tools scoped to
that route), and every tool call runs as the token's actor. Browser `Origin` headers are refused
(`FORBIDDEN`). Unlike HTTP `/call`, MCP calls take caller identity solely from the verified token
and do not accept `onBehalfOf`.

This repository's `.mcp.json` registers the `"gateway"` MCP server through a lightweight launcher:

```json
"gateway": {
  "command": "node",
  "args": ["scripts/factory-gateway-mcp.mjs"]
}
```

When a machine has not configured the variables below, the launcher serves a minimal stdio MCP
stub directly in Node (never running `uv` or creating a Python `.venv` in fresh worktrees), so
the agent sees the configuration refusal and setup suggestion instead of a closed connection.
When configured, it starts `uv run --frozen --project endpoints/botcore/plugins/botcore-factory
factory-gateway mcp`.

No gateway address or token lives in `.mcp.json` or anywhere in the repository. On each machine
that should reach the gateway over MCP, set three variables in the caller's environment (outside
any checkout, the same way as [Where callers keep the address](#where-callers-keep-the-address)):

- `FACTORY_GATEWAY_URL`: `http://<address>:<port>` (brackets around an IPv6 address; no embedded
  credentials, query string, or fragment).
- `FACTORY_GATEWAY_ROUTE`: the route this machine's token opens (`session`, `foreman`, `lane`,
  `owner`, `cell`, or `heartbeat`).
- `FACTORY_GATEWAY_TOKEN_FILE`: path to a mode `0600` file holding that route's token (for
  example `~/.config/factory-gateway/session.token`), or `FACTORY_GATEWAY_TOKEN` directly.

Desktop GUI apps (such as T3 Code or an editor started from the Dock or Finder on macOS) do not
inherit `~/.zshenv`: set all three variables via `launchctl setenv` on macOS (or User
environment variables on Windows) or start the app from a configured shell. Otherwise
`factory-gateway mcp --check` passes in a terminal while the GUI app's `"gateway"` server sees
`MISSING_CONFIG`.

Confirm the MCP route from a shell before opening an agent session:

```bash
uv run --frozen --project endpoints/botcore/plugins/botcore-factory factory-gateway mcp --check
```

A healthy check exits `0` and prints `success: true` with the route URL, negotiated protocol
version and the tools that route admits. Failure outcomes never fall back to direct writes and
never print the token:

- **Missing configuration, unreadable token file, or invalid URL/route/token** (`MISSING_CONFIG`,
  `TOKEN_UNREADABLE`, or `INVALID_CONFIG`): `mcp --check` prints the AFD error JSON to `stdout`
  and exits `1`. Over stdio MCP, the server connects and surfaces the refusal and `suggestion` in
  `initialize`/`server/discover` `instructions` and from its `gateway-setup` tool (`isError: true`).
- **Invalid or revoked token, or wrong route** (`UNAUTHORIZED` or `FORBIDDEN`): exits `1` in
  `--check`; over MCP returns the refusal with its `suggestion` (`isError: true` on `tools/call`,
  JSON-RPC error `-32000` carrying the CommandResult in `error.data` on `initialize` /
  `server/discover` / `tools/list`).
- **Unreachable gateway** (`GATEWAY_UNAVAILABLE`): exits `2` in `--check`. Startup handshakes
  (`initialize`, `server/discover`) run synchronously with a 10-second socket timeout, and
  control requests (`tools/list`, `ping`, cancellations) run on a reserved control worker pool
  with the same 10-second socket timeout so startup failures return `GATEWAY_UNAVAILABLE` with
  its `suggestion` promptly (restart or reconnect the MCP server once the gateway is back). If
  the gateway goes down mid-session, `tools/call` returns `GATEWAY_UNAVAILABLE` (`isError: true`)
  with `details.outcomeKnown` and a `suggestion` so the agent retries once the gateway is back
  instead of writing another way.

## Cells' read-only token and hooks

Factory cells use a read-only fine-grained GitHub token for `gh` reads and never rely on the
owner's `gh` sign-in for writes. Interactive sessions are unaffected until G5. The shell hook is
a cooperative G1 denylist guardrail (not an OS sandbox): the read-only token is the real GitHub
credential control until G4/G5 removes the owner credential from cell hosts.

- **Where the token lives:** store the single-line read-only token in a mode `0600` regular file
  (not a symlink) outside any checkout, by default `~/.config/factory-gateway/read-only.token`
  (or point `FACTORY_CELL_READ_ONLY_TOKEN_FILE` at it). Provision this file on every lane host
  before enabling cell hooks.
- **Launching cells with clean credentials:** `botcore_factory.cell_env.build_cell_env` clears
  inherited GitHub enterprise variables and any parent gateway route/bearer, clears any inherited
  inline token when a token file wins, loads the private read-only token (refusing rather than
  falling back to the owner's sign-in), and binds `GH_TOKEN`, `GITHUB_TOKEN`, `FACTORY_CELL=1`,
  `FACTORY_CELL_BRANCH`, and (when given a cell gateway token file) `FACTORY_GATEWAY_ROUTE=cell`.
  When the foreman calls `cell-attach` with `worktree`, `cells.attach` records `cell["worktree"]`
  in `state.json` and writes `<worktree>/.factory/cell.json` without following symlinks so the
  worktree is recognized as a cell across branch switches and rebases. T3 Code's `delegate_task`
  has no `env` parameter, so it cannot apply `build_cell_env`, and it starts the cell before the
  foreman knows the worktree: the next three points cover a cell started that way (#4007).
  `factory-cell` binds its own route whatever a cell
  inherited (#3921): it keeps `FACTORY_GATEWAY_ROUTE=cell` with a usable credential, and
  otherwise clears the inherited token and points `FACTORY_GATEWAY_TOKEN_FILE` at
  the cell's own writer token in `<worktree>/.factory/cell.token` when `cell-attach` wrote one
  (#4365), else `FACTORY_GATEWAY_CELL_TOKEN_FILE` or `~/.config/factory-gateway/cell.token`, so a
  missing cell token is refused (`WRITER_MISSING` when neither is there) rather than replaced by a
  foreman or lane token. An inherited `session`
  or `owner` route is kept only for an interactive session: a `"session": true` hand-off, or a
  machine with no cell token file, and never in a worktree with `.factory/cell.json` or under
  `FACTORY_CELL`.
- **`factory-cell`'s own `gh` and `git`:** every call that runs on the `cell` route, and any
  `factory` or `factory-cell` call in a marked worktree, first clears inherited GitHub credentials
  and takes the read-only token. `gh` prefers it to a stored sign-in; `git` gets a configuration
  whose only credential helper answers for `github.com` with it, reaches GitHub over HTTPS and has
  no SSH, and whose authorization headers are reset. Without a usable token, or where the account's
  `.netrc` signs git in to `github.com` (git asks it before any helper), the call refuses
  `READ_ONLY_TOKEN_UNAVAILABLE` before anything reaches GitHub. An interactive session's
  `"session": true` hand-off keeps its own sign-in when the route it inherited is `session` or
  `owner`. On other routes it takes the cell's read-only token. On the Linux lane host,
  use the default T3 Code `session` role for an interactive hand-off. A foreman selects
  its role [for each call](../../.claude/skills/run-fleet/references/runbook.md#host-notes).
- **A cell's first session:** the brief's line `Factory cell: <branch>`
  ([the cell brief](../../.claude/skills/run-fleet/references/runbook.md#the-cell-brief)) is what
  marks it. Claude Code's `UserPromptSubmit` hook writes `.factory/cell.json` from that line
  before the agent's first tool call, and stops the prompt when a brief's first line names no branch, the
  worktree is the primary checkout, the marker cannot be written, the read-only token or its guard
  (next point) is missing, or a `.netrc` signs git in to `github.com`. A brief without the line
  starts an unmarked session until `cell-attach`. An interactive session that quotes the line is
  marked too, when it names a branch, and told so: delete `.factory/cell.json` and start a new session.
- **The guard in a cell's Bash:** in a session that is not a cell yet, `SessionStart` adds one line
  to `CLAUDE_ENV_FILE`, which each Bash command runs first. It does nothing until the worktree is
  marked. From then on, for the rest of the session, it runs a script in the private session folder
  that gives the command, and anything it starts, the read-only token and the same `git`
  configuration, or a `GH_TOKEN` GitHub refuses when there is no token. Neither file holds a secret.
  A session that is a cell when it starts gets the same as plain assignments instead, which Claude
  Code also gives its PowerShell tool.
- **Dedicated restricted provider instances (`#4012` engineering checkpoint):** T3 Code supports
  per-instance environment variables on named provider instances (`target.providerInstanceId`).
  `botcore_factory.cell_env.build_instance_env` builds a restricted instance environment carrying
  every `build_cell_env` control from the first command (read-only `GH_TOKEN`/`GITHUB_TOKEN`,
  `git` credential/SSH isolation, `.netrc` refusal, cleared inherited privileged/gateway variables,
  `FACTORY_CELL=1`, `FACTORY_CELL_INSTANCE`, `FACTORY_CELL_ROLE`, `FACTORY_CELL_CONFIG_REVISION`,
  and the cell-scoped gateway route) without pinning a single branch (`.factory/cell.json` carries
  the branch), returning a non-secret SHA-256 token digest for rotation checks.
  `botcore_factory.cell_instances.launch_restricted_child` binds `(host, role, provider,
  instance_id, config_revision)` against the host's private binding file
  (`~/.config/factory-gateway/cell-instances.json`) and T3 Code's `providerInstances` settings
  (requiring a matching driver and host-derived `env` evidence of the installed revision, instance,
  role, and read-only token digest) before invoking the launcher—refusing missing,
  ordinary/built-in, disabled, host/role/provider mismatched, stale-revision, rotated-digest,
  credential-carrying (in keys or values), or unverifiable requests with zero launch calls and
  never falling back. `cell-register` and `cell-attach` enforce a second check via
  `HostInstanceInspector`, resolving the thread's actual provider instance and revalidating it
  against current host bindings and T3 Code settings before activating a bound cell or issuing a
  writer token. Worker (`cell`, admitting Claude and Antigravity only; Codex/Astra implementation
  remains prohibited) and `reviewer` roles are verified separately. `T3Plans` automatically loads
  host bindings (`cell-instances.json`) and symmetric `providerInstances` groups before scanning
  caches, and `reconcile_shared_plans` collapses ordinary and restricted instances linked in one
  `plan_group` into a single allowance (taking the conservative maximum usage and failing closed on
  stale, missing-partner, or conflicting reset evidence) while preserving `plans.ceiling`.
- **Not covered** (until IT provisions restricted instances, live multi-host Linux delegation
  evidence closes `#4012`, and G4/G5 `#3472` takes the owner's credential off cell hosts):
  - Antigravity runs none of the repository hooks and Codex has neither an env file nor the prompt
    hook, so a cell or cross-provider reviewer launched outside a verified restricted instance or
    `build_cell_env` keeps the host's sign-in in its own shell (#4012). Keep AFD cells Claude-only
    until host provisioning, controlled Linux delegation proofs on each proposed host (stub `gh`
    and `git` recording synthetic digests only across valid, missing, invalid and rotated
    identities), and separate Neon worker / Codex reviewer verification are reviewed and `#4012`
    is closed. Its `factory-cell` calls already bind the read-only token.
  - In a Claude Code first session the guard reaches Bash alone, so PowerShell is refused. On Windows
    there is no guard: the first prompt marks the worktree and is stopped, and the same session works
    once started again.
  - A program that reads the account's stored credential itself (an OS user or host isolation
    control under G4/G5 `#3472` is still required to defend against credential reads on disk).
- **`FACTORY_LANE_HOST`:** reading it takes the "Variables: Read-only" permission, which the
  token need not have. Refused it, `factory-cell` takes the host from the status the lane publishes
  to `refs/factory/handoff/status` (#4006). That status can be older than a move of the lane, so it
  can name this machine only while this repository's lane runs here; otherwise the call fails with
  the refusal. A lane left running on its old host stops at its next merge, so until then, or until
  the new host's lane publishes, a cell there still enqueues to it: stop the lane before moving it.
- **Claude Code hooks (`.claude/settings.json`):**
  - Wrapped in a fail-closed `node -e` loader that verifies `.git` beside
    `scripts/factory-cell-hook.mjs` and exits `2` on any load or syntax error.
  - Need `node` on the PATH Claude Code gives its hooks (#4073). A login shell over SSH has none
    when Node comes from fnm, and the shell's exit `127` would let the session go on with the
    host's sign-in. So each command first checks for `node`, using shell builtins alone: without
    it, it exits `2` for a cell (`FACTORY_CELL`, `FACTORY_CELL_BRANCH`, `.factory/cell.json` at
    the worktree root, or a prompt containing `Factory cell:` anywhere, since it cannot decode the
    prompt) and `0` otherwise. Start a cell with the `.nvmrc` Node on `PATH`.
  - `SessionStart` validates both the source token file and the destination `CLAUDE_ENV_FILE`
    descriptor (no symlinks, private permissions/ACL) before writing `GH_TOKEN`, `GITHUB_TOKEN`,
    and `FACTORY_CELL=1` without printing the secret, and records a session-keyed token-hash
    proof. When `CLAUDE_ENV_FILE` is absent or refused and `GH_TOKEN` does not already hold the
    configured token, `SessionStart` reports `configured: false`.
  - `PreToolUse` on `Bash|PowerShell` reuses `DOOR_PATTERNS` from `scripts/check-process.mjs` to
    refuse every GitHub write the gateway serves, refuses direct `git push` / `git send-pack` /
    `git subtree push` / `git config alias.*` pushes, refuses `gh` auth mutations (and
    `gh auth status -t`/`--show-token`), `gh alias`/`gh extension`, and token tampering, and
    requires verified read-only token provenance (`SessionStart` proof for Claude Bash; matching
    process `GH_TOKEN` for PowerShell, whose environment the hook cannot prove) before
    allowing remaining `gh` reads.
  - `PreToolUse` on `Write|Edit` (`guard-edit`) refuses Write/Edit tool changes (not shell edits)
    to `.claude/settings.json`, `.claude/settings.local.json`, `.codex/hooks.json`,
    `scripts/factory-cell-*.mjs`, and `.factory/cell.json`.
- **Codex hooks (`.codex/hooks.json`):**
  - Walks upward to the trusted git worktree root (`.git` + `scripts/factory-cell-hook.mjs`),
    exiting `2` if missing or on load error, and runs the same `PreToolUse` `Bash` policy. Because
    Codex has no `CLAUDE_ENV_FILE`, `codex-session-start` cannot inject environment variables:
    launch Codex cells with `build_cell_env` so `GH_TOKEN` carries the configured read-only token,
    and review/trust `.codex/hooks.json` in Codex (`/hooks`) on each host before relying on
    project hooks. Each handler sets `"onFailure": "block"` and appends a fallback tail
    (`|| (echo ... 1>&2 && exit 2)`) that works in both POSIX `sh` and Windows `cmd.exe`: when
    `node` is not on the hook's `PATH` (or the loader exits non-zero), it writes to stderr and
    exits `2`, stopping the Codex session instead of failing open (#4267). Start Codex sessions
    with the `.nvmrc` Node on `PATH`.
- **Age reporting:** pass `--read-only-token <path>` (a mode `0600` regular file owned by the
  service account) to `factory-gateway-admin serve` so `gateway-status` reports
  `ages.readOnlyToken` in seconds beside `ages.appKey` and `ages.token`. The gateway reads and
  validates the file on one open descriptor at startup and on each `gateway-status` call,
  retaining only its modification time afterward, so rotating the token file atomically updates
  `ages.readOnlyToken` immediately without a daemon restart.

## Change the configuration

`gateway.json` names the App, the bot, the owner, the repositories and what the gateway may do
in them. [The example](factory-gateway/gateway.example.json) shows the fields in use:

| Field | Meaning |
|---|---|
| `owner`, `ownerEmails` | The owner's GitHub login and every address his commits use. A push that adds a commit by any other author is refused (`COMMIT_AUTHOR_NOT_OWNER`) |
| `repositories` | The repositories the gateway serves; the App must be installed on each |
| `trustedAuthors` | Each repository's trusted-author list, a path the gateway reads from the default branch (`{"lushly-dev/afd": "scripts/policy/trusted-authors.json"}`). `issue-claim`, and `issue-label` adding `status:planned` or `status:in-progress`, then refuse an issue from an account off it that the owner has not accepted (`NOT_DISPATCHABLE`). A list missing from the default branch, not a file, over 1 MB, not UTF-8 or misshapen trusts no one, so only an issue the owner has accepted goes ahead. A repository not named has no author rule ([outside trust](../features/complete/outside-trust/STATUS.md)) |
| `securityReviewRepos` | Repositories scoped to publish and reconcile the separate `factory/security-review` check (#4981); defaults to `["lushly-dev/lushly"]`. Keep `factory/review` unchanged |
| `mergeMethods` | How `pr-merge` merges in each repository: `rebase`, `squash` or `merge` (the default). See [Merges and credit](#merges-and-credit) |
| `githubApp` | The App's ID and its installation's ID. The example holds `0` for both; the real values are in the host's `gateway.json`, on the App's settings page and in the owner's private operations repository |
| `allowedVariables` | The repository variables `variable-set` may write; `FACTORY_LANE_HOST` when left out |
| `writeOverlap` | Most `issue-claim`, `issue-release` and `issue-create` calls whose GitHub calls may be in flight at once (1 to 8). Each holds the issues it claims or releases, or its dedupe key, so two never run on the same claimed issue or dedupe key, and one place is always kept for claims and releases. Every other write except `lane-heartbeat` still runs alone, and a claim behind one waits for the filings in flight. 1 when left out, which runs every write alone as before. See [Overlapping writes](../features/active/factory-gateway/STATUS.md#2026-12-17--5373-overlapping-writes) |
| `laneStaleMinutes` | Minutes after its last `lane-heartbeat` that a repository's lane reads as not running in `gateway-status`; 5 when left out |
| `cache.graphqlSeconds` | Seconds callers share one read of a repository's issues or pull requests (behind `claim-list`, `gateway-audit` and `gateway-wait`); 15 when left out, 0 to read GitHub every time. A write through the gateway refreshes what it can change at once: a check result or a factory metadata ref re-reads the pull requests and keeps the issues |
| `wake.enabled` | Turn on gateway-side coalesced T3 Code webhook wakes (G3, `#3471`); `false` by default until `<data_dir>/webhook.json` (`0600`) is provisioned |
| `wake.coalesceSeconds` | Seconds to coalesce a burst of gateway events per repository into one signed webhook post; `30` when left out |
| `wake.pollSeconds` | Seconds between background event polls when `wake.enabled` is true; `30` when left out |
| `wake.kinds` | Gateway event kinds posted as coalesced wakes (`pr-merged`, `checks-stalled`, `owner-commented`, `outside-write` by default) |

To change it, copy the installed file, edit the copy and install it. On macOS:

```bash
CONFIG=$(mktemp -d)
git fetch origin main
git show origin/main:docs/operations/factory-gateway/reconfigure.sh > "$CONFIG/reconfigure.sh"
sudo cat /Library/FactoryGateway/etc/gateway.json > "$CONFIG/gateway.json"
# edit "$CONFIG/gateway.json"
sudo bash "$CONFIG/reconfigure.sh" "$CONFIG"
```

On Linux, the same with the Linux script and path:

```bash
CONFIG=$(mktemp -d)
git fetch origin main
git show origin/main:docs/operations/factory-gateway/reconfigure-linux.sh > "$CONFIG/reconfigure-linux.sh"
sudo cat /etc/factory-gateway/gateway.json > "$CONFIG/gateway.json"
# edit "$CONFIG/gateway.json"
sudo bash "$CONFIG/reconfigure-linux.sh" "$CONFIG"
```

The script refuses a file the gateway would not load, naming what is wrong, before anything
changes, and refuses to restart a service whose installed definition (the plist, or the unit)
no longer binds what `etc/listen` says. Otherwise it keeps the replaced file as
`gateway.json.prev` beside the new one, restarts the service and prints its state, the end of
its log (the journal, on Linux) and each mirror's `main`. To go back, install
`gateway.json.prev` the same way.

## Events and wakes (G3)

The gateway polls GitHub without opening a public webhook endpoint (owner decision, 2026-11-30,
`#3471`). Conditional REST requests (`ETag` / `If-None-Match`, reusing cached bodies on HTTP `304
Not Modified`) cover check runs, commit statuses, workflow runs, issue events, comment feeds, and
single pull-request probes so repeated polls do not burn REST rate-limit quota.

- **`gateway-wait`** (`/foreman`, `/lane`, `/owner`): read-only wait returning unseen events
  (`pr-merged`, `checks-passed`, `checks-failed`, `checks-stalled`, `owner-commented`,
  `outside-write`) once per named `consumer`, or `{events: [], timedOut: true}` after `timeout_ms`
  (capped at `waitMaxMs`). Optional `peek: true` and `ack_ids` support commit-before-acknowledge
  consumers (such as the lane's `lane-owner-replies` cursor).
  - A required check queued without a runner past `stallMinutes` reports `checks-stalled` (for both
    PR heads and merge-queue group SHAs, with GitHub's unresolved Actions incident as `cause` when
    present); the lane pauses without ejecting the branch.
  - `owner-commented` carries `sharedAccount: true` until G5: it wakes triage/foreman to read the
    comment and is never authority by itself.
- **Coalesced T3 Code wakes and late-merge reconciliation:** when `wake.enabled` is `true`, place a
  `0600` regular file `<data_dir>/webhook.json` (`{"url": "https://...", "secret": "..."}`) owned
  by the service user (never in `gateway.json` or git). The background worker coalesces bursts
  within `wake.coalesceSeconds` per repository into one compact `X-Factory-Signature: sha256=<hex>`
  signed POST carrying an immutable deterministic `eventId` across retries with exponential
  backoff, reconciles gateway-queued PRs (`pendingMerges`) via conditional `pull_rest` probes to
  release their recorded claims once merged, and surfaces non-secret status in `gateway-status`.

## Update the code

On Linux, first check [whether the installed release supports holds](#first-linux-upgrade-from-a-release-without-holds).
The ordinary update and recovery steps below require that support on both sides of a switch.

The service runs the commit in `REVISION` until it is rebuilt; merging to `main` changes nothing
on the host. Stage the new source as yourself:

```bash
STAGE=$(mktemp -d)
FILES=origin/main:docs/operations/factory-gateway
git fetch origin main
git archive -o "$STAGE/src.tar" origin/main python endpoints/botcore
git rev-parse --short origin/main > "$STAGE/src.rev"
cp "$(command -v uv)" "$STAGE/uv"
# macOS
git show $FILES/install.sh > "$STAGE/install.sh"
git show $FILES/dev.lushly.factory-gateway.plist > "$STAGE/dev.lushly.factory-gateway.plist"
# Linux
git show $FILES/install-linux.sh > "$STAGE/install-linux.sh"
git show $FILES/factory-gateway.service > "$STAGE/factory-gateway.service"
```

On Linux, `uv` must be on `PATH` for `command -v` (a non-interactive shell may need
`bash -lc`); the staged copy is what root runs.

Then install it as root. The new code is built beside the running one, which keeps serving. The
daemon is down only for its restart, in which callers see `GATEWAY_UNAVAILABLE` and retry: seconds
when its mirrors are current, minutes on a first start, which fetches each repository's history
before it listens. On Linux, writes are held from just before the stop until the new release has
proved itself, and reads keep answering whenever the daemon is up
([Writes held through a Linux update](#writes-held-through-a-linux-update)).

```bash
sudo bash "$STAGE/install.sh" "$STAGE"         # macOS
sudo bash "$STAGE/install-linux.sh" "$STAGE"   # Linux
```

The script installs what is staged and keeps the rest: with no key file passed and no
`gateway.json` staged, the installed key and configuration stay. It always keeps `data` (state,
journal, tokens, mirrors), and issues no owner token and writes none to a file. Then
[check it](#check-it).

It builds the new code in a release of its own. That code then checks the configuration it will
read (the staged `gateway.json`, or the installed one when none is staged) and a key file
passed to it; an installed key is not read again. The staged launch daemon must parse and carry
the placeholders `LISTEN_ADDRESS` and `LISTEN_PORT`, which the new code replaces with what
`etc/listen` says; with none staged, the installed one must bind what `etc/listen` says. The
script refuses an `etc/listen` that is missing, a link, not root's, writable by anyone else (by
its mode or an access control list, which `chmod -N` clears), or not one line `<address>
<port>` with a loopback or tailnet address. It lists the data's active owner tokens and issues
none; a gateway with none gets its first from `token owner --issue`
([Callers and tokens](#callers-and-tokens)). If the build or a check fails, the old code
keeps running. A first install may already have created the account and directories.
One install runs at a time. A run that finds `.install.lock` held ends.
On macOS, remove a stale lock only after confirming no run is active.
If a power cut or a kill prevented cleanup on Linux, follow
[Interrupted Linux builds](#interrupted-linux-builds) before any retry.

On Linux the staged unit is checked the same way: it carries the placeholders as ExecStart's
`--address` and `--port` values, it must run as `factorygw`, and `systemd-analyze verify` must
accept it (checked with the new release's path in place of `app`). `setfacl -b` clears an
access control list there. The account check refuses a `factorygw` that has a login shell or a
home directory, is in other groups or has a password that is not locked, is not a system
account, shares its user or group ID, or has other members in its group. With no key file
passed, the installed `app.pem` must already be `factorygw`'s at mode 600 or 400, as the gateway
needs, or the run ends before the stop. Any `owner.token` or `owner.token.*` that an earlier
install left in `~/.config/factory-gateway` is named, never read or removed: save the token in
your password manager, then delete the files. The build compiles the release's bytecode, since the sandboxed service
cannot write in it.

Only then does it stop the daemon, switch `app` to the new release, install what was staged
and start the daemon again. The switch counts once the daemon's address answers HTTP. The script
waits up to 15 minutes while launchd shows the daemon running, and ends sooner once launchd shows
it not running for 10 seconds or running under another process (it exited and launchd started it
again). It then keeps the new release, the last one that answered before it and the one `app`
pointed at, and removes the rest. Before the switch, the installer's failure handler removes
the release it was building. After the switch, it leaves the new release in place. A later
successful update can prune it once the release links no longer point to it.

On Linux, `systemctl enable` sets it to start at boot. The start counts only when the refusal
(HTTP 401) comes from a socket the service's own process holds (`ss`), so another listener on
the port cannot pass for it, and the wait ends sooner once systemd shows the service not
active for 10 seconds, restarted, or running under another process.

### Writes held through a Linux update

A release without holds is refused. See [the first upgrade boundary](#first-linux-upgrade-from-a-release-without-holds)
before using any update, import or reconfiguration procedure.

On Linux the update loses no write and cuts none off
([#5040](https://github.com/lushly-dev/afd/issues/5040)). Before it changes anything,
`install-linux.sh` checks three things. No hold that an earlier run left is in place. The release
`app` points at is whole: it has its `REVISION` and its Python runs, since a failed update goes
back to it. That release answers `factory-gateway-admin maintenance status` with the hold's status,
so it can hold writes. Then it runs these steps:

1. **Hold.** As `factorygw`, it writes a hold to `data/maintenance/hold.json` (`factory-gateway-admin
   maintenance hold`). While a hold is in place, the gateway refuses every write before doing any
   of it, with `GATEWAY_UNAVAILABLE`, `details.reason: "maintenance"` and `outcomeKnown: true`.
   Callers keep the work and repeat the same call later, as they do while the daemon is stopped.
   Reads and `gateway-status` keep answering, and `gateway-status` shows `maintenance`. The
   gateway's own background writes wait too: the replay of security reviews at a start, and the
   wake loop's claim releases after merges.
2. **Drain.** The service writes `data/maintenance/ack.json` every second, naming the hold it sees,
   its process, the revision it started as and the writes still in flight. Uploads and
   `gateway-wait`'s delivery cursor count as writes. Unless systemd reports the service inactive
   or failed, the run stops it only on an acknowledgment of its hold from the service's own
   process, as the release `app` named, written after the hold, with no write in flight. If none
   comes within 330 seconds (an upload's git steps may take 300), the run lifts its own hold and
   ends with the old release serving as before. A release restarting in a loop never
   acknowledges: stop it first.
3. **Prove.** The new release starts under the same hold. The process that answers 401 must
   acknowledge the hold as the exact revision staged. Only then does the run lift the hold and
   wait for that same process to see it lifted. At that point work resumes, and the new release
   becomes `app.last-good`.
4. **Go back.** If the new release does not answer or does not acknowledge the hold as its
   revision, the run goes back on its own. It returns to the release that ran before it, with the
   `gateway.json` and unit that release ran under if this run replaced them. That release is
   proved the same way, as its own revision, before the hold is lifted, and must acknowledge the
   lifting. Then the run ends as a failure that says it went back. A replaced key is not put back: the App's key is the
   same for every release.

No timer lifts a hold. A run interrupted before the stop lifts its own hold. Any other run that
cannot prove a release keeps the hold and prints how to lift it: see
[Recover a held update](#recover-a-held-update). It also keeps what the release before it read,
as `/etc/factory-gateway/gateway.json.before` and `factory-gateway.service.before` beside the
unit, when it replaced them. A run never lifts or takes over another run's hold.

On Linux, `import-data-linux.sh` and `reconfigure-linux.sh` also take the install lock and use
maintenance holds ([#5416](https://github.com/lushly-dev/afd/issues/5416)). Both refuse an
existing hold and require hold support from the release `app` names. They drain a running
service before stopping it and require the restarted service to acknowledge their hold before
lifting it. Import keeps the hold in both the incoming and saved data directories. Reconfigure
also checks the service after a configuration rollback. Neither checks the full inventory of
retained releases for the first upgrade.

A refused write is known not to have run, so repeating it is safe. A write whose reply was lost
before the hold is a separate case: the existing recovery covers it (callers read back, and keyed
writes find their earlier result). [#5016](https://github.com/lushly-dev/afd/issues/5016) proves
that recovery offline, through its reconciliation of an unsent write against a committed write
whose reply was lost. The update's part is that such a write drains before the stop and the
data directory is kept through an update or a rollback, so that recovery still finds it; the
updater's tests show both, with a synthetic service standing in for the gateway's dedupe.

### Interrupted Linux builds

The installer writes `REVISION` only after the build succeeds. A power cut during the build
can leave an unlinked directory under `/opt/factory-gateway/releases` with no `REVISION`.
Even with a healthy, hold-capable service, the next update refuses before building, holding
writes, stopping the service or pruning releases. Removing `.install.lock` alone cannot
identify that directory or prove that no writer can use it.

**IT owns recovery.** Keep the lock, holds, release directories, logs and data intact while
establishing what happened, even if import or reconfiguration suggests removing the lock.
Clearing it admits both scripts without the installer's inventory check. Never manufacture
a `REVISION`, redirect a link or run code from the suspect directory to identify it.

An unlinked release with a `REVISION` may have reached the switch. Leave it with IT for
investigation. For a confirmed ordinary update interrupted under a hold, first rule out
[a first upgrade](#first-linux-upgrade-from-a-release-without-holds), then follow
[Recover a held update](#recover-a-held-update). After that recovery IT may clear a confirmed
stale lock only after verifying the service, the release inventory and the end of the hold,
with active runs ruled out and competing starts excluded throughout.

The steps below apply only to a suspected incomplete build.

1. Establish that no installer, import, reconfiguration or build worker is still active and
   prevent competing starts or changes throughout recovery. Match the interrupted run's
   recorded build path and source to an independent build log or deployment record showing
   it ended before completion and never reached a switch. A directory name, missing file or
   idle service alone proves none of this.
2. Account for every retained release. Resolve `app` and `app.last-good` and check the
   running release, installed and saved units, boot and restart paths, and rollback records.
   Rule out any past use of the suspect build, any writer still using it and any reference
   that could start it or need it for rollback. **Stop** if evidence is missing or conflicts,
   a path is unreadable, a hold or switch is unresolved, or a legacy writer is possible.
   Preserve everything for investigation and keep stopped writers stopped.
3. Only under an authorized recovery plan, IT can quarantine a proven unused partial build
   intact outside the release inventory, preserving ownership, permissions and evidence.
   Recheck the inventory and links under the same exclusion before clearing a confirmed stale
   lock and retrying an ordinary install. Never discard a possible writer or rollback target.

For a **clean first build**, empty `releases` and data directories can remain after cleanup,
along with the required `listen` file. If IT confirms there was never an installation and
there is no lock, hold, `app`, `app.last-good`, installed unit, key or `gateway.json`,
normal first-install checks can run again. Even one partial release or leftover token store
makes a missing `app` ambiguous. Do not empty either directory to make the checks pass.

### First Linux upgrade from a release without holds

**The first switch remains blocked** ([#5503](https://github.com/lushly-dev/afd/issues/5503)).
IT owns operational planning. Do not stop the old service, redirect `app`, run a second copy,
or use the fresh install, import, reconfigure or held recovery procedure to cross this boundary.
If an attempt was interrupted, preserve existing protection and evidence. Keep a stopped writer
stopped. Never start the old release for rollback or restore an earlier copy over current state.

The lane host's recorded release on 2026-12-19 was `09b27a02a5`, which predates holds.
The offline comparison used source `09b27a02a54cbb7418b3027af880636a5765d1a1` and target
`127f2adc0e0c2a70fb32ee414e7343ebbc478229`. Verify each Git object and its archive against
its own full ID independently of the installer checkout. Keep any prebuild separate from the
switch, away from service paths and data. Keep write overlap at one.

For a compatibility check, IT reads `REVISION` under `app`, `app.last-good` and every retained
release in `/opt/factory-gateway/releases`. The installer refuses the known source even by an
abbreviated revision anywhere in that inventory. Check each linked release's own
`factory-gateway-admin maintenance status` against the same data directory. A failed or
unrecognized response blocks the update. A working target admin cannot vouch for an old process.
Neither a status response nor changing both links authorizes the first switch.

Any future switch needs a reviewed plan for retiring retained legacy releases from all
execution and rollback paths while preserving recovery evidence. A legacy release is never
[incomplete build debris](#interrupted-linux-builds). Before a switch, the import and
reconfiguration paths must enforce the same exclusion and release inventory checks or remain
provably unavailable throughout the transition. Their ordinary holds cannot protect a release
that ignores them.

Two guarantees are missing in the supported setup.

1. **Account for work through exit.** The source queues commands and uploads in worker threads.
   A client can disconnect while its work continues, an upload can have a Git child, and an
   existing connection can submit another request. The wake loop also reconciles merges.
   Neither an idle stack nor a quiet listener accounts for queued work, a request between
   steps or a detached worker. A partial freeze, changed membership, thaw, unreadable state,
   signal timeout or ambiguous exit gives no proof of a drain.
2. **Keep a second writer out continuously.** The source locks writes within one process.
   Its startup can replay pending security reviews before it listens. The installer lock
   serializes cooperating scripts only. An operator start, automatic restart or reboot can
   race a check even while the unit appears inactive. The source ignores the target's hold.
   Protection must cover the first guard, interruption, stop, rollback and staged reopening,
   including another caller on the same host.

Without both guarantees there is no consistent point to inventory pending work and verify a
protected backup. A lost reply can mean GitHub recorded a write. Preserve the journal, pending
attempts and their identities past lease expiry. Do not recover a claim as part of an upgrade.
Any future switch needs a target held from startup, a fresh acknowledgment for the exact hold,
revision and answering process with zero writes in flight, and a credential-free 401 from
that process's own socket. None of those checks authorizes release. A first switch must never
lift its hold automatically. The recovery steps below apply only to ordinary held updates.

### Recover a held update

Only use this procedure after ruling out [a first upgrade](#first-linux-upgrade-from-a-release-without-holds).
A linked or unreadable hold file leaves protection unverified. Preserve it for IT.

Recovery is the operator's: IT on the lane host. A held gateway refuses every write. Callers
keep their work, and nothing is lost while it waits.

```bash
sudo -u factorygw /opt/factory-gateway/app/venv/bin/factory-gateway-admin maintenance status \
  --data /var/lib/factory-gateway
```

This prints the hold and the service's last acknowledgment. Then:

1. Make a release serve. The update's failure says which one `app` points at. If it is not the
   one to keep, switch back as in [Update the code](#update-the-code), and put the configuration
   and unit back from the `.before` copies the run kept (or `.prev`, the last good release's).
   Restart the service after any switch: a running process reports the revision it started as.
2. Prove it. `maintenance status` must show an acknowledgment from the service's current
   process (`systemctl show -p MainPID --value factory-gateway`). It must be fresh (`at`), name
   the hold, and carry the revision you meant to run. Only a release that acknowledges the hold
   can be proved: a release older than the hold admits writes as soon as it starts, so never
   start one while a hold is in place.
3. Lift the hold by its id, which only lifts that hold. Then check that `gateway-status` shows no
   `maintenance`:

   ```bash
   sudo -u factorygw /opt/factory-gateway/app/venv/bin/factory-gateway-admin maintenance release \
     --id <hold id> --data /var/lib/factory-gateway
   ```

Never delete `hold.json` by hand while a release that has not been proved is running.

If the daemon does not answer or does not start, the script prints its state, the end of its
log and the command that goes back, and ends as a failure. Going back is a switch to the release
that answered last (`app.last-good`, which a failed run never replaces), then a start that
works whether or not launchd still holds the daemon:

```bash
ls /Library/FactoryGateway/releases
GOOD=/Library/FactoryGateway/releases/<the release>
sudo ln -sfh "$GOOD" /Library/FactoryGateway/app && sudo ln -sfh "$GOOD" /Library/FactoryGateway/app.last-good
sudo launchctl kickstart -k system/dev.lushly.factory-gateway 2>/dev/null ||
  sudo launchctl bootstrap system /Library/LaunchDaemons/dev.lushly.factory-gateway.plist
```

On Linux, only for a compatible release that honors the hold. Never use these commands to
cross [the first upgrade boundary](#first-linux-upgrade-from-a-release-without-holds).

```bash
ls /opt/factory-gateway/releases
GOOD=/opt/factory-gateway/releases/<the release>
sudo ln -sfn "$GOOD" /opt/factory-gateway/app && sudo ln -sfn "$GOOD" /opt/factory-gateway/app.last-good
sudo systemctl daemon-reload && sudo systemctl restart factory-gateway
```

Files the failed run installed stay installed. `etc/gateway.json.prev` and the launch daemon's
`.prev` are the ones the last good release ran with, since a run after a failed one does not
replace them (`reconfigure.sh` also writes `gateway.json.prev`, with the file it
replaced): [Change the configuration](#change-the-configuration) puts the configuration
back. For the launch daemon, `bootout` the service, copy the `.prev` over the plist and
`bootstrap` it. On Linux the unit's copy is
`/etc/systemd/system/factory-gateway.service.prev`: copy it over the unit, then `daemon-reload`
and `restart`. A replaced key has no copy. The first update from an install before releases
moves the old `app` aside as `app.legacy` and removes it once the new release answers; until
then, going back is
`sudo rm /Library/FactoryGateway/app && sudo mv /Library/FactoryGateway/app.legacy /Library/FactoryGateway/app`,
then the same start.

The launch daemon and the unit in the repository name no address. The host's is in
`etc/listen`; if it changes, edit that file as root and run an update that stages the launch
daemon (or the unit). An edited copy of the installed plist is replaced by the next
update that stages it, and `reconfigure.sh` refuses to restart one that no longer binds what
`etc/listen` says.

An install from before `etc/listen` has the address in its installed plist only. Write the file
from it once, then update as usual:

```bash
PLIST=/Library/LaunchDaemons/dev.lushly.factory-gateway.plist
ADDRESS=$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments' "$PLIST" | grep -A1 -- '--address' | tail -1 | tr -d ' ')
PORT=$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments' "$PLIST" | grep -A1 -- '--port' | tail -1 | tr -d ' ')
echo "address '$ADDRESS', port '$PORT'"
[ -n "$ADDRESS" ] && [ -n "$PORT" ] &&
  printf '%s %s\n' "$ADDRESS" "$PORT" | sudo tee /Library/FactoryGateway/etc/listen >/dev/null &&
  sudo chmod 0644 /Library/FactoryGateway/etc/listen &&
  sudo chmod -N /Library/FactoryGateway/etc/listen &&
  sudo cat /Library/FactoryGateway/etc/listen
```

It prints what it read and writes nothing when either is empty.

`reconfigure.sh` needs a release from after `etc/listen`, so this update comes before the next
configuration change. A Linux install has had `etc/listen` from its first run.

## Install from nothing

1. **The App.** In the organization's settings, create a GitHub App with no webhook and these
   repository permissions: commit statuses and metadata read; actions, actions variables, checks,
   contents, issues, pull requests and workflows read and write. Install it on the repositories the
   gateway serves only. Note the App ID and the installation ID (the number at the end of the
   installation's settings URL).
   *(Upgrading an existing installation: add **Commit statuses: read** and upgrade **Actions** to
   **Read and write** under Repository permissions and accept the permission update on the
   installation so `pr-merge` with `enqueue_only` can read legacy commit statuses and `/lane`
   `workflow-rerun` can re-run cancelled PR workflows on open bot PRs; without them, the gateway
   surfaces `GITHUB_REFUSED` naming the missing permission.)*
2. **The key.** On the App's settings page, under Credentials, then Key pairs, generate a
   private key. GitHub downloads a `.pem` file. It never goes into chat, a pull request or a
   repository: an agent that installs the gateway takes it through its harness's secret prompt.
3. **Stage** with the first block of [Update the code](#update-the-code).
4. **The configuration.** Copy [the example](factory-gateway/gateway.example.json) to
   `"$STAGE/gateway.json"` and fill in the owner, his commit addresses and the App's two IDs.
   Keep `trustedAuthors` for each repository that has a trusted-author list: without it,
   `issue-claim` and `issue-label` apply no author rule there. An existing installation adds it
   to its `gateway.json` by hand.
   `git log --format=%ae | sort -u` in each repository lists every author's address: keep only
   the owner's own.
5. **The address.** The service binds one address, the host's on the tailnet
   (`tailscale ip -4`, or the Tailscale app), and a port (8787 unless something else holds it).
   Write them as root, in one line, to a file only root can write. On macOS:

   ```bash
   sudo mkdir -p /Library/FactoryGateway/etc
   printf '%s 8787\n' "$(tailscale ip -4)" | sudo tee /Library/FactoryGateway/etc/listen >/dev/null
   sudo chmod 0644 /Library/FactoryGateway/etc/listen
   sudo chmod -N /Library/FactoryGateway/etc/listen
   ```

   On Linux:

   ```bash
   sudo install -d -m 0755 /etc/factory-gateway
   printf '%s 8787\n' "$(tailscale ip -4)" | sudo tee /etc/factory-gateway/listen >/dev/null
   sudo chmod 0644 /etc/factory-gateway/listen
   sudo setfacl -b /etc/factory-gateway/listen
   ```

   The install refuses to go on without it. The staged plist and unit carry placeholders, never
   the address.
6. **Install** once, from the same staging directory, with the key file as the second argument:

   ```bash
   sudo bash "$STAGE/install.sh" "$STAGE" ~/Downloads/<the key>.pem         # macOS
   sudo bash "$STAGE/install-linux.sh" "$STAGE" ~/Downloads/<the key>.pem   # Linux
   ```

   The script creates the account, builds the code, checks the configuration, the key and
   the service definition, then installs them
   and starts the service. Its first start fetches each repository's history before it
   answers. It refuses
   to go on if another account holds the service's ID or sits in its group. Delete the
   downloaded key afterwards, then issue the owner's token from your own terminal with
   `token owner --issue` ([Callers and tokens](#callers-and-tokens)).

## Replace the App's key

Generate a second key under Credentials, then Key pairs (an App may hold several). Stage as in
[Update the code](#update-the-code), run `install.sh` (`install-linux.sh` on Linux) with the new
file as its second argument,
and confirm `gateway-status` answers with a fresh `ages.appKey`. Then
delete the old key on the same page and the downloaded file. Do the same at once if the key may
have left the host: the old key works until GitHub deletes it.

## Move the gateway to the Linux host

The owner's step: it moves the gateway's data and needs the App's key on the new host. Claims
cannot be lost on the way: GitHub holds them and the gateway rebuilds them from its claim
comments on every read ([scenario 10](../features/active/factory-gateway/scenarios/10-restart-without-losing-a-claim.scenario.yaml)).
The data directory carries the rest (`state.json` with uploads, review records, lanes and
verifications; the journal; `tokens.json`; the mirrors, with the commits of uploads not yet
pushed), so callers keep their tokens and the journal continues where it stopped. Callers see
`GATEWAY_UNAVAILABLE` from the Mac's stop to the Linux start, a few minutes. Pick a time when
the lane is idle and no session is pushing.

`<linux host>` and `<mac>` below are the two machines' SSH names on the tailnet; run each block
on the machine its heading names, from an AFD checkout where it stages.

**Before the cut-over (the Mac keeps serving)**

1. **Linux host: the address.** With Tailscale up, write `/etc/factory-gateway/listen` as in
   [Install from nothing](#install-from-nothing), step 5 (Linux).
2. **Mac: the configuration**, which holds no secret, to the Linux host:

   ```bash
   sudo cat /Library/FactoryGateway/etc/gateway.json | ssh <linux host> 'umask 077; cat > ~/gateway.json'
   ```

3. **The key.** Generate a second key for the App (Credentials, then Key pairs) and put the
   download on the Linux host only, so no key the running gateway uses leaves the Mac; the Mac's
   key is deleted at the end. Moving the Mac's key instead also works, over SSH and never
   printed: `sudo cat /Library/FactoryGateway/etc/app.pem | ssh <linux host> 'umask 077; cat > ~/app.pem'`;
   then replace it afterwards ([Replace the App's key](#replace-the-apps-key)), since it has
   left its host.
4. **Linux host: install.** Stage as in [Update the code](#update-the-code) (the Linux lines),
   with the configuration, then install with the key:

   ```bash
   cp ~/gateway.json "$STAGE/gateway.json"
   sudo bash "$STAGE/install-linux.sh" "$STAGE" ~/<the key>.pem
   ```

   It starts a second gateway with empty data, which fetches the mirrors from GitHub and
   answers. Issue it an owner token from your own terminal (`token owner --issue`,
   [Callers and tokens](#callers-and-tokens)), then [check it](#check-it) on the Linux host
   with that token and
   `FACTORY_GATEWAY_URL` set to the Linux address: `gateway-status` as
   `lushly-factory-gateway[bot]` proves the key, the App, the unit and the address. No caller
   knows that address or holds a token for it yet. Delete the downloaded key, then keep the new
   gateway off until the cut-over, at boot too: `sudo systemctl disable --now factory-gateway`.
5. **Mac: what to compare.** With the owner's token and the Mac's address, save
   `factory-gateway call claim-list --args '{"repo":"lushly-dev/afd"}'` and the same for
   `lushly-dev/lushly`.

**The cut-over**

6. **Mac: stop the gateway for good.** `bootout` stops it until the next boot; moving the plist
   out of `/Library/LaunchDaemons` keeps a restart of the Mac from starting a second gateway:

   ```bash
   sudo launchctl bootout system/dev.lushly.factory-gateway
   sudo mv /Library/LaunchDaemons/dev.lushly.factory-gateway.plist /Library/FactoryGateway/dev.lushly.factory-gateway.plist.off
   ```

7. **Mac: the data, to the Linux host**, without macOS's extended attributes:

   ```bash
   sudo tar --no-mac-metadata --no-xattrs -C /Library/FactoryGateway/data -cf - . |
     ssh <linux host> 'umask 077; cat > ~/factory-gateway-data.tar'
   ```

8. **Linux host: take the data**, with the script from `main` (step 4's staging directory may
   be gone by now):

   ```bash
   IMPORT=$(mktemp -d)
   git fetch origin
   git show origin/main:docs/operations/factory-gateway/import-data-linux.sh > "$IMPORT/import-data-linux.sh"
   sudo bash "$IMPORT/import-data-linux.sh" ~/factory-gateway-data.tar
   ```

   It refuses an archive with a member outside the directory, any link or a device, or whose
   `tokens.json` is not a store of tokens the gateway reads, before anything changes. Each
   mirror is made again in a new bare repository from the archive's objects, refs and `HEAD`
   alone, so none of the Mac's git configuration (`core.ignorecase` among it), hooks or
   alternates comes with it. Then it stops the service, keeps this host's data as
   `/var/lib/factory-gateway.before-import-<time>`, moves the new data into place owned by
   `factorygw`, and enables and starts the service. The Mac's owner token opens the imported
   data, so none is issued and no file is written. The token you issued in step 4 opened only
   the data the import replaced: delete it from your password manager, and keep the Mac's,
   which opens the gateway now. Run it on the Linux host's `/opt/factory-gateway` release from
   this change on: an older one has no `token owner`, which the script refuses before it
   changes anything.
9. **Linux host: check it**, then run step 5's `claim-list` calls against the Linux address:
   they list the same claims. `gateway-audit` shows the Mac's writes before the move.
10. **Repoint the callers.** Every place in
    [Where callers keep the address](#where-callers-keep-the-address) that names the Mac's
    address gets the Linux one: shell profiles, `launchctl setenv` and Windows user variables on
    each machine, the file the lane's unit names in `EnvironmentFile=` on the Linux host (then
    `sudo systemctl restart afd-lane` while it is idle), Lushly's merge lane's `gateway.url`
    dial, GUI apps' environments and the owner's private operations repository. Tokens do not
    change. Run `factory-gateway mcp --check` on each machine.
11. **Afterwards.** Once the Linux gateway has served for a few days, delete the Mac's key on
    the App's page (or replace the moved key, step 3), remove
    `~/factory-gateway-data.tar` and `~/gateway.json` on the Linux host and
    `/var/lib/factory-gateway.before-import-*`, and remove the Mac's install
    ([Remove it](#remove-it), macOS; keep `~/.config/factory-gateway` if that Mac still calls
    the gateway).

**Going back.** Before step 10, nothing but the minutes on Linux is lost: `sudo systemctl
disable --now factory-gateway` on the Linux host, so that a restart of it does not start a
second gateway, then on the Mac move the plist back to `/Library/LaunchDaemons` and
`sudo launchctl bootstrap system` it. After step 10, bring the Linux data back the same way
first, so the writes made there are kept: disable and stop the Linux service,
`sudo tar -C /var/lib/factory-gateway -cf - . | ssh <mac> 'umask 077; cat > ~/factory-gateway-data.tar'`,
then on the Mac move `/Library/FactoryGateway/data` aside, unpack the archive into a new
`data`, `sudo chown -R _factorygw:_factorygw` it and `chmod 700` it, start the daemon and
repoint the callers back.

## Restart and boot

```bash
sudo launchctl kickstart -k system/dev.lushly.factory-gateway   # macOS
sudo systemctl restart factory-gateway                          # Linux
```

The daemon is set to start at boot, and launchd starts it again after any exit, at most once
every 30 seconds. It binds the tailnet address, which exists only once Tailscale is up: started
before that, it exits and launchd tries again. If Tailscale on the host starts only when someone
logs in, the gateway answers only after that.

On Linux the unit is enabled for `multi-user.target`, starts after `tailscaled.service` and
`network-online.target`, and has `Restart=always` with `RestartSec=30` and no start limit, so it
comes back after any exit, 30 seconds later, without end; `tailscaled` starts at boot without a
login. `sudo systemctl stop factory-gateway` stops it until the next start or boot; `disable`
as well keeps it off at boot. The unit runs sandboxed: it may write only
`/var/lib/factory-gateway`, sees no home directory, a private `/tmp` and no devices, cannot gain
privileges or capabilities, and makes only the system calls `@system-service` names
(`systemd-analyze security factory-gateway` scores it). After a restart of the host, run
[Check it](#check-it) from another machine; the [status](../features/active/factory-gateway/STATUS.md)
says whether a restart has been tried yet.

Another service may hold port 8787 on the loopback address (an Umbel server does on the gateway host);
the gateway binds only the tailnet address, so the two do not meet.

## Merges and credit

Work that reaches `main` is credited to the owner: the gateway refuses a push whose commits he
did not author, and how it merges decides who authors the commit on `main`.

- **`rebase` keeps the owner as author.** GitHub lands the pull request's commits as they are.
  Merged directly (Lushly), the bot is only the committer, the commits are unsigned and their
  subjects carry no pull request number. Queued by the App in AFD, the same holds: the bot
  commits the queue's rebase, unsigned, and the subject stays as it was written
  ([#1809](https://github.com/lushly-dev/afd/issues/1809)). A pull
  request should hold one commit: every commit of the branch lands.
- **`squash` by the App credits the bot**, with no line for the owner. Do not merge work the
  owner should be credited for that way.
- A repository must allow the method (its settings, and any ruleset on `main`), or `pr-merge`
  answers `MERGE_METHOD_NOT_ALLOWED`.
- Where `main` merges through a merge queue, the queue merges by its own method, whatever
  `mergeMethods` says, though GitHub still refuses a `mergeMethods` value the repository does
  not allow. AFD's queue rebases and AFD allows nothing else
  ([#1809](https://github.com/lushly-dev/afd/issues/1809)), so `mergeMethods` must say `rebase`
  for AFD: with another value, `pr-merge` is refused when it would set auto-merge on a pull
  request whose check is still running.

## Lane heartbeat and interactive session hand-offs

### Reporting AFD's lane health (`lane-heartbeat`)

AFD's lane loop reports `lane-heartbeat` on the gateway's `/heartbeat` route (never reusing the
`/lane` token) on startup, roughly every 60 seconds (or immediately when queue depth or last merge
time changes), and with `running: false` on clean shutdown. Heartbeat failures or an unconfigured
token never pause or stop the lane loop.

1. Issue a host-bound heartbeat token on the gateway host only after the updated lane code is
   installed and restarted cleanly:
   `token issue --route heartbeat --kind service --actor lane-heartbeat@<host>`.
2. Place the single-line token in a mode `0600` regular file at
   `~/.config/factory-gateway/heartbeat.token` (or point `FACTORY_GATEWAY_HEARTBEAT_TOKEN_FILE` at
   it) alongside `FACTORY_GATEWAY_URL`. If the token actor's `<host>` differs from the machine
   alias, set `FACTORY_GATEWAY_HEARTBEAT_HOST=<host>`.
3. Confirm in `lane.log` (`heartbeat: reporting to the gateway`) and via `gateway-status`
   (`running: true`, `stale: false`, `queued`, `lastMergeAt`).

### Handing off from an interactive session (`/session`)

Since the owner's decision of 2026-12-06, interactive sessions in AFD land their own pull
requests through GitHub's merge queue (`prepare-pr` full mode) instead of this hand-off. Use it
only for a Loam OS test branch that must validate in a lane machine, or when the owner asks.

Interactive sessions do not register a fleet cell and never write to `main` directly: GitHub's
merge queue remains the only writer to `main`.

1. Commit with the owner as author, complete review and record it for `HEAD` with
   `factory-cell call review-record` (`"session": true`; `prepare-pr` lane mode's step 2), and
   write the pull request body file inside the worktree.
2. Hand the branch to the lane on the `/session` route using `lane_handoff(worktree, title=...,
   body_file=..., session=True, issues=...)` (or `lane_enqueue(..., session=True)` when already on
   the lane host; if `issues` is omitted, standalone `Closes #N` lines in `body_file` are inferred
   automatically). The `/session` token pushes the head to `refs/factory/queue/<branch>` via
   `branch-push` and publishes the inbox request to `refs/factory/inbox/<id>` via `ref-publish`.
3. The lane ingests the inbox entry as an unseated session entry (`session: true`, not counted
   toward `cells.max`), validates it, folds/rebases with owner authorship, pushes the branch and
   opens/updates the pull request, and calls `pr-merge` with `enqueue_only=True` into GitHub's
   merge queue.
4. Watch progress with `lane_handoff_status` / `lane_handoff_watch`. Until the lane publishes
   its status, the hand-off answers `state: "sent"` with no position, `lane_handoff_status`
   answers `statusPublished: false`, and the watch waits. If ejected, fetch the lane's
   copy and redacted attempt log with `lane_handoff_sync`, fix, re-review, and call
   `lane_handoff(..., session=True)` again.

## Security-auditor check (`factory/security-review`)

For repositories in `securityReviewRepos` (default `lushly-dev/lushly`, [#4981](https://github.com/lushly-dev/afd/issues/4981)),
the gateway publishes a separate GitHub check run named `factory/security-review` from the gateway
App (`lushly-factory-gateway`, observed App ID `5777732`) on exact pushed `refs/heads/<branch>`
pull request heads while keeping `factory/review` unchanged:

- **Authorization rule:** `success` requires a valid passing review for the exact repository and
  branch with writer protections intact (`#4365`; when `writers.required` is on, a branch-bound
  writer token is required) and **exactly one** explicit passing `lushly-security-auditor` lane
  under the existing lane-name normalization and duplicate rules. The lane is never inferred from
  free-text summaries, ordinary commit statuses, another App, a sibling pull request or a
  merge-group SHA.
- **Provenance limits of caller-reported lanes:** The gateway enforces route authentication,
  branch-bound writer tokens (`#4365`), exact repository/branch matching, and lane-name/duplicate
  rules, while the lane verdict payload itself is caller-reported by the recording cell or session.
  Keeping `writers.required` enabled and isolating the recording credential are therefore required
  complementary controls.
- **Direct-first & clean-merge carry only:** The gateway prefers a direct review record for
  `(repo, head)`. Without one, it carries only across proven clean merges of `main`
  (`mirror_merged_from`), publishing on the resulting head and retaining the reviewed `sourceHead`
  for reconciliation. It stops at the nearest controlling record for the branch so an older pass
  never overrides a newer failing or incomplete review, refuses ambiguous or unverifiable
  provenance, and does not carry across rebases or hand-edited merges.
- **Ordinary work unaffected:** Pull requests whose controlling review has no
  `lushly-security-auditor` lane and no prior `factory/security-review` check receive no
  `factory/security-review` check run. A missing check never proves review.
- **Reconciliation without another push:** Replacing a review via `review-record` persists a
  durable reconciliation request (`securityReviewReconcileQueue`) atomically alongside the review
  record in `state.json`, then stages the direct head and every tracked carried head referencing it
  (or controlled by the branch) in one atomic write (excluding `refs/heads/gh-readonly-queue/`
  merge-group refs), revoking prior green checks to `failure` when the controlling record fails,
  loses `lushly-security-auditor`, or fails branch/writer checks, and restoring `success` when a
  valid pass is recorded again. Each staged head carries a monotonic generation
  (`external_id: factory/security-review:<branch>:<gen>`) and `pending: true` before calling
  GitHub, so crashes before staging, overlapping/out-of-order writes, and partial API errors
  recover cleanly on startup, and `pr-merge` refuses admission (`SECURITY_REVIEW_NOT_PASSED`) while
  any revocation or refresh is pending, when a sibling PR shares one SHA with another branch's
  review, or when an explicit security review lacks a completed authoritative check run.
- **Trusted consumer contract & freshness requirement:** Lushly's consuming workflow checks each
  affected pull request independently on its exact pushed head SHA and branch, filters check runs
  strictly to `name == "factory/security-review"` from `lushly-factory-gateway` (App ID `5777732`),
  requires parseable `factory/security-review:<branch>:<gen>` provenance on every authoritative
  run, matches the PR branch and fresh gateway generation (`gateway_state` / `expected_generation`),
  requires the latest authoritative run to be `completed` and `success`, and fails closed on
  missing, pending, stale, branch-mismatched, conflicting or unreadable evidence
  (`evaluate_security_review_checks`). Because a transient GitHub API outage during a revocation
  leaves the prior green check visible on GitHub until the gateway's pending refresh completes,
  consumers enforcing admission outside gateway `pr-merge` must also require fresh gateway state
  after any gateway/GitHub outage (or gate admission through the gateway's authoritative state /
  `pr-merge`).
- **Staged rollout (keep existing controls intact at every step):**
  1. **Deploy through IT under separate authority:** update the gateway from `origin/main` using
     [Update the code](#update-the-code); no ruleset or permission change yet.
  2. **Observe live evidence on Lushly PRs:** confirm ordinary PRs stay without
     `factory/security-review`, direct security-reviewed PRs publish green with App ID `5777732`,
     clean-merge carried PR heads publish green naming their source SHA, and record replacement
     without a push revokes both direct and carried heads to `failure`.
  3. **Verify the Lushly consumer:** run Lushly's consuming workflow against direct, carried,
     revoked, missing, pending and conflicting cases and confirm fail-closed behavior.
  4. **Operator activation:** only after observation and consumer verification succeed may the
     operator enable any organization ruleset or enforcement gate under separate authority.

## When something is wrong

| What you see | Likely cause | What to do |
|---|---|---|
| `GATEWAY_UNAVAILABLE` with `details.reason: "maintenance"` | An update holds writes ([Writes held through a Linux update](#writes-held-through-a-linux-update)); nothing was written | Keep the work and repeat the same call later. If the hold outlasts the update, [recover it](#recover-a-held-update) |
| `install-linux.sh` reports an earlier hold or a linked hold file | A link can be dangling even while writes are accepted | Preserve it for IT. First [rule out a release without holds](#first-linux-upgrade-from-a-release-without-holds). Only an ordinary update with a verified hold can use [held recovery](#recover-a-held-update) |
| `GATEWAY_UNAVAILABLE`, or the connection is refused | The daemon is down, or Tailscale is, on either machine | `launchctl print` and the log on the gateway host (`systemctl status factory-gateway` and `journalctl -u factory-gateway` on Linux); the Tailscale app, or `tailscale status`, on both |
| `UNAUTHORIZED` (HTTP 401) | No token, or one that was revoked or never issued here | Check the token file; issue a new token |
| `lane-host-probe` lists "the owner token off disk (`~/.config/factory-gateway/owner.token` holds one)" | An install or import from before [#4175](https://github.com/lushly-dev/afd/issues/4175) wrote the owner's token there, or someone saved it there | Save the token in your password manager, delete each file it names, then probe again. If an agent may have read the file, [rotate the token](#callers-and-tokens) |
| `FORBIDDEN`: "This token opens /cell, not /lane" | A token used on another route | Use the token's own route, or issue one for the route |
| `FORBIDDEN`: "Only the owner adds or removes status:parked" | `issue-label` or `issue-create` asked to add or remove `status:parked` on a route other than `owner`. The label is the owner's hold on an issue: no work and no questions until the owner unparks it (#4773) | Leave the label as it is and name the issue for the owner |
| `FORBIDDEN`: "Only the owner adds intake:accepted" | `issue-label` or `issue-create` asked to add `intake:accepted` on a route other than `owner`. The label is the owner's acceptance of an issue from an account outside `scripts/policy/trusted-authors.json`, without which intake holds the issue back ([outside trust](../features/complete/outside-trust/outside-trust.proposal.md)) | Defer the issue with `needs:decision`, assigned to the owner; the owner adds the label if they accept it. Removing it is allowed on any route |
| `NOT_DISPATCHABLE` on `issue-claim`: "parked by the owner" | The issue carries `status:parked`, a renewal of a claim the owner parked under included | Leave it until the owner removes the label; release the claim, which keeps `status:parked` |
| `NOT_DISPATCHABLE` on `issue-claim` or `issue-label` | The issue is from an account off the repository's trusted-author list (`trustedAuthors`) and the owner has not accepted it, accepted it before its last title or body edit, or someone other than the owner or the App added `intake:accepted` last. `issue-label` refuses this only when it adds `status:planned` or `status:in-progress`. `details.trustedAuthors.problem` says when the list itself could not be used: missing from the default branch, not a file, over 1 MB, not UTF-8 or misshapen | Defer the issue with `needs:decision`, assigned to the owner, and claim another; the owner adds the label again after reading the issue |
| `GITHUB_UNAVAILABLE` | GitHub did not answer, or one of the App's rate limits is spent | Retry when the answer says `retryable`; an `issue-create` or `issue-comment` without a `dedupe_key` says not to, because GitHub may have made it, so look for it first. `gateway-status` shows both GitHub's REST (`rateLimit`) and GraphQL (`rateLimit.graphql`) budgets and when each resets |
| `GITHUB_REFUSED` | GitHub refused the write; the message is GitHub's own | Fix what it names: a permission the App lacks, a rule on the branch |
| `gateway-status` shows a lane with `running: false` | With `stale: true`, the lane's loop stopped, hangs, or cannot reach the gateway; `reportedAt` is its last report (`null`: it never reported). With `stale: false`, the lane reported itself stopped | Check the lane on the host it names (its own status command there) and start it again |
| A lane in `gateway-status` carries `otherHosts` | Another host's recent report for the same repository also says running: two lanes may both be merging | Stop the lane that should not run, on the host `host` or `otherHosts` names |
| `CLAIM_UNCERTAIN` on an ordinary claim, still there when its own caller repeats it | GitHub lost the answer to a claim comment, and probably the comment | [Recover the claim](#recovering-a-claim-github-never-recorded). Do not edit `state.json` |
| `VALIDATION_MISSING` from `pr-merge` | No passed `verification-record` for that exact head: none was made, the last one failed, or the branch was pushed again after its validation | Validate the head and record it, then merge. A record counts at once; the gateway keeps its own for a week, then reads the check run from GitHub |
| `MERGE_METHOD_NOT_ALLOWED` | `mergeMethods` names a method the repository does not allow | [Merges and credit](#merges-and-credit) |
| A pull request in the merge queue will fail every group built on it, and the foreman's `pr-merge` is `COMMAND_NOT_FOUND` | The foreman route has no `pr-merge`, by design | The foreman calls `pr-status` for the head, then `pr-dequeue {number, head}`, which only takes the pull request out of the queue (or turns its auto-merge off) and never merges or queues it ([#4047](https://github.com/lushly-dev/afd/issues/4047)). A gateway older than that change answers `COMMAND_NOT_FOUND` for `pr-dequeue` too until it is [updated](#update-the-code) |
| The daemon exits at once, again and again | A configuration it refuses, a key others can read, or the tailnet address is not up | The log names it. On Linux, an exit status of 218 to 245 is systemd refusing a sandbox setting before the gateway ran: `systemctl status` names it |
| `install-linux.sh`, `reconfigure-linux.sh` or `import-data-linux.sh` says "systemd would change factory-gateway.service with drop-ins" | A `factory-gateway.service.d` (from `systemctl edit`, say) can set another command, address or account than the unit the scripts check | Move what it sets into the tracked unit, through a pull request when it should hold for every host, then remove the drop-in and `sudo systemctl daemon-reload` |
| `install-linux.sh` refuses an existing `factorygw`: other groups, a password that is not locked, a home directory | The account was made by hand, or changed since | `sudo gpasswd -d factorygw <group>`, `sudo passwd -l factorygw` or `sudo usermod -d /nonexistent factorygw`, as the message names; or remove the account and let the install make it |
| An upload is `BUNDLE_INVALID` | The bundle needs commits the gateway's mirror lacks | The caller fetches `main` and bundles again (`git bundle create head.bundle origin/main..<branch>`), or bundles the whole branch |

A mirror holds a copy of GitHub and the commits of uploads not yet pushed. With the daemon
stopped, removing a repository's folder under `data/mirrors` makes the next start fetch it whole
again, which the first start did for both. Uploads waiting to be pushed go with it, though
their ids still read as valid for the hour: their callers upload again.

The journal in `data` records every write with the caller that asked for it. Read it through
the gateway (`gateway-audit` on the `owner` and `foreman` routes), not from the files.

## Remove it

On macOS:

```bash
sudo launchctl bootout system/dev.lushly.factory-gateway
sudo rm /Library/LaunchDaemons/dev.lushly.factory-gateway.plist
sudo rm -rf /Library/FactoryGateway          # the journal, state and tokens go with it
sudo dscl . -delete /Users/_factorygw
sudo dscl . -delete /Groups/_factorygw
rm -rf ~/.config/factory-gateway             # tokens issued beside the gateway
```

On Linux:

```bash
sudo systemctl disable --now factory-gateway
sudo rm -f /etc/systemd/system/factory-gateway.service /etc/systemd/system/factory-gateway.service.prev
sudo systemctl daemon-reload
sudo rm -rf /opt/factory-gateway /var/lib/factory-gateway /etc/factory-gateway
# An import's copies, and an interrupted one's staging: both hold tokens and mirrors.
sudo rm -rf /var/lib/factory-gateway.before-import-* /var/lib/factory-gateway.import.*
sudo userdel factorygw
! getent group factorygw >/dev/null || sudo groupdel factorygw
rm -f ~/.config/factory-gateway/owner.token*  # copies an older install left; keep the lane's tokens
```

Then delete the owner's token from your password manager, unless another gateway's data still
holds it (after [a move](#move-the-gateway-to-the-linux-host) the Mac's token opens the Linux
gateway: keep it). Delete the App's key under Credentials, then Key pairs, and uninstall the App
if nothing else uses it. Tokens copied to other machines open nothing once the gateway is gone; delete
them there too.
