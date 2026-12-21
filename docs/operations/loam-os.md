# Loam OS host: operator runbook

Operational guide for running the [Loam OS](../../endpoints/loam-os/README.md) host alongside the
software factory lane (`validate_in = "machine"`) and supporting cells that reproduce Linux-only
failures in machines of their own. For building, checking and pinning session images, Colima VM
setup, and installing or upgrading the `loam-os` service (`launchd` / `systemd`), see the
[session image runbook](loam-os-image.md). Design and milestone progress live in the
[proposal](../features/active/loam-os/loam-os.proposal.md), the
[M1 plan](../features/active/loam-os/m1.plan.md), and
[STATUS](../features/active/loam-os/STATUS.md).

## Architecture and boundaries

- **One host process, loopback only.** `loam-os --workspace ~/loam-os serve --http --bind 127.0.0.1:7420`
  holds an exclusive lock on `state/loamos/host.lock`, announces its bound address in
  `state/loamos/server.json`, and authenticates callers with `state/keys/http.token` (mode `0600`).
  Both `botcore-factory`'s `HttpLoamOsHost` and the `loam-os` CLI verify the lock, loopback
  announcement, and Umbel's pre-token HMAC-SHA256 loopback challenge on the same TCP socket before
  sending the bearer token.
- **No credentials inside machines.** Containers start with `--network none`, no capabilities,
  `--security-opt no-new-privileges`, `--ulimit core=0`, and `credentials: []`. Step egress runs
  exclusively through the host's proxy under each step's explicit network policy (`registries` or
  `none`, with `UV_OFFLINE=1` injected under `none`).
- **Required journal.** `machine-create` and `run-start` write a synced digest intent before
  acting (`journal.mode: required`). `machine-destroy`, `run-stop`, `run-settle`, and
  `host-recover` buffer when the journal is down and flush when it recovers. Logs, outputs, and
  refused step text never enter the journal or event log.

## Configuring the host and the factory lane

Start from [`endpoints/loam-os/examples/umbel.toml`](../../endpoints/loam-os/examples/umbel.toml)
(its uncommented `sizes.lane` defaults to a larger 16 GB machine; adjust sizes for your VM and
uncomment or add `sizes.cell` so cells can pass `size: "cell"` without `SIZE_UNKNOWN`).

### Host (`~/loam-os/umbel.toml`)

- **Sizes (`[plugins.loamos.config.sizes.*]`):** define both `lane` and `cell`. On the 16 GB
  Colima VM lane host, configure both so one full lane validation and one cell reproduction machine
  fit together without swapping (larger lane hosts may raise both sizes to match their VM or host
  memory):

```toml
[plugins.loamos.config.sizes.lane]
cpus = 6
memory_gb = 12
disk_gb = 60

[plugins.loamos.config.sizes.cell]
cpus = 2
memory_gb = 4
disk_gb = 30
```

- **Capacity (`[plugins.loamos.config.capacity]`):** set `machines` to at least `lane.slots + 1`
  (or the sum of `lane.slots` across every lane sharing the host, plus one seat for a cell).
  `lane-start` refuses with `HOST_CAPACITY_TOO_LOW` if `capacity.machines.max < lane.slots + 1`
  (or if `runtime.reachable` is `false`).
- **Measured slots:** in machine mode the lane sizes `suggestedSlots` from the lane size's
  `memory_gb` plus a 2 GB per-machine overhead allowance (lushly-dev/afd#4716), lowered to 1.25
  times the highest of the latest 10 usable host free-memory drops solo machine runs have shown,
  once one has (lushly-dev/afd#4761, #4804): `(min(host RAM, free memory at the last solo start)
  − host.minFreeGb) // max(12, min(memory_gb + 2, 1.25 × drop))`, capped at one slot per 4 cores.
  A run reads a drop only when it ran alone: no other lane validation or coverage, and, on a Linux
  host where the lane can see the runner's processes in its `/proc`, no GitHub Actions runner job
  (a `Runner.Worker` process, such as another repository's merge-queue final) at any sample during
  it; a slot-mode run beside a runner job measures nothing either. A drop above `memory_gb + 2` is
  not used, on the assumption, unmeasured since #4716, that a machine takes no more than its limit
  plus the 2 GB overhead; neither is one of zero or below the machine's own `peakAnonGb` (other
  work freed memory while it ran), nor a rerun's that carried the suites a full run passed. A higher drop raises the budget at once; a lower one lowers it only
  once the higher has aged out of the last 10 usable drops, and runs without a usable drop do not
  age them. The window counts runs, not workloads: ten light branches can age out a heavy one's
  drop. A larger `memory_gb` starts the drops over, and a smaller one drops those above its own
  allowance. The first machine run that passes replaces a reading slot mode left
  (`hostMeasurement.mode`). Each passed machine run's `validated` record carries `memoryLimitGb`
  and, when it ran alone, `hostMemoryDropGb`; `hostMeasurement.hostMemoryDrops` holds the usable
  drops, oldest first, and `hostMeasurement.hostMemoryDropGb` the highest of them. The formula budgets only the lane's slots: raise `host.minFreeGb` to
  cover the cell seat (`sizes.cell` memory) and anything else the host runs, such as another
  repository's lane.
- **Step timeout (`[plugins.loamos.config.steps]`):** keep `max_timeout_seconds = 21600` (6 hours)
  so cold `pnpm verify --all` runs on the lane host fit within the ceiling.
- **Policies (`[plugins.loamos.config.policies.*]`):** keep `none` (`hosts = []`) and `registries`
  (package registries only, never `github.com`).
- **Images (`[plugins.loamos.config.images.*]`):** pin `reference` by digest
  (`loam-os-session@sha256:...`) and keep `toolchain` (`node`, `pnpm`, `rust`) accurate —
  `lane-start` and branch pin checks compare `.nvmrc` and `package.json` (`packageManager`,
  `engines.node`) against `host-status`'s `images[].toolchain` (`rust-toolchain.toml` is not read
  by `TOOLCHAIN_MISMATCH` yet).
- **Repositories (`[plugins.loamos.config.repositories.<name>]`):** set `source` to the lane
  host's repository checkout (or bare mirror path) that shares git objects with cell worktrees
  when cells want to run local repair commits before queueing.

Validate configuration offline before starting or restarting the service:

```sh
loam-os --workspace ~/loam-os call workspace-doctor
```

### Checkpoints and disk space

On the Linux lane host, set these values in the host workspace's `umbel.toml` when the
Docker volumes live on the reflink-capable filesystem mounted at `/dev-work`.

```toml
[plugins.loamos.config.checkpoints]
keep = 3
path = "/dev-work"
```

When a Linux Docker host has no explicit path, the host asks
Docker for its data root. A root under `/dev-work` selects that mount automatically.
For other mounts, set `path` explicitly. Without a recognized mount or an explicit path,
the host keeps Docker's estimate and the doctor fails if checkpoint steps are configured.

Run `workspace-doctor` as the service user. It creates a private temporary directory at
`path`, tries `cp --reflink=always` there and cleans up. If the check fails, verify the
mount, write access and reflink support. The path selects the filesystem to measure.
It does not relocate Docker volumes. Compare `host-status`'s `capacity.usedGb` with
`df -B1 --output=used,avail /dev-work`. Docker adds up apparent volume sizes and counts
shared blocks repeatedly. For `HOST_FULL`, the smaller of available space and the
remaining configured disk budget determines whether a machine fits.

Use `checkpoint-list` for each repository. The hourly reaper runs `host-prune`, which
keeps the newest `keep` ready checkpoints per repository and any older ones still
referenced by live machines. After the last such machine is destroyed, the next prune
can reclaim the checkpoint. Preview with `host-prune {"dryRun":true}`. The
`expired.checkpoints` and `removed.checkpoints` counts refer to records. If cleanup
leaves a volume behind, it appears under `host-status`'s `unlisted.volumes` and the
next prune retries it as an orphan. Deleting a checkpoint or an orphaned machine or
checkpoint volume makes `freedGb` null because other volumes may share those blocks. Use `df`
to check actual space reclaimed.

### Factory adapter (`botcore.toml`)

Under `[plugins.factory]`, switch validation and coverage to Loam OS:

```toml
validate_in = "machine"
machine_repository = "afd"
machine_workspace = "~/loam-os"
machine_size = "lane"
machine_step_policies = { install = "registries", validate = "registries", coverage = "registries" }
machine_step_timeouts = { install = 1800, validate = 21600, coverage = 21600 }
machine_verify_record = ".git/afd-verify-record.json"
```

- Validate and coverage run under `registries`, as install does, the fallback M1 step 6 names. The
  install step fetches only pnpm's packages; `pnpm verify` then syncs the uv projects and fetches
  the Cargo crates, which a cold machine or a branch with a new Python or Rust dependency does not
  have, so under `none` such a validation fails for want of them. `registries` still refuses every
  other host, GitHub included.
- `machine_verify_record` must stay non-empty when `validate_in = "machine"`. Before pushing a
  validated commit with `--no-verify`, the lane checks both (1) the host-observed passing run's
  `state`, `head`, `tree`, `base`, and output file SHA-256 against the slot checkout, and (2)
  `verify_record_check` (default `node scripts/verify-record-check.mjs`), run from the clean
  `review` slot at `base` against `main`'s `acceptRecord`.
- Keep `scripts/verify-record-check.mjs` in `shared_paths` and `gate_paths` so a branch cannot
  silently weaken the external push gate.

## Health checks and live inspection

All routine inspection runs through the forwarding CLI (never open `state/` files by hand or
`docker exec` into a running machine):

```sh
# 1. Host health, runtime reachability, capacity, disk, unlisted objects and journal state
loam-os --workspace ~/loam-os call host-status

# 2. Active machines and their runs / memory usage
loam-os --workspace ~/loam-os call machine-list '{"state":"active"}'
loam-os --workspace ~/loam-os call machine-get '{"id":"<machine-id>"}'

# 3. Read-only process list and mount usage without entering the container (trust: content)
loam-os --workspace ~/loam-os call machine-inspect '{"id":"<machine-id>"}'

# 4. Run status and paged step logs (trust: content)
loam-os --workspace ~/loam-os call run-get '{"id":"<run-id>"}'
loam-os --workspace ~/loam-os call run-log '{"id":"<run-id>","step":"validate"}'

# 5. Audit who called what (agent:loopback, service:supervisor; service:reaper arrives in M1 step 8, #2920)
loam-os --workspace ~/loam-os call event-list '{"limit":50}'
```

Treat `machine-inspect`, `run-log`, and `run-get`'s `log.tail` (`trust: content`) as untrusted
output from branch code.

## Cell reproduction runs (M1)

When a branch is ejected from a `validate_in = "machine"` lane with a `machineRun` id for a
failure that does not reproduce on the host's own system, a cell may reproduce and verify its
repair through the `loam-os` CLI ([cell brief](../../.claude/skills/run-fleet/references/runbook.md#the-cell-brief)):

```sh
# 1. Read the lane's ejected run (commit, base, size, steps)
loam-os --workspace ~/loam-os call run-get '{"id":"<machineRun>"}'

# 2. Create one cell machine for the branch (use size "cell" on the 16 GB lane host)
loam-os --workspace ~/loam-os call machine-create \
  '{"repository":"afd","for":"<branch>","size":"cell","ttlMinutes":240}'

# 3. Start a short, focused run: each run starts in a fresh checkout with an empty work volume,
#    so always include `install` first, then the targeted failing test or suite (not a 5400 s
#    full verify, which would block the lane on POLICY_CONFLICT)
loam-os --workspace ~/loam-os call run-start \
  '{"machine":"<machine-id>","head":"<head>","base":"<base>","steps":[{"label":"install","args":["pnpm","install","--frozen-lockfile"],"timeoutSeconds":1800,"network":"registries"},{"label":"repro","args":["pnpm","-F","<pkg>","test","<file>"],"timeoutSeconds":600,"network":"none"}]}'

# 4. Wait for completion: run-wait clamps every call to 20 s (20000 ms) and returns
#    waitExpired: true while the run is still running — repeat run-wait (or poll run-get)
#    until waitExpired is false, then read the failing step log
loam-os --workspace ~/loam-os call run-wait '{"id":"<run-id>","timeoutMs":20000}'
loam-os --workspace ~/loam-os call run-log '{"id":"<run-id>","step":"repro"}'

# 5. After committing a repair (when the worktree shares objects with the host's source),
#    run the repaired head in the same machine (install + repro), then destroy it before lane-enqueue
loam-os --workspace ~/loam-os call machine-destroy \
  '{"id":"<machine-id>","reason":"Reproduced and repaired"}'
```

### M1 caller boundary and lane defenses

In M1 every local caller presents the same loopback bearer token (`agent:loopback`), so the host
cannot enforce per-caller scopes yet (scoped identities arrive in M3). Safety relies on three
layers:

1. **Cell brief limits:** one machine per cell, for its own branch only while that branch holds no
   lane seat, destroyed before `lane-enqueue`, never touching another machine or run.
2. **Lane defenses:** the lane keeps its own `machineId`, checks `machine-get`'s `machine.runs`
   before every rerun and replaces the machine if any foreign run executed in it, destroys any
   leftover cell machine (`created: false` or `ALREADY_EXISTS`) before validating, and requeues
   without counting an ejection if a run ends `cancelled` unexpectedly.
3. **Host policy guard and cleanup:** no machine holds credentials. Because `policy_guard` refuses
   overlapping runs on the same repository whenever any step's network policy differs (the lane's
   runs are `registries` on every step, so a cell's run with a step under `none`, as in the
   reproduction above, conflicts with a lane run in progress, returning retryable
   `POLICY_CONFLICT`), a cell's reproduction and the lane's validation are mutually exclusive on
   the same repository. The lane holds `POLICY_CONFLICT` for up to
   `min(30, lane.checkTimeoutMinutes)` minutes before pausing with `lane-error`, so cells must keep
   reproduction runs short, start them only while the lane is idle, and repair from the log if
   `run-start` returns `POLICY_CONFLICT`. Automatic TTL reaping of forgotten idle cell machines
   arrives in M1 step 8 (`#2920`); until then, operators destroy forgotten cell machines manually
   with `machine-destroy`.

## Incident playbooks

| Symptom | Check and action |
|---|---|
| `HOST_UNAVAILABLE` at `lane-start` or `SERVICE_UNAVAILABLE` from `loam-os` CLI | Check whether the service is running (`launchctl list dev.lushly.loam-os` on macOS, `systemctl --user status loam-os` on Linux) and read `~/loam-os/host.log`. Confirm `state/loamos/host.lock` and `state/loamos/server.json` exist. Start or restart the service ([service setup](loam-os-image.md#install-the-host-as-a-service)), confirm `host-status` answers, then `lane-resume` or `lane-start`. |
| `HOST_CAPACITY_TOO_LOW` at `lane-start` | Run `loam-os --workspace ~/loam-os call host-status` and check `runtime.reachable` first (`lane-start` also raises `HOST_CAPACITY_TOO_LOW` when `runtime.reachable` is `false`, so fix the container runtime before editing config). If `runtime.reachable` is `true`, raise `capacity.machines` in `umbel.toml` to at least `lane.slots + 1` (or lower `lane.slots`), restart the host, then `lane-start`. |
| `RUNTIME_UNAVAILABLE` or `host-status` shows `runtime.reachable: false` | Check the container engine (`colima status` / `docker info` on macOS, `podman info` or `docker info` on Linux). On the macOS lane host, check `COLIMA_HOME=/Volumes/Dev/colima` and `~/Library/Logs/dev.lushly.colima.log` for macOS external-volume consent ([Colima notes](loam-os-image.md#container-runtime-on-the-macos-lane-host)). Once reachable, the host runs `host-recover` automatically and the lane clears its hold. |
| `HOST_FULL` or `lane-error` past 30-minute hold | Run `loam-os --workspace ~/loam-os call host-status` and `loam-os --workspace ~/loam-os call machine-list '{"state":"active"}'`. If a forgotten cell machine holds a seat, destroy it with `loam-os --workspace ~/loam-os call machine-destroy '{"id":"<id>","reason":"operator cleanup","force":true}'`. If `capacity.machines.max < lane.slots + 1`, raise `capacity.machines` in `umbel.toml` (or lower `lane.slots`) and restart. |
| `lane-error` from `POLICY_CONFLICT` hold timeout | Runs of one repository whose steps' policies differ (a cell's `install: registries` + `repro: none` beside the lane's `registries` on every step) are mutually exclusive; the lane holds `POLICY_CONFLICT` for at most `min(30, lane.checkTimeoutMinutes)` minutes before pausing. Run `loam-os --workspace ~/loam-os call machine-list '{"state":"active"}'` and `loam-os --workspace ~/loam-os call machine-get '{"id":"<id>"}'` to find the overlapping cell run, wait for it or stop/destroy the cell machine (`run-stop` / `machine-destroy` with `force: true`), then `lane-resume`. |
| `host-disk-full` (`over-limit`, `limit: disk`, `fault: host`) | Check `loam-os --workspace ~/loam-os call host-status` (`capacity.usedGb`, `unlisted`) and `machine-list`. Destroy stale machines; remove unlisted leftovers once `host-prune` is available (M1 step 8, `#2920`), or prune dangling images outside active digests, then verify `fstrim` reclaimed VM disk space (`colima ssh -- df -h /var/lib/docker`) before calling `lane-resume`. |
| `JOURNAL_UNAVAILABLE` | Check disk space and file permissions on `~/loam-os/state/` and read `host-status` (`journal.writable`, `journal.pending`, `journal.dropped`). While down, `machine-create` and `run-start` fail closed while `machine-destroy` and `run-stop` still stop containers and buffer their journal entries. Free space / fix permissions so the journal flushes, then `lane-resume`. |
| Host restarted while runs were in flight | Check `host-status` (`host.restartedAt`) and `machine-list`. On Docker/Podman, runs in flight across a restart settle as `lost` (`host-restarted`) and containers left missing mark machines `broken` (the lane automatically requeues lost runs in fresh machines without counting an ejection). Destroy any lingering `broken` machines if not already replaced. |
| `TOOLCHAIN_MISMATCH` at `lane-start` or branch pin bump | Compare `host-status` (`images[].toolchain`) against `.nvmrc` and `package.json` (`packageManager`, `engines.node`; `rust-toolchain.toml` is not checked by `TOOLCHAIN_MISMATCH` yet). On a branch, an unsupported `.nvmrc` ejects as `node-missing` while a `package.json` pin mismatch ejects as `entry-invalid` with a `TOOLCHAIN_MISMATCH` detail. To upgrade pins on `main`, build, check, and pin a side-by-side image following [Move to a new image](loam-os-image.md#move-to-a-new-image), update `umbel.toml`, restart the host, then `lane-start` or `lane-resume`. |
| `lane-error` after repeated `HEAD_NOT_FOUND` or host-fault / checkout failures | The lane pauses on the 2nd failure (after 1 retry) for the same `(branch, queuedHead, base)` when the host's bare mirror (`state/loamos/mirrors/<repo>.git`) cannot fetch or check out the commit. Verify the repository `source` path in `umbel.toml` is readable, not corrupt, and contains the lane's refs, then `lane-resume`. |
| `lane-error` on `fault: network` | The lane pauses once per attempt when an allowed registry host was unreachable (the second on the same attempt ejects the branch). Check host internet connectivity, DNS, and whether a required registry domain changed; if transient, `lane-resume`. |
| `machine-held` event, or `rerun` `stop-unconfirmed` | A machine validation passed, but Loam OS did not confirm the run's final stop, so a process may outlive it and no output was copied (`run-get` shows `stopUnconfirmed: true`, outputs `not-collected`). With no verify record the lane cannot push it, so it validates the branch again in a new machine, counted as a host fault: a second for the same head and base pauses the lane. It also destroys the held machine, which Loam OS releases only once the container is shown gone. `machine-held` means that destroy could not confirm it, or the call failed, and the lane is paused with the branch requeued (not counted as a host fault), since Loam OS gives a branch one machine. Run `machine-inspect` on the event's `machineId`, then `machine-destroy` it. A destroy that still cannot confirm the container gone names whose container it is (`CONTAINER_UNOWNED`, `CONTAINER_FOREIGN`): remove it with the runtime and destroy again. Then `lane-resume` and `event-resolve` the event ([Held machines](../../endpoints/loam-os/README.md#clearing)). |
| Verify-record refusal before push | Lane-side refusals (`head`, `tree`, or `base` mismatch against the slot checkout, record over a day old, merge base moved, unclean slot, or unreadable record file) automatically requeue without counting an ejection. Branch-side refusals (`state != "passed"`, missing/omitted/SHA-256-mismatched verify-record output, or branch-side `acceptRecord` rejection) eject without pushing and never run the branch's `pre-push` hook on the lane host; inspect the run via `run-get` and `run-log`. |
