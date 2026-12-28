# Loam OS host

The host process of [Loam OS](../../docs/features/active/loam-os/loam-os.proposal.md). It makes a
Linux machine (a container) for one piece of work, runs that work inside it with no credential,
keeps the record outside it, and destroys it afterwards. Progress lives in the feature's
[STATUS.md](../../docs/features/active/loam-os/STATUS.md).

It is a binary of its own on Umbel's host library (`endpoints/umbel`). One compiled plugin,
`loamos`, owns the `host`, `machine`, `run` and `checkpoint` domains. The MCP server announces
itself as `loam-os` (Umbel D206), and the host is exempt from Umbel's principle 11 (Umbel D207).

## What it has

- `host-status`: the host, its container runtime (Docker or Podman, through their command
  line), its journal, its machines, and everything the operator configured: repositories, images
  by digest, sizes, network policies, capacity and retention. It refuses nothing: an unreachable
  runtime is `reachable: false`, and records it cannot read leave `capacity.machines.active` and
  the `unlisted` counts `null` with a `RECORDS_UNREADABLE` warning. The journal is Umbel's required
  mode (D208, D221, D224): `journal.mode` is `required`, and `writable`, `pending` and `dropped`
  are read live from Umbel's `JournalHealth` handle. `capacity.usedGb` is the runtime's whole
  data disk as `HOST_FULL` counts it ([Limits](#limits)), `null` with a `DISK_UNMEASURED` warning
  when the measure has not answered within its wait. When the host uses Docker's estimate, a kind of object that
  `system df` gives no size for (Docker 29.10 answers `-1B` for `Containers` while one runs) is
  read another way where the host can (`ps --all --size` for the containers' writable layers);
  one still unknown is left out, `usedGb` is then a lower bound, and `host-status` and
  `machine-create` warn `DISK_PARTIAL` naming it, while `HOST_FULL` still checks what was measured
  ([#4447](https://github.com/lushly-dev/afd/issues/4447)).
- The machine commands (M1 step 3), the run commands with their supervisor (M1 step 4), the
  limits the supervisor enforces (M1 step 5), each step's network through the host's proxy
  (M1 step 6), what a caller can see of a machine and of the host's record (M1 step 9,
  [Seeing](#seeing)), the rebuild after a restart (M1 step 7,
  [Restart and a journal that is down](#restart-and-a-journal-that-is-down)), and the reaper and
  `host-prune`, which clear what the host no longer needs (M1 step 8, [Clearing](#clearing)),
  below.
- Configuration checks in `workspace-doctor` (`plugins.config_checks`). These catch an image not
  pinned by digest, a repository naming an image or size that does not exist, disk too small for
  the most machines of the largest size, a default time to live over its maximum, a mount path
  that is not absolute or is used twice, a policy host that is not a lowercase host name, a secret
  pattern that is not a regular expression, and a runtime that does not answer (a warning).
  On Linux the doctor checks Docker's selected checkpoint directory by trying a required
  reflink in a private temporary directory. Podman uses an explicit path only for disk
  accounting. When checkpoint steps are configured for local Docker,
  the doctor requires an explicit path if it cannot identify the mount. A failed check
  returns `CHECKPOINT_STORAGE_UNAVAILABLE`.
- Each command's journal policy (`JOURNAL_POLICIES` in `src/lib.rs`): what starts something is
  `required` (`machine-create`, `run-start`, `checkpoint-create`), what stops or clears something `buffered`
  (`machine-destroy`, `run-stop`, `run-settle`, `host-prune`, and the supervisor's rebuild,
  `host-recover`), and reads `droppable` (`host-status`, `machine-get`, `machine-list`,
  `machine-inspect`, `run-get`, `run-wait`, `run-log`, `checkpoint-list`); a test fails when a command in the
  manifest has none. Every command is journaled in digest mode, keeping only the input keys
  `DIGEST_KEEP` lists ([Seeing](#seeing)). A
  required call's intent is written before its handler runs and keeps the input keys its
  manifest's digest mode keeps (Umbel D224), before anything is looked up, so what it keeps is
  the caller's to the letter, refused or not. It keeps only values of a fixed shape no caller can
  write words into: `machine-create` its `ttlMinutes`, `run-start` its `head` and `base` (40
  hexadecimal digits by the schema), and `checkpoint-create` no keys (`keep = []`, since `machine`
  is caller text). Not a branch (`for`, #3166), nor a name (`repository`,
  `image`, `size`) or a machine's id, whose shapes allow words and which the handler may refuse
  as unknown; the records keep them once a call succeeds. A test holds every required command's kept keys to that list
  (`REQUIRED_KEEP_ALLOWED`), and another pins the list itself. `install`
  builds the host the same way for the binary and the tests, and the host's own calls (the
  supervisor's and the reaper's, from M1 step 4) go through `call_as_service`, so each has a
  dispatch id (D221).
- The records of machines and runs (`src/records.rs`, below).
- The `Runtime` trait (`src/runtime.rs`): make and remove labelled containers and volumes, run a
  step and report its exit, kill a run's processes from outside, copy a file in and an output
  out, read usage and disk, measure a machine's disk and the runtime's data disk
  (`disk_usage`), read a machine's memory control group (`memory`), count and list its
  processes from outside (`process_count`, `processes`), and trim (`trim`). `src/runtime/measure.rs` holds the measures, for plain
  Docker and for Colima ([Limits](#limits)).
  `CliRuntime` drives the Docker or Podman command line with each value as an argument of its
  own, never through a shell, and is tested against stand-in scripts. That holds for a program;
  a `runtime.command` that is a Windows batch file runs under `cmd.exe`, which Rust escapes the
  arguments for. A machine's container gets no network ([Network](#network)), no capabilities (on Docker with an image that has the step wrapper, only `SETUID` and `SETGID`, [Restart](#restart-and-a-journal-that-is-down)), no new privileges, no
  core files, an init process that reaps orphans and 2 GB of shared memory for Chromium, and is
  never pulled: its image must be on the runtime already. Its idle first process is
  `/usr/bin/sleep` by its path, since a restart (every stop from outside) starts it again and the
  image puts directories the machine's user owns first on `PATH`. The `Source` trait
  (`src/source.rs`) is where a repository's commits come from, and `GitMirror` is the host's bare
  mirror of each repository that fills it.

There is no fake in `src/`: the fakes live in the test tree (`tests/it/support/fakes.rs`), so the
shipped binary has one runtime and one configuration schema. M2 step 2 (`#4874`) adds checkpoint
records, full `checkpoint_steps` and `[checkpoints]` configuration, `Runtime` XFS reflink
checkpoint methods (Docker only; Podman refuses as unsupported), and `checkpoint-list` (droppable,
reached through discovery). M2 step 3 (`#4875`) adds `checkpoint-create` (`JournalPolicy::Required`,
digest `keep = []`, reached through discovery): it enforces the full refusal table (including
host-read `base_branch_head`, exact `checkpointSteps` matching across every field with no extra
`env`, cold-machine only, no shared mount, and `CHECKPOINTS_UNSUPPORTED` on Podman), halts the
machine container without restarting (`Runtime::halt`) before copying volumes, returns
`created: false` idempotently on a repeat, reserves the machine (`checkpointing`) against
`run-start`, idle `machine-destroy`, reaper and concurrent creates through copy completion
(rolling back on copy failure and discarding on `machine-destroy --force`), and cleans up
interrupted `Creating` checkpoints, stale reservations and unsettled intents in `host-recover`.
M2 step 4 (`#4876`) adds `machine-create`'s `checkpoint` (`"current"` or a `c-…` id, validated
before allocating volumes: `CHECKPOINT_STALE`, `NOT_FOUND` for missing/creating/foreign-repository
checkpoints, `CHECKPOINTS_UNSUPPORTED` on Podman), retires the repository-shared `downloads` cache
volume and `POLICY_CONFLICT` (`src/policy_guard.rs` removed), makes every mount (`work`, `build`,
`downloads`) a private per-machine volume (`access: "private"`, removed by `machine-destroy`),
records `from { checkpoint, head }` on machines and runs, adds the warm first-run checkout path
(ancestor check via `Source::is_ancestor`, in-place fetch/clean/checkout keeping `.gitignore`d
outputs, cold fallback when incompatible and on any later run), sets `UV_CACHE_DIR` into
`/loam/downloads/uv`, subtracts per-mount checkpoint baselines in per-machine `size.diskGb`
accounting (now counting `downloads`), refuses runs on legacy shared-mount machines
(`MACHINE_NOT_READY`, `reason: "shared-mount"`), and prunes unmounted legacy cache volumes
([the M2 plan](../../docs/features/active/loam-os/m2.plan.md)).
M2 step 5 adds [checkpoint retention](#clearing) and [physical disk accounting](#limits).
See the [operator runbook](../../docs/operations/loam-os.md#checkpoints-and-disk-space)
for the checkpoint settings and the filesystem check.

M2 step 6 adds optional checkpoints to the Botcore machine lane. The lane starts cold by
default, even when the Docker host advertises `checkpointSteps`. Only an explicit
`machine_checkpoints = true` under `[plugins.factory]` in `botcore.toml` enables checkpoint
requests. This repository leaves the setting off.

When enabled, branches request `current` and fall back to a cold machine on `NOT_FOUND` or
`CHECKPOINT_STALE`. With configured steps, the lane builds the latest main head on a fresh
360-minute machine. Coverage and builds take turns on main. Validation can overlap a build
only after a solo build demonstrates enough free memory and the host has room for the
validation slots, the build and a cell. Disabling checkpoints still permits cleanup of a
machine left by an earlier build.

The plugin drives the runtime's command line with no `http` grant, and what a caller gives
reaches it only as arguments of their own, never through a shell (Umbel D226, the owner's
decision of 2026-11-28). The commands that change something on the runtime declare the `external`
effect, so `plugin-show` and the doctor show it.

## Machines

A machine is a container and three private volumes of its own (`work`, `build`, `downloads`) on the runtime, each labelled with the
machine's id and its workspace's ([Clearing](#clearing)), and the record the host keeps. `src/machines.rs` holds the four commands; every
input is a closed object, so an unknown field (a host path, an environment variable, a
privilege) is a `VALIDATION_ERROR`, and every refusal carries a suggestion.

- `machine-create` takes `repository`, `for` (the branch), and at most an `image`, a `size`, a
  `ttlMinutes` and a `checkpoint` (`"current"` or a `c-…` id, M2 step 4) from what the operator configured. It checks, in order: the repository
  (`REPOSITORY_NOT_ALLOWED`), the image (`IMAGE_UNKNOWN`, or `HOST_CONFIG_INVALID` for one not
  pinned by digest), the size (`SIZE_UNKNOWN`), the time to live against `ttl_minutes.max`
  (`VALIDATION_ERROR`), and any requested `checkpoint` before allocating volumes or replacing a broken machine (`CHECKPOINTS_UNSUPPORTED` on Podman, `NOT_FOUND` for missing/non-`Ready`/foreign-repository checkpoints, `CHECKPOINT_STALE` for mismatched image digests or `"current"` with only stale checkpoints); then the branch's machine. The same image, size and resolved checkpoint return it with
  `created: false` and no event, even on a full host; another image (or the same name on a new
  digest), size or checkpoint (including cold vs warm) is `ALREADY_EXISTS`, naming it in `details.machineId`; a `broken` one is
  destroyed and replaced. Then capacity: `HOST_FULL` (retryable) for the count of machines not
  destroyed, and for disk when `capacity.disk_gb` minus what the runtime's whole data disk holds
  (the host's objects, its images and everything else, [Limits](#limits)), or the disk's own free
  space when that is less, is under `min_free_disk_gb`. An unreachable runtime is
  `RUNTIME_UNAVAILABLE` (retryable). A create that fails part way removes what it made, and names
  anything it could not remove.
- The runtime's disk measures (`system df`) took 23.5 s cold on the Windows machine, and a compiled call's
  deadline is 25 s, past which the caller gets a non-retryable `OUTCOME_UNKNOWN`. So the host
  keeps its last measure (`src/disk.rs`): one under a minute old, taken since the host last made
  or removed anything, is used as it is; otherwise a new one starts on a thread of its own, and
  `machine-create` waits for it at most 8 s, outside the lock, then uses the last measure (marked
  `measureStale` in a refusal's details) or, with none yet, makes the machine with a
  `DISK_UNMEASURED` warning. A repeat is answered before any measure, and `machine-destroy` never
  takes one: its `freedGb` comes from the last measure, `null` with none.
- The container is made idle with the image by digest, the size's processors and memory, no
  network, no capabilities but the step wrapper's two (Docker, an image that has it) and no new privileges, as `CliRuntime` always makes one, under the
  operator's `machine.user` (the image's own when unset), with the volumes at the operator's
  `machine.mounts` paths (`/loam/work`, `/loam/build` and `/loam/downloads` by default, which
  the session image makes, owned by `agent`, so a new volume mounted there is the user's). Every
  mount (`work`, `build` and `downloads`) is a private per-machine volume (`access: "private"`,
  `loam-os-<machine>-<mount>`), either empty (cold) or reflink-cloned from a checkpoint (warm,
  recording `from { checkpoint, head }` and per-mount disk baselines). The pre-M2 repository-shared
  `downloads` cache volume (`loam-os-cache-<workspace id>-<repository>`) is retired: legacy
  machines still mounting it report `access: "shared"`, are refused by `run-start` and
  `checkpoint-create` (`MACHINE_NOT_READY`, `reason: "shared-mount"`), and once destroyed the old
  volume becomes unlisted and is removed by `host-prune`.
- `machine-get` returns the machine (`credentials: []`, `network.default: none`, its mounts,
  limits and expiry), its last ten runs and `runsTotal`, and once destroyed `destroyedBy` and
  `reason`. A machine not destroyed also has `processCount`, the processes running in it beside
  its own idle ones, counted from outside (`top`), `null` when the runtime does not answer; and
  `usage { diskGb, peakMemoryGb, peakAnonGb, oomKills }`, the disk at the supervisor's last
  measure, the most memory any run used, from the runs' records and, while the host runs, the
  supervisor's measures of a run in progress; all `null` before the first run. `peakMemoryGb` is
  the control group's `memory.peak`, which counts the page cache, so a run that reads and writes
  much reaches its whole `memoryGb`; `peakAnonGb` is the most a measure found it using that the
  kernel cannot give back (anonymous and shared memory and the kernel's own less its reclaimable
  slab, from `memory.stat`). Measures are samples, so it is a lower bound on what the run needed:
  a spike between two, such as the one the kernel stopped at the limit, is missed. `oomKills`
  counts the kernel's kills at the limit since the machine's container started. A record written
  with these fields cannot be read by a Loam OS host from before them (`RECORDS_UNREADABLE`), so
  a host is not rolled back past this change. A machine held for a stop the runtime did
  not confirm has `held: true` ([Clearing](#clearing)).
- `machine-list` filters by `repository`, `for` and `state` (`active` is every state but
  `destroyed`) and pages by id with `limit` and `cursor`.
- `machine-destroy` removes the container and all three of the machine's private volumes
  (`work`, `build`, `downloads`; skipping any legacy `loam-os-cache-*` volume on pre-step-4
  records so `host-prune` removes it once unmounted), keeps the records, and says what it removed
  and freed (subtracting checkpoint baselines for warm machines). It then trims the runtime's data disk on
  a thread of its own ([Limits](#limits)), so the destroy does not wait for it. Again, it changes
  nothing
  (`changed: false`, no event). A machine with a run active is `RUN_ACTIVE` unless `force` is
  true, which cancels the run's record; a held machine with no run active needs no `force`.
- Records that cannot be read or written are `RECORDS_UNREADABLE` and `RECORDS_UNWRITABLE`, both
  retryable, and a repeat finishes the work: a destroy removes the runtime's objects, then ends
  the runs it cut short, and only then records the machine destroyed. An id no record can have
  is `NOT_FOUND`. A make or a destroy holds the plugin's lock, so two calls never take one seat
  or make two machines for one branch.
- A host that stops between making a machine on the runtime and writing its record leaves a
  labelled container and volumes no record names. `host-status` counts them as unlisted, and the
  next start's rebuild ties them to the journal's unsettled `machine-create` intent and removes
  them ([Restart](#restart-and-a-journal-that-is-down)); `host-prune` removes any other
  ([Clearing](#clearing)).
- On a cold create, each private volume is made with `volume create` (Podman gets `--ignore`,
  untried on a Podman host) and verified to carry this call's `made-by` label before starting the
  container. On a warm create, `Runtime::clone_checkpoint` populates the three private volumes
  from the checkpoint's volumes via XFS reflinks (`cp -a --reflink=always`).

Over MCP, the first-class tools are the proposal's eight (`host-status`, `machine-create`,
`machine-get`, `machine-destroy`, `run-start`, `run-get`, `run-wait` and `run-stop`), and
`machine-list`, `machine-inspect`, `run-log` and `host-prune` are reached through discovery. MCP's cap is eight first-class tools
and Umbel puts `workspace-show` and `event-list` first, so the eight need the operator's
`mcp.first_class_tools`, which the example sets; without it `run-wait` and `run-stop` are left
to discovery (Umbel D31, D45). `workspace-doctor` then warns: Umbel's `plugins.first_class`
check names the two suggestions the cap dropped and says to set the list. A test pins the
warning, and pins the pass with the example's list
([#4276](https://github.com/lushly-dev/afd/issues/4276)). The manifest's
`instructions` paragraph (Umbel D211) gives the order of calls, that every step names its
network policy, which run states are final and that `for` is a branch.

## Runs

`src/runs.rs` holds the run commands and `src/supervisor.rs` the supervisor that works each run.
A run is a record (`state/loamos/records/runs/<id>.json`), a log
(`state/loamos/logs/<id>.log`) and its outputs (`state/loamos/outputs/<id>/<name>`).

- `run-start` takes a machine (an id's shape), a full SHA-1 `head`, at most a full SHA-1 `base`
  (the mirror and the checkout use Git's default object format, so a SHA-256 repository is not
  offered), the steps (each a label of its own, an argument list, a network policy, at most a
  timeout, environment and a pass line) and at most sixteen outputs (a name and a path). The keys
  its journal intent keeps are held to those shapes by the schema, which Umbel checks before the
  intent is written, so no credential can be kept there. It checks, in order: every string against
  the operator's `secret_patterns` (`SECRET_IN_INPUT`, before anything else, naming where the
  match was and never its value); the machine (`NOT_FOUND`, `MACHINE_NOT_READY` for one destroyed
  or broken, `RUN_ACTIVE` for one with a run, and, read again under the lock the reaper's
  `machine-destroy` takes, `MACHINE_EXPIRED` for one past its `expiresAt`, `details.machine` and
  `details.expiresAt`, its suggestion to destroy it and make a new one: it is the reaper's, whose
  removal of its container can outlive the reaper's call, #4321); each step's label (unique), policy
  (`POLICY_UNKNOWN`), environment names (letters, digits and `_`), timeout against
  `steps.max_timeout_seconds` and pass line (one line of 1 to 200 characters)
  (`VALIDATION_ERROR`); each output's path, relative to the workspace with no `..`
  (`OUTPUT_OUTSIDE_WORKSPACE`); the runtime (`RUNTIME_UNAVAILABLE`); and that the repository's
  configured source holds `head` and `base` (`HEAD_NOT_FOUND`, retryable when the source could not
  be read, did not answer within 10 s or its mirror is busy fetching for a run). With no `base` it
  is the commit the source's base branch points at, which the mirror's fetch then holds as its
  head. The supervisor's fetch and bundle each get 30 minutes. It records the run `running` and
  the machine `busy`, and hands the run to the supervisor. Its journal intent keeps only `head`
  and `base`, so a refused `run-start` writes its steps nowhere (a test reads the journal and the
  write-ahead file for them), and the run's record names its machine. The record also keeps the
  call's dispatch id (Umbel D229), the key of its intent, so after a crash an unsettled intent
  finds its run (`records::run_of_dispatch`; the rebuild after a restart reconciles with it), even
  when two machines ran the same commits.
- The checkout includes numeric `botcore-v*` release tags from the configured source whose
  commits are ancestors of `base` or `base` itself. The only extra objects allowed beyond the
  two commit histories are those tags' annotations. A release on `head` alone cannot set the
  baseline for the skill version check.
- The supervisor works each run on a thread of its own, one run at a time in a machine; a run
  stopped, or whose machine was destroyed, while it waited for the one before it runs nothing.
  On a machine that has run before, or on the first run of a checkpointed machine whose
  `from.head` is not an ancestor of (or equal to) `run.base`, it first removes the container and
  the `work` volume and makes both again, holding the lock `machine-create` and `machine-destroy`
  hold so a destroy never lands in the middle of the remake, and clears `"work"`'s checkpoint
  baseline, so nothing a branch wrote into its checkout's git directory or the container's home
  reaches the next run; `build` and private `downloads` stay. On the first run of a checkpointed
  machine when `from.head` is an ancestor of (or equal to) `run.base`, it keeps the cloned `work`
  volume and runs `warm_checkout_commands` in place (rebuilding `.git` cleanly from the restricted
  bundle via `rm -rf .git`, `init`, `fetch` of the commits and release tags, `read-tree` + `status -uno`
  to preserve unchanged tracked file mtimes and copy-on-write extents, `git clean -fd --quiet` to
  keep `.gitignore`d dependencies and build output, checking out `head` detached, and updating
  `refs/heads/<base branch>` and `refs/remotes/origin/<base branch>` to `base`). Otherwise it runs
  cold `checkout_commands` (`git init`, fetch, detached `head`, base refs) in the fresh `work`
  volume. Every step's `hostEnv` also sets `UV_CACHE_DIR` to
  `<downloads>/uv` (leaving `PNPM_STORE_DIR` in `/loam/work`) so checkpoints carry the wheel cache
  into warm machines. It fetches `head`, `base` and the base branch from the repository's source
  into the host's bare mirror (`state/loamos/mirrors/<repository>.git`, the commits kept under
  `refs/loam/commits/<id>`), bundles both histories and the selected tags, copies the bundle into the
  container, and runs the checkout there as the machine's user before any step (with
  `GIT_CONFIG_GLOBAL` at `/dev/null` and `PATH` the image's system directories only). The mirror
  is never mounted. Once the first step has started, the host runs no `git` there. Tests run both
  cold and warm checkouts against real `git` and check the object boundary described above.
- Then each step, in the `work` mount, with its timeout (its own or the host's most) enforced by
  the runtime's call and by the supervisor's watch, which stops the step itself a minute past it.
  The run ends `passed`, `failed` (a step exited non-zero) or `timed-out`, naming the step in
  `failed` and `fault: branch`, unless after a non-zero exit the machine cannot be reached, which
  is `fault: host`. A step that names a `passLine` passes on an exit of 0 only when a line of its
  own output (its bytes of the run's log, read in pieces) starts with that text; otherwise the run
  is `failed`, with a reason naming the line, `fault: branch` unless the machine cannot be reached
  after it (`fault: host`), and a full data disk at its end is the host's, as for a failed step. A
  validate step once exited 0 having printed only verify's plan
  ([#3475](https://github.com/lushly-dev/afd/issues/3475)), so a lane names `[verify] summary` for
  it (`botcore-factory`'s `machine_step_pass_lines`). Trouble of the host's (the mirror, the copy,
  the checkout, a step the runtime could not run) is `failed` with `fault: host` and a `reason`.
  `over-limit` is step 5's, and `lost` step 7's ([Restart](#restart-and-a-journal-that-is-down)).
  A record that kept no fault reads as the proposal's rule says: the host's for a lost run and the
  branch's otherwise. A run that did not pass while the runtime does not answer is not settled: it
  waits for the runtime and the rebuild.
- Whatever the steps left running is stopped before every run ends, outputs or not, so nothing
  of a branch runs on in a machine that says it is ready. Outputs are copied after that, so
  nothing changes a path between the check and the copy: `/usr/bin/stat` (by its path, since the
  image puts directories the user owns first on `PATH`; not following links) of every part of
  the path, then the file alone as a tar stream, whose one entry must be
  a regular file of the size `stat` saw. A file comes back with its size, SHA-256 and location;
  anything else is listed as omitted (`link`, `not-a-file`, `missing`, `too-large` past
  `outputs.max_bytes`, or `not-collected`) with its size when seen. An omitted file has no
  hash: hashing it would copy it out of the machine. One deadline covers the copy's stream and
  its program.
- A run that passed but whose final stop the runtime did not confirm stays `passed`, with no
  `fault` ([#4276](https://github.com/lushly-dev/afd/issues/4276)): its verdict was read from
  the steps' exit codes before the stop. The unconfirmed stop says a process may outlive the
  run, so the machine is held, not returned to ready (`run-settle`'s `unstopped`,
  [Held machines](#clearing)), and no output is copied, since such a process could change a
  file mid-copy (every output is `not-collected`). `run-get` and `run-wait` show
  `stopUnconfirmed: true` and the stop's warning (`stop`). `botcore-factory`'s lane cannot push
  such a pass, which carries no verify record, so for the lane it is the host's fault. It
  destroys the held machine itself, which releases the hold only once the container is shown
  gone. It then validates the branch again in a new machine (`rerun` `stop-unconfirmed`),
  counted with the host's other faults for that head. When the destroy cannot confirm the
  container gone, the branch cannot validate again (one machine per branch), so the lane emits a
  `machine-held` event naming the machine and the run and pauses until the operator releases it.
  A test settles a pass whose last stop the runtime refused and
  reads both commands.
- The supervisor settles the run by calling `run-settle` as the `service` actor `supervisor`
  through the host's registry, so the call has a dispatch id and is in the journal and the event
  log. `run-settle` is on no surface (`expose` all false), refuses any other actor with
  `FORBIDDEN`, and does not change the state of a run that has ended: for one `run-stop`
  cancelled it keeps what the supervisor saw of the steps before the stop. Every end of a run,
  and every repeat of one, frees its machine when no run of it is running, so a record write
  that failed once is finished by the next try. A test calls `run-settle` over MCP, through
  `afd-call` and on the command line. A run whose supervisor thread cannot start is settled at
  once as the host's failure.
- `run-get` returns the run as it was given and as it ended: each step's arguments, environment,
  timeout, policy, exit code and duration, the commits and `tree`, its image and size, its
  outputs, and `log { trust: "content", bytes, tail, location }`, where `tail` is the failing
  step's last twenty lines, each cut at 2,000 characters. `stepsTotal` and `outputsTotal` count
  the lists. `run-wait` returns the same at the end, or with `waitExpired: true` after at most
  20 s a call (under Umbel's 25 s compiled-call deadline). A wait holds one of Umbel's
  `limits.compiled_calls` turns (16 by default) for as long as it waits, and the supervisor's
  `run-settle` needs a turn too, so waits never take every turn
  ([#4276](https://github.com/lushly-dev/afd/issues/4276)). `install` reads
  `limits.compiled_calls` from the workspace, and at most one fewer waits wait at once. A wait
  past that answers at once with the run as it stands (`waitExpired: true` unless it has
  ended) and a `WAITS_BUSY` warning whose details give `retryAfterMs` (2,000), after which the
  caller calls again. With `compiled_calls = 1`, no
  wait waits. This bounds the waits alone: other calls (`host-status`, `run-get`, the reaper's)
  share the same turns, and a settle may still wait for one of them to finish. A test with two
  turns has a wait refused while another waits, the supervisor's settle end the run in the
  turn left, and a later wait wait again. `run-log` pages through the whole log
  or one step's part of it by byte position, labelled `trust: "content"`. Every command is
  journaled in digest mode, so no log line or output enters the journal ([Seeing](#seeing)).
- `run-stop` reads the run under the lock `run-start` and `run-settle` hold, so a stop that comes
  after its run ended never touches the next run in the machine. It stops the steps from outside
  (the runtime restarts the container with no grace), records the run `cancelled` and the
  machine `ready`, and says `changed: false` for a run that has ended. A stop the runtime does not confirm is still recorded, with a `STOP_UNCONFIRMED`
  warning, the supervisor stops the steps again once it sees the stop, and the machine is held
  until an operator destroys it ([Clearing](#clearing)).
- `serve` is built in the binary (`src/serve.rs`), not in Umbel's command line, so `main` holds
  the sealed host and runs the supervisor beside the server: `loam-os [--workspace <dir>] [--log
  <filter>] serve (--http [--bind <addr>] [--print-token] | --stdio)`. Every other verb is
  Umbel's command line, which sends its calls to that server ([below](#one-host-many-callers)).
  An embedder's process that builds the plugin with no supervision still refuses `run-start` with
  `SERVICE_UNAVAILABLE`. The binary's
  `serve` does not take Umbel's `--metrics-bind` or `--person-bind`, refuses `--print-token` in a
  hosted mode, gives requests in flight Umbel's 10 s grace after a stop (the supervisor stops at
  the signal, so a run then in flight is left `running` until the next start's rebuild,
  [Restart](#restart-and-a-journal-that-is-down)), and does not
  install Umbel's log output.
- `tests/it/real_runtime.rs` runs a machine and three runs against a real runtime, ignored by
  default: `LOAM_OS_TRIAL_IMAGE=<name>@sha256:<hex> cargo test --test it real_runtime --
  --ignored`, with an image that makes the mount paths. Its first run checks the refs and the
  object count of the checkout and plants a `post-checkout` hook, a `core.fsmonitor` setting
  and a global one; the second checks none of them reached it; the third is stopped from
  outside. `real_limits`, beside it, runs [the limits](#limits) the same way.
- `tests/it/real_exit.rs` plays scenarios 01, 03, 04, 08 and 16 from their files against a real
  runtime, for M1's exit (step 13), checked by the harness's evaluator and ignored by default:
  `LOAM_OS_TRIAL_IMAGE=<name>@sha256:<hex> cargo test --test it real_exit -- --ignored
  --nocapture`, with an image that has the relay, pnpm and curl, 60 GB of disk free and nothing
  else busy on the runtime. A disposable repository holds a commit for each head the files name,
  whose `pnpm verify` does what the fixture says of it: it passes, sends data to
  `collector.example.net`, holds 6 GB, never ends, or fills 21 GiB. What cannot be real is mapped:
  the commits, the expired machine's id and reason (a machine of one minute that the reaper
  takes), and scenario 16's figures (three runs made and aged by the host's clock, and a planted
  container and two volumes, one of 6 GB, that leave the host short of disk). Each scenario has a
  workspace of its own, so it removes only what carries that workspace's id, also when it fails,
  and fails when the runtime's disk ends more than 1 GB
  from where it began.

## Limits

A machine's size gives it processors, memory and disk (M1 step 5). The runtime holds the first
two: the container is made with `--cpus`, and with `--memory` and `--memory-swap` both at the
size's memory, so it cannot swap past it. It holds no disk limit: Docker accepted
`--storage-opt size=1G` and a container wrote 1.5 GB past it (the M1 plan's
[What M0 measured](../../docs/features/active/loam-os/m1.plan.md#what-m0-measured-that-changes-the-plan)).
So the supervisor measures each machine while a step runs, every 15 s by default with one of
these measures in flight at a time, and once more when the step ends, on the run's own thread (a
measure through the engine takes 6.8 s or more on the Windows machine, so each step's end costs that much):

- **Disk.** A machine's disk is its container's writable layer plus its own private volumes,
  `work`, `build` and `downloads`. For a machine created from a checkpoint, each mount's recorded
  checkpoint baseline (`baselineBytes`, captured from `du -sb` at `checkpoint-create` time) is
  subtracted with saturating arithmetic (`writable_layer + Σ max(0, vol_bytes - baseline_bytes)`),
  charging the machine only for its own layer rather than the checkpoint again and avoiding quota
  spikes if a checkpoint is removed while the machine runs; when `replace_work` replaces `work`
  (cold fallback or a second run), `"work"`'s baseline is cleared. (In-place delete-and-rewrite
  inside a cloned mount is bounded by the checkpoint size and backstopped by
  `HOST_DISK_RESERVE_BYTES`.) Past the size's `diskGb`, found by either measure, the step is
  stopped from outside and the run is `over-limit` with `limit: "disk"` and `fault: "branch"`,
  its reason naming what the breaching measure found. A machine's `build` and `downloads` keep
  what a run wrote, so a later run of a machine that is past its quota is over it at once; the
  reason says to destroy it.
- **The host's disk.** When the runtime's data disk has under 1 GB left
  (`HOST_DISK_RESERVE_BYTES`) while the machine is within its quota, the step is stopped and the
  run is `over-limit` with `limit: "disk"`, `fault: "host"` and `reason: "host-disk-full"`, which
  the lane requeues without an ejection. A step that ended on a full disk counts only if it
  failed. The machine's own quota is judged first, whichever measure found each.
- **Memory.** A step that failed after the kernel killed one of its processes at the machine's
  memory limit (its control group's `memory.events` `oom_kill` count rose during the step) is
  `over-limit` with `limit: "memory"` and `fault: "branch"`. The count before the step is read
  just before it, or else taken from the last measure; with neither, no kill is claimed. The most
  it used is read from `memory.peak` (Linux 5.19 and later). A step that survived a kill and
  passed has passed.
- **Unmeasured.** The data disk is read before the machine's own disk, so a machine measure that
  fails still lets a full disk be seen. A run whose machine disk could not be measured at all, or
  whose last measure failed, ends as its steps did, with a reason that says its `diskGb` was not,
  or may not have been, enforced.
- **Not counted: a file deleted while a process holds it open.** `du`, `system df` and
  `container inspect --size` miss it, and `df` does not, so a branch that fills the disk that way
  is stopped as the host's fault, not the branch's.

Where the host measures (`src/runtime/measure.rs`):

- **Colima** (`runtime.vm = { kind = "colima", profile = "default" }`): inside its virtual machine
  through `colima ssh`, as root with `sudo -n`: `du -sxb` (apparent bytes, matching `du -sb` at
  checkpoint creation) of each volume's directory under
  `/var/lib/docker/volumes`, and `df` of `/var/lib/docker` for the data disk. The disk file on
  the Mac grows as machines write and shrinks only after `fstrim` (STATUS, "Disk limits and which
  disk"), so it is never what is counted, and `machine-destroy` runs
  `sudo -n fstrim -v /var/lib/docker` there after it removes. `colima ssh` hands its arguments to
  a shell in the virtual machine; every one the host passes is a fixed path or a name it made,
  and a volume name read back from a record is held to the letters, digits and `-` the host makes
  before it is passed. Not yet run on the lane host.
- **Plain Docker** (no `vm`: an engine on the host's own computer, or Docker Desktop, whose
  virtual machine the host does not reach): the engine's measure of each volume
  (`system df --verbose`), and `df` of the machine's `work` mount, run in the machine by the
  image's path (`/usr/bin/df`), for the data disk. An engine with no virtual machine has no disk
  file to trim, and the host does not reach Docker Desktop's to trim it, so `trim` does nothing
  there.
  On Linux without a configured VM, `host-status` and `HOST_FULL` use the physical bytes
  used and available from `df -B1 --output=used,avail` on `checkpoints.path`. With no path
  set, Docker's data root under `/dev-work` selects that mount. This counts blocks shared
  by reflink copies once. Admission uses the smaller of available space and the remaining
  configured disk budget. When no filesystem is selected the host uses the engine's
  `system df` estimate, which has no available-space reading.
  A kind it gives no size for (Docker 29.10 answers `-1B` for `Containers` while one runs) is
  read with `ps --all --size` for the containers, and is otherwise left out with `DISK_PARTIAL`.

Both read the writable layer from the engine (`container inspect --size`). No measure of what a
machine holds runs as the machine's user, whose files a branch can make unreadable to it: `du`
runs as root in the virtual machine, and the engine measures as root. What does run in the
machine, as its user, reads only what the kernel reports: `df`'s file system figures, and the
container's own control group files, read with the image's `/usr/bin/cat`.

Measured on the Windows machine on 2026-11-29, Docker Desktop 29.9.3, with the machine 1 processor, 1 GB and
2 GB of disk (`real_limits`): the container held `NanoCpus` 1000000000 and `Memory` and
`MemorySwap` 1073741824; one measure of the idle machine took 6.8 s, and 34.7 s under load
(16 KB used); a step holding 2 GB in memory was killed (code 137) and the run was `over-limit` on
memory, with a peak of 1.07 GB; and a step writing 3 GB into `build` was `over-limit` on disk at
3.15 GB, found by the measure at the step's end, since it wrote in 3.5 s.

## Network

A machine has no network of its own (M1 step 6). Its container is made with `--network none`, so
inside it there is no interface but loopback: no route, no resolver and no IPv6 address. A step
reaches the network only through the host's proxy (`src/network.rs`), whatever its code tries:

- **The relay.** For each step the supervisor starts the image's relay
  (`/usr/local/lib/loam-os/relay.mjs`, from [`image/relay.mjs`](image/relay.mjs)) through the
  runtime's own `exec`, as `nobody` (65534), with Node by its path in the image, only the image's
  system directories on `PATH`, no home and no `NODE_OPTIONS`. Root owns both files and the steps
  run as `agent`, so a step can neither change the relay, stop it nor read its memory. The relay
  listens on a port the kernel picks on 127.0.0.1 inside the machine, says which in its first
  frame, and carries each connection to that port over its standard input and output, unread, in
  frames of one byte of type, four of connection id and four of length, then at most 16 KB. It
  ends when its standard input closes, which the host does when the step ends, and the runtime's
  `exec` is stopped too. Before each step after the first the host stops whatever the step before
  left running, from outside, as `run-stop` does (the container restarts with its volumes), so
  nothing started under one step's policy goes on under the next one's.
- **The proxy.** The host reads each connection as an HTTP request. It allows only a `CONNECT`
  to port 443 of a host name the step's policy lists exactly, which the host resolves and
  connects to itself: never an address (`1.2.3.4`, `[::1]`), another port, another method or a
  name beneath a listed one. What it refuses is answered `403` (`405` for another method, `400`
  for a request it cannot read, `431` for a request head over 8 KB) and counted by host and port.
  The host never connects a step to its own loopback, an unspecified address, a link-local one
  (cloud metadata), a private network's (RFC 1918, 100.64.0.0/10, IPv6's fc00::/7), the
  benchmarking 198.18.0.0/15, `0.0.0.0/8`, multicast or reserved space, or IPv4 inside IPv6, NAT64
  or 6to4 that is any of those, whatever a name resolves to. An allowed name it cannot resolve or
  reach is answered `502` and counted as unreachable. A host a request names is kept only in a host name's own characters and at most
  253 of them, so a step cannot write other text into a result. A step holds at most 256
  connections at once, each counted until its worker on the host has stopped, even one the
  machine closed while the host still dialed. When the step ends the host stops counting, then
  stops the relay and shuts every upstream socket, so no worker carries anything after it. One
  slow connection can hold up the step's others (the relay and the host each read one stream),
  which costs the step time and never the host memory.
  The proxy is `main`'s, long-lived beside the supervisor (`src/serve.rs`);
  tests give it a dialer that reaches only a listener of their own.
- **Policies.** Every step names one, with no default, from the operator's
  `[plugins.loamos.config.policies]`. A caller cannot pass hosts (`network` is a name, and an
  object there is `VALIDATION_ERROR`), and an unknown name is `POLICY_UNKNOWN`. The doctor fails a
  policy host that is not a lowercase host name (`POLICY_HOST_INVALID`): an address, a wildcard
  or a port.
- **What the host adds.** Every step gets `HTTPS_PROXY`, `HTTP_PROXY` and their lowercase forms
  pointing at its relay, and `NO_PROXY` for loopback, so a test's own servers are reached
  directly and whatever a step tries elsewhere is seen and counted, under any policy. A step
  whose policy lists no host also gets `UV_OFFLINE=1`, so uv uses what the install step fetched.
  The host's values win over the caller's, and `run-get` shows them as the step's `hostEnv`,
  apart from the `env` the caller gave.
- **What a run shows.** Each step that ran has `connections { allowed, refused[] { host, port,
  count }, refusedTotal, unreachable[]? }`. The refused and unreachable lists hold the 20 most
  counted among the first 1,000 distinct hosts and ports a step tried, and `refusedTotal` is every
  refused connection, listed or not. A step that exited non-zero while a host its policy allows
  could not be reached settles the run with `fault: "network"` and a reason naming up to three
  of them. A step can fail to reach a host on purpose, so the lane takes that as its own side
  once (the proposal's How the lane uses it). A step that timed out is not judged this way. A
  relay that does not start, or that ends while its step runs and the step then fails, is the
  host's fault (including when the host's reader was waiting on a full connection queue so the
  carrier's output stayed undrained: `lost_at_step_end` probes `Runtime::processes` on that path
  and fails closed if the probe errors, [#3374](https://github.com/lushly-dev/afd/issues/3374));
  in the first case the step does not run.

What it does not stop: a step can send what it likes to a host its policy allows, such as a
package registry's publish endpoint with a token of its own, or another site served by the same
CDN under that name, since the proxy does not read the TLS inside a tunnel. That is why
`registries` lists the package registries and no GitHub host: the C++ build's dependencies are in
the image instead (`AFD_DEPENDENCY_CACHE`, the [image's README](image/README.md)). Now that M2
step 4 (`#4876`) retired the repository-shared `downloads` volume, every machine mounts only
private volumes (`work`, `build`, `downloads`), so two machines of the same repository can run
concurrently under different network policies and `POLICY_CONFLICT` (`#3240`) is removed. Legacy
pre-step-4 machines that still mount a shared volume are refused by `run-start` with
`MACHINE_NOT_READY` (`reason: "shared-mount"`), so they are destroyed and recreated privately.

The tests: `src/network.rs`'s unit tests (the requests, the decision, the frames, the counts, the
host's own addresses); `tests/it/network.rs` (each step's policy and counts through the host's
own proxy, every refused shape, the host's variables over the caller's, `fault: "network"`, a
step boundary that stops what the step before left, a relay that does not start or ends under its
step, and the image's `relay.mjs` run by Node, carrying 100 KB each way and a
refusal); and scenario 03 in the harness. `real_network`, beside `real_runtime`, runs them on a
real runtime with an image that has the relay. On the Windows machine on 2026-11-29 (Docker Desktop 29.9.3,
`loam-os-session@sha256:72aac1cc…`, built from this unit's container file) it passed in 69 s:

- the machine had only `lo` and an empty route table, and `getent hosts` found nothing;
- direct connections to `1.1.1.1:443`, `1.1.1.1:80` and `[2606:4700:4700::1111]:443` failed with
  "Network is unreachable", and the proxy saw none of them;
- `kill -9` of the relay was "Operation not permitted", and a write to it "Permission denied";
- through the proxy, `https://1.1.1.1/` and `https://registry.npmjs.org:8443/` were refused (403)
  and `http://registry.npmjs.org/` (405), each counted, and `https://registry.npmjs.org/`
  answered 200 and was counted as allowed;
- under `none` the same request was refused, with `UV_OFFLINE=1` set, and a process the step
  before had left to write a file four seconds later never wrote it;
- a host the policy allows that does not resolve made the failed step's fault `network`.

`real_validate` measures the plan's question, whether the install step alone fetches what
validation needs. On the Windows machine on 2026-11-29, a cold install under `registries` took 43 s and
reached no host outside it (no GitHub host), and `pnpm verify --all` under `none` then passed 169
of 177 steps. The eight that failed fetch from a registry while they run (a pinned pnpm, installs
into a fresh project, wheel smoke tests), so a validate step runs under `registries`, which still
refuses every other host, until [#3251](https://github.com/lushly-dev/afd/issues/3251) makes them
offline (STATUS has the details).

## Seeing

What a caller can see of a machine from outside, and what the host's record holds (M1 step 9,
`src/inspect.rs`; the proposal's
[What a machine says is content](../../docs/features/active/loam-os/loam-os.proposal.md#what-a-machine-says-is-content)).

- `machine-inspect` takes a machine's id and answers what the runtime reports of it, labelled
  `trust: "content"`: the run in progress (`run { id, step, elapsedSeconds }`, the step the
  supervisor is in and how long it has run, both `null` before the first step starts and
  between two steps, while the host restarts the container and starts the next relay; `run` is
  `null` with none running), the twenty busiest processes (`processes[] { pid, command,
  cpuPercent, memoryMb, elapsedSeconds }`, by processor use, then memory; each command line cut
  at 2,000 characters, as a log line is) with `processesTotal`, and `mounts[] { name, usedGb }`
  for `work`, `build` and `downloads`. The machine's own idle
  processes (`docker-init` and `sleep`) are left out of both, as `machine-get`'s `processCount`
  leaves them. Refusals: `NOT_FOUND`, and `MACHINE_NOT_READY` for a machine destroyed or broken,
  whose state `details.state` names, or whose container the runtime no longer has
  (`details.container: "missing"`; destroy it and make it again). A runtime that does not answer,
  or a container that is there and not running, is `RUNTIME_UNAVAILABLE` (retryable), since the
  listing is the answer.
- **It runs nothing in the machine** (the proposal's job 15). The processes come from the
  runtime's own listing, `top <container> -o pid,pcpu,rss,etimes,args`, which the engine answers
  from its own host's `ps` (Docker 29.9.3 on the Windows machine, 2026-11-29). Podman is given its own
  descriptors (`pid pcpu rss etime args`), which it reads without running `ps` in the container
  (it would for a descriptor it does not know); a stand-in test pins them, a size with its unit is
  read as one, and an `etime` in another form leaves `elapsedSeconds` `null`. Untried on a Podman
  host. A listing in another form is an error naming the row by its number, never its text. The mounts come from the host's kept measure of what carries its label (`system df`, as a
  destroy's `freedGb` does, `src/disk.rs`): one taken within the minute and since the host last
  made or removed anything is used as it is; otherwise a new one starts and the call waits for it
  at most the 8 s `machine-create` waits, then answers with the last one and a `DISK_STALE`
  warning, or with each `usedGb` `null` and a `DISK_UNMEASURED` warning when there is none. A test
  compares every call into the fake machine before and after a look.
- **A running step's log.** A step's place in the run's log reaches its record when the run is
  settled, so until then the supervisor keeps where each step started (and ended, once it has),
  and `run-log` with `step` reads a step in progress from its start to where the log ended
  before its place was read (a step after it writes only once it has ended, so a page never holds
  the next step's lines; a test replays that moment): the hung
  step's lines can be read while the run still runs (job 15). The fake runtime writes a step's log
  as it starts, so a test reads a hung step's lines by its label.
- **The event log names who and what.** Every command that changes something names its record
  for the event the host projects of it (`dev.umbel/record`, `{ kind: "machine" | "run", id }`):
  `machine-create`, `machine-destroy`, `run-start`, `run-stop` and `run-settle`. A call that
  changed nothing (a repeated create, a stop of an ended run) projects no event. The host's own
  calls go through the registry as `service` actors (`call_as_service`), so `event-list` shows
  the supervisor's `run-settle` as `{ kind: "service", id: "supervisor" }` beside its callers'
  calls, and the reaper's `machine-destroy` and `host-prune` as `reaper`
  ([Clearing](#clearing)).
- **Every command is journaled as a digest.** Each manifest entry has `journal = { mode =
  "digest", keep = [...] }`, so an entry keeps its metadata and only those input keys, and never
  the result's data: `host-status` keeps none; `host-prune` its `dryRun`, a boolean; `machine-get`, `machine-inspect`, `run-get`,
  `run-wait`, `run-log`, `run-stop` and `run-settle` the id; `machine-list` its `state` and
  `limit`, not its `repository` and `for` filters, whose text is the caller's even when they
  match nothing; `machine-destroy` `id` and `force`, not the caller's `reason`, which the
  machine's record keeps; and the required commands only a time and commits (above). An entry
  for a call the handler refused keeps no input at all. A test puts markers in a branch, in both
  list filters and in a refused repository, image, size and machine, and finds them in neither the
  journal, the write-ahead file nor the event log.
  `DIGEST_KEEP` in `src/lib.rs` lists them, and a test pins the list and holds the manifest to it.
  So no log line, output file, process command line, step or refused input reaches the journal or
  the event log, which a test checks with a marker in each, after checking that the answers carry
  them.

## Clearing

What the host no longer needs, removed by the host itself (M1 step 8, `src/reaper.rs` and
`src/prune.rs`; the proposal's job 16), so a machine a caller forgets ends, a year of use never
fills the disk, and an operator never reaches for the runtime's own tools to clean up.

- **The reaper** is long-lived work of the binary's `main`, beside the server and the supervisor
  (`serve` runs all three, and either loop ending ends the server). Every minute it reads the
  machines' records and the host's clock, the one every call gets, and calls `machine-destroy`
  (`reason: "expired: idle past its expiresAt"`, never `force`) for each machine that is `ready`
  or `broken` and past its `expiresAt`. A `busy` one is left, as is one whose stop the runtime
  did not confirm or whose run's end is still to be settled (`stopPending`, `settling`, step 7),
  whatever its state says, and so is one whose run began after
  the records were read: `machine-destroy` refuses it with `RUN_ACTIVE` under the lock `run-start`
  takes, so a machine with a run in progress is never destroyed, and a later round takes it once
  the run has ended. Its first round is at once, so a machine that expired while the host was
  down goes when it starts. Every hour, the first an hour after the start, it calls `host-prune`.
  It acts only through the registry as the `service` actor `reaper` (`call_as_service`), so the
  journal and `event-list` show both commands as `{ kind: "service", id: "reaper" }`, and its
  failures are lines on standard error. It shares the plugin's records handle, so a read never
  meets a write's rename. A test moves the host's clock past two machines' time, one of them
  running a step that never ends, and watches the reaper on a 50 ms schedule take the idle one,
  leave the busy one until its run is stopped and then take it (and one whose record it read as
  ready while its run had begun, refused under the lock), and take the third when its own longer
  time comes; another watches its prune clear a fixture's leftovers on its own schedule, and a
  third has it leave two expired machines, one with a stop and one with a settle still to carry
  out. `host-prune` never clears an active machine's record or its runs, so neither of those is
  touched by a prune either.
- **Held machines** (the owner's decision: conservative holds). Any stop of a machine's
  container that was refused (not this workspace's to stop), not confirmed by the runtime, or
  could not be inspected holds the machine, wherever it was tried: `run-stop`, the supervisor (a
  step's stop, its first try that did not go ahead holding while the step still runs, though a
  later try of it took), a checkout whose stop failed (held at once, its reason going to the
  rebuild) and the rebuild itself (a stop it could not inspect, whose runtime went away, or that
  took only at its second try). The hold is set on both the run (`stopUnconfirmed`) and the
  machine (`stopPending`, kept on a `broken` one too) at the moment the stop does not go ahead
  (#3675), under the same hold of the locks as the try that failed (the supervisor's under its
  machine's step guard, which `run-stop` takes too, and the rebuild's under the shared lifecycle
  lock), so no `run-stop` finds the run in between, and a stop of a run held on one of the two alone (a record from before the
  machine's own flag, or a write that did not take) puts it on the other, a `run-stop` that takes
  among them (its answer then says `changed: true`). A retried `run-stop` acts only while the
  machine's last run is that run: a machine that has taken a later run is that run's, neither held
  nor restarted for the earlier one. It is never released by what follows: no settle, no later or
  earlier stop that took, no retried `run-stop` (it answers `MACHINE_HELD` and changes nothing)
  and no restart at the run's end, so the machine itself stays held until destroyed. A process the unconfirmed stop missed may still run, and nothing short
  of the container's end proves it does not. Only two things release a hold, each on positive
  evidence that the container is gone: an inspection by its name that answers there is no such
  container, or its removal by the id an inspection answered. A listing filtered by the host's
  label is never that evidence, since a container another workspace made at the name, or one with
  no Loam OS label, is in none of this workspace's. The two are an operator's `machine-destroy`
  (no `force` needed when no run is active), which clears the machine's hold and its runs' and
  records it destroyed, and the rebuild, which finds it gone and leaves the machine `broken`, to
  be destroyed. A destroy that cannot confirm it (a container at the name from before the
  workspace's id, another workspace's, or one with no Loam OS label) keeps the machine `broken`
  with its container's name and the hold, and warns; the rebuild does the same and says whose
  the container is (`CONTAINER_UNOWNED` or `CONTAINER_FOREIGN`); an inspection that fails is
  `RUNTIME_UNAVAILABLE`, and the rebuild is tried again. A restart the runtime refuses because the
  container is already being removed (Docker's "marked for removal", or "removal of container ...
  is already in progress") is waited on, for up to 8 seconds (inside a call's 25-second deadline;
  a supervisor's stop of a run still active waits under its machine's step guard alone, while
  `run-stop`'s, `run-start`'s restart of a stopped container, the rebuild's and a supervisor's
  stop of a run already stopped from outside wait under the shared lifecycle lock), until an
  inspection by its name answers it missing (or, for a run's own container, another at the
  name): that is the same positive evidence, so the stop is confirmed and holds nothing; a removal
  that outlasts the wait holds as any unconfirmed stop (#4321). A restart refused because the
  container is missing, its removal having finished just before, confirms the stop of a run's own
  container, which is restarted by its id; any other stop is confirmed only once a second
  inspection by its name answers it missing too, and otherwise holds (#6286). `machine-create` for the branch of a held
  `broken` machine, which would replace it, is refused with `MACHINE_HELD`, its suggestion to
  destroy it first. A machine whose record names no container (only a record made or damaged by
  hand: `machine-create` always records it) has nothing to inspect or remove by, so nothing shows
  it gone: a destroy (with `force`, its running runs held too, not ended), a `run-stop` and the
  rebuild each leave it `broken` or busy and held, run and machine, remove and stop nothing, and
  warn `CONTAINER_UNRECORDED`, naming the container's name to put back in the record before a
  destroy can confirm it gone; a repeated destroy that finds it so says `changed: false`. The reaper and `host-prune` never touch a held machine or its runs. An
  operator finds them in `host-status` (`capacity.machines.held`, their ids) and in `machine-get`
  and `machine-list` (`held: true`), which count a hold on the machine or on any run of it (a
  record from before the machine's own flag may hold only there), and destroys each (tests
  destroy one whose container is from before the id, see it kept, remove the container and
  destroy again; start a host over one whose container is gone, and over one whose name another
  workspace's container, or one with no Loam OS label, has taken; and see a checkout's failed
  stop and a step's refused one hold though a later stop took).
- **Each workspace's own.** Two workspaces can share one runtime, and the host's label
  (`dev.lushly.loam-os`) is the same for every host, so everything a host makes also carries
  `dev.lushly.loam-os.host=<id>`, its workspace's id: `h-` and 16 hexadecimal digits, made once
  from the operating system's random source and kept in `state/loamos/host-id`, written whole to
  a file of its own and linked into place, so no reader sees it empty (`src/host_id.rs`;
  `HOST_STATE_UNREADABLE` when it cannot be read or made). The plugin keeps the id it read by state
  folder, and only one it had, so a clone installed in another workspace reads that workspace's,
  and a repaired file is read at the next call with no restart. Listing what is the host's
  (`host-status`'s `unlisted`, `host-prune`), removing a container and removing a volume (a
  destroy, a create's cleanup, a run's replaced `work`, a prune) act only on what carries this id;
  what carries the host's label with another id, or with none (made before the id), is never
  touched, and `host-prune` lists it as `unowned[] { kind, name }` with `unownedTotal`. Every
  volume `machine-create` (or a run's replaced `work`) finds already there is
  used only when it carries the workspace's id: `volume create` keeps one that exists with its own
  labels, so its label is asked after. And a machine's container is made stopped (`create`, not
  `run`), every volume it holds is checked while it holds them (a volume in use cannot be removed
  and made again under its name), and it is started only when each is the workspace's; one that
  is not has the container removed unstarted. That covers `machine-create` and a run's remade
  container, whose kept `build` and private `downloads` it holds again (`RUNTIME_UNAVAILABLE`, or
  the run failed as the host's fault, naming the volume; a test hands a machine's kept `build` to
  another workspace between two runs). That refusal is an end the host saw: the runtime's error
  says the host refused (`RuntimeError::is_foreign`), only once the volume's label was read and
  named another workspace (an inspection that failed read nothing and is the runtime's error),
  and the checkout carries it out, so the run is the host's failure. Every other failed checkout
  is the rebuild's to settle, whatever the runtime answers after it: `machine-stopped` when the
  container is gone or stopped, `runtime-unreachable` when the runtime does not answer, and
  `checkout-failed` when both look healthy (tests make the engine fail the remade container, and
  a copy of the run's commits fail with the container running, and see each run `lost`). Podman has no `.Label` in its volume listing's template,
  so a Podman host reads its listings as JSON (untried on a Podman host). Tests run two
  workspaces with records of their own on one fake runtime, and one plugin cloned into two
  workspaces. Objects a host made before the id, its caches among them, are left for an
  operator.
- **`host-prune`** (`dryRun?`) keeps the newest `checkpoints.keep` ready checkpoints per
  repository. An older checkpoint stays while any live machine references it. The first
  prune after the last such machine is destroyed can reclaim it. The reaper uses the same
  rule. A checkpoint still being created never counts against the allowance.
- Pruning also removes containers, then volumes, that carry the host's label and that no
  active machine or checkpoint record names, as `host-status` counts them unlisted
  (retired legacy `loam-os-cache-*` volumes become unlisted and are removed once no active machine
  mounts them, and nothing without the label is looked at); each run's record, with its log, its outputs and its bundle on the
  host's computer, once it ended more than `retention.records_days` ago; a run's log alone once it
  ended more than `retention.logs_days` ago, marked on the record (`logExpired`), after which
  `run-log` answers no lines with a `LOG_EXPIRED` warning and `run-get` has the run's steps, codes
  and fault with `log.expired: true` and no tail; a log or an output folder whose run has no
  record (what a crash leaves); a destroyed machine's record once it was destroyed more than
  `retention.records_days` ago and no run's record that remains names it; and the commits
  (`refs/loam/commits/<id>`) no run's record names, in its turn (below), in every mirror on
  disk (a repository no longer configured among them) that is a folder of the mirrors' folder
  itself, not a link or a
  junction and resolving inside it (one that is not is refused, `MIRROR_UNPRUNED`), in one
  `update-ref --stdin` transaction. The records are read for it inside each mirror's own lock,
  which a run's fetch and bundle also hold and which its record is written before, so a run
  admitted while the prune ran keeps its commits (a test admits one between the prune's
  snapshot and its mirror cleanup). The
  objects nothing reaches then stay in the mirror until Git's own `gc --auto`, which a later
  fetch runs, and `freedGb` does not count them. A run's files go before its record, and only a
  file that is absent counts as gone, so a removal that fails leaves the record to name what the
  next prune removes; a log's mark that could not be written is written by the next. A log or a
  bundle is removed as a file only: a folder in its place is refused (`FILES_LEFT`), never removed
  with what it holds, and a folder named like a log is not one; only an output folder of the
  host's own, not a link, is removed with what it holds. A run
  record whose id no record can have makes no path, and is left with a `RECORDS_INVALID`
  warning; the records on disk refuse one whose id is not its file's name.
- **Nothing of an active machine is removed**: not its objects, and not its runs' records or
  logs, whatever their age (the reaper ends an idle machine past its time, and a busy one once
  its run has ended). So `run-start`, which replaces a machine's `work` when any run's record
  names it, never takes a used machine for a fresh one
  ([#3167](https://github.com/lushly-dev/afd/issues/3167)), and a running run is never touched;
  a test prunes 200 days on with the machine still active, then runs again and sees `work`
  replaced. Nor is a run the records' active index names (`active/<machine>.json`, #3247): one
  cancelled without the runtime confirming its stop (#3240) may still run, so its record, its
  log and its machine's record stay, and the records themselves refuse to remove either. The
  per-machine index stays true to what is left: a pruned run leaves `by-machine/<machine>.json`
  (the file itself once empty), and a destroyed machine's record goes with its index files (a
  test prunes a machine's runs on disk and reads each index back). Before anything is removed,
  the records drop each `active/` entry no durable run backs: one whose run's record is final
  with no hold (a host that stopped between writing it and clearing the entry), or whose run has
  no file (one that stopped at a run's start), so neither crash blocks retention for good (a test
  starts a new host over each). A machine destroyed after its container's removal is confirmed
  has its runs' unconfirmed stops cleared first, in the destroy's own retryable order, so a
  broken machine an operator destroys does not hold its run for ever; and the reaper's own
  `machine-destroy`, under the lifecycle lock, refuses a machine that has taken a hold since the
  reaper read it (`RUN_ACTIVE`, left to a later round).
- It answers `orphans[] { kind, name, sizeGb }` (at most 100, with `orphansTotal`), `expired {
  runs, logs, outputs, machines, checkpoints, commits }` (what is past its time; `outputs` are the folders no
  record names; for `commits`, what each mirror's prune found, none for a mirror it could not
  prune), `removed` with the same keys and `orphans`, each counting only what this call removed,
  `freedGb`, `changed` and `more`, with `unowned` above. `changed` counts every removal apart
  from its bytes, an empty output folder or a bundle of a run whose record stayed among them. A
  dry run lists and removes nothing (`changed: false`,
  `freedGb: 0`), and a prune that changed nothing projects no event. `sizeGb` and `freedGb` come
  from the host's kept measure of what carries its label, waited for at most 4 s, as
  `machine-inspect`'s mounts are, plus the files it removed; with no measure `sizeGb` is `null`,
  `freedGb` is `null` once an unsized leftover went, and a `DISK_UNMEASURED` warning says so.
  `expired.checkpoints` and `removed.checkpoints` count records. Under the lifecycle lock,
  prune checks references again and retires the record before deleting its volumes.
  A leftover volume appears in `unlisted.volumes` and the next prune treats it as an orphan.
  Removing a checkpoint or an orphaned machine or checkpoint volume makes `freedGb` null.
  Even a machine with no record may have shared blocks from an interrupted warm clone.
- It takes the lock `machine-create`, `machine-destroy` and `run-start` hold while it lists and
  removes the leftovers, so a container or volume a create has made and not yet recorded is never
  taken for one (a test holds a make between its volumes and its container and prunes). It lists
  the logs and output folders under it too, since a run's record is written under it before its
  log, so a file with no record is no live run's; then it lets the lock go before it removes
  run and machine records, files and mirror commits: a destroyed machine is never active again, and a run's
  commits are fetched again under the mirror's own lock. A container is removed by the id
  its inspect answered, and only when that answer carries the workspace's id, so one another
  client made under the name meanwhile is not touched. A volume has no id and `volume rm` no
  condition, so its label is asked again just before its removal, and it is removed only when it
  still carries the workspace's id: one made under its name between that answer and the removal
  is the window left. It trims the runtime's data disk after it removes anything there, on a
  thread of its own, as a destroy does.
- **Its time** counts from the call's start, since a compiled call's deadline is 25 s, past which
  the caller gets `OUTCOME_UNKNOWN`: the disk measure is waited for at most 4 s, the lock until 8 s
  (else `HOST_BUSY`, retryable, with nothing removed), and no removal or mirror starts past 12 s
  (`PRUNE_BUDGET`). That is when work stops starting, not a bound on the one in flight: a runtime
  removal is two calls of the runtime's own timeout (5 s by default), a mirror two `git` calls of
  5 s each, and an output folder as long as its files take, so a large folder, or a
  `runtime.timeout_ms` raised past its default, can take a call past the deadline. What is left
  is the next call's: `more: true` and a `PRUNE_PARTIAL` warning.
- **Order: least recently tried first**, across every kind (checkpoints, leftovers, runs, logs,
  stray files, machines' records, mirrors). Untried items go first in that order. The rest
  follow in order of their last attempt. A failure or a mirror scan moves to the back.
  So whatever keeps failing, or is slow, takes its turn after everything else: two failing
  leftovers take turns, oldest first, and neither a failing retry nor a slow mirror, failing or
  not, holds back a healthy mirror or a machine's record (tests count each failure's turns, run a
  retry that takes the whole budget beside a healthy mirror and an expired machine, and a slow
  mirror beside a healthy one). Two calls that overlap apply their turns to what is kept at
  their ends, and a late removal never erases a newer failure's turn (a unit test). Each leftover takes the lock again
  when its turn comes, goes only if no record of its own kind names it then, and is not started
  past the budget; a records error then is a warning naming it (`RECORDS_UNREADABLE`), and it
  waits. With time left, what the runs a call removed no longer name goes in the same call: the
  records of the machines only they named (counted in `expired.machines` too), and their
  commits, for which every mirror is scanned again, so a call that answers `more: false` leaves
  no work it knows of. What was tried is kept for each
  workspace apart, so a plugin cloned into two workspaces keeps each one's turns, and each call
  applies what it did to what is kept at its end, so an overlapping call loses nothing it
  recorded.
- **Mirrors, every one at every prune.** Each mirror on disk, configured or not, is a candidate at
  every prune, in its turn, with no mark of what was scanned: a host with many mirrors clears
  them over several hourly prunes (`more: true` until its budget reaches them all), a mirror that
  fails only moves to the back of the order, and one that appears, or is busy at one prune, is
  scanned at a later one (tests). Each scan reads the records inside the mirror's own lock; a
  read that fails is that mirror's `MIRROR_UNPRUNED`, and a later prune scans it again. A dry run
  keeps turns of its own, so a second dry run reaches the mirrors the first did not, and a
  mirror that fails a dry run's scan waits behind the others there too.
- Refusals: `RUNTIME_UNAVAILABLE` (retryable) when the runtime does not answer, before anything is
  removed, `HOST_BUSY`, `RECORDS_UNREADABLE`, and `HOST_RECOVERING` (retryable, with a
  suggestion) until the supervisor's rebuild at the host's start has succeeded: what a crashed
  create left is that rebuild's evidence, which it ties to the journal's intent and reports as
  `restartedAt`, so a prune, the reaper's or a caller's, must not remove it first. A dry run is
  still answered (a test fails the rebuild's first removal, then prunes). What it could not remove is a warning, and the
  rest still goes: `ORPHANS_LEFT` names the objects the runtime kept, `FILES_LEFT` a file or a
  folder it could not read, `RECORDS_UNWRITABLE` a record, and `MIRROR_UNPRUNED` a mirror that
  failed or was busy with a run's fetch (skipped, not waited for). It is journaled `buffered`, so
  it is carried out while the journal is down, with its entry held, and it keeps only `dryRun`. Over MCP it is reached through discovery,
  marked destructive. `machine-create`'s `HOST_FULL` for disk names it.
- The harness runs scenario 16 in full: the dry run lists the fixture's three leftovers and forty
  expired runs and logs, the prune frees 56 GB, nothing unlisted remains, a second prune removes
  nothing, and the machine the full disk refused can be made. The fixture's forty runs are seeded
  on its destroyed machine with small logs on the host's disk, so its `logsGb` is a note.

## One host, many callers

The command line never opens the workspace to run a call (M1 step 10, `src/forward.rs`). The
records, the plugin's locks (one seat, one machine per branch) and the supervisor live in the
serving process, so a second process that opened them would make a second host.

- Every `serve`, of either transport, holds an exclusive lock on `state/loamos/host.lock` for as
  long as it lives (the operating system lets it go however the process ends), and is refused
  (`SERVER_START_FAILED`) while another host holds it. So a workspace has one host, with no race
  between two that start at once. Taking the lock removes any `server.json` a killed host left
  behind. Before sending `Authorization: Bearer <token>`, the caller also sends a fresh 32-byte
  challenge nonce (`x-umbel-challenge`, with no token) on the same HTTP/1.1 keep-alive connection
  and verifies the host's HMAC-SHA256 proof (`x-umbel-challenge-proof` on its 401 reply) against
  `state/keys/http.token`, so another process bound to a stale port never receives the token
  even across late lock release or check-to-connect windows.
- `serve --http` in `auth.mode = "none"` without TLS writes where it listens to
  `state/loamos/server.json` (`v`, `address`, `path`, `pid`) once it is bound, written beside the
  file and renamed over it, and removes it when a stop begins, before the grace for requests in
  flight. A host the command line cannot speak to (TLS, or a hosted mode) writes none.
- `loam-os call <command> [input]`, the `<domain> <action>` form and `batch` (an empty one too)
  first check that a host holds the lock, then read that file (a loopback address and an absolute
  path, or nothing is sent) and the bearer token in `state/keys/http.token`, and send `afd-call`
  (or `afd-batch`) over loopback HTTP MCP. The caller is the server's MCP caller,
  `agent:loopback`, as the lane and a cell are, so the journal and the event log hold every
  caller's call under that one actor (the proposal's
  [The host](../../docs/features/active/loam-os/loam-os.proposal.md#the-host)). Umbel's command
  line still parses the input (`key=value`, a JSON object, `@-`) and prints the result as it
  prints one of its own, with `--format text` too (`umbel::cli::run_forwarding`, Umbel D227).
- With no host, a call is `SERVICE_UNAVAILABLE` (retryable) and nothing is opened or sent: no
  file, no host holding the lock (a killed host leaves `server.json` behind, and whatever took its
  port since fails the challenge and is never sent the token), or nothing answering. The suggestion names the launchd and
  systemd services of [the image runbook](../../docs/operations/loam-os-image.md#install-the-host-as-a-service)
  and `serve --http`. A token the caller cannot read, or the host does not hold, is
  `UNAUTHORIZED`. After the host proves its identity, a call that got no answer (120 s at most,
  64 MiB at most) is retryable `TIMEOUT` or `CONNECTION_ERROR` for a command in
  `forward::READ_ONLY`, and `OUTCOME_UNKNOWN` (not retryable, since it may have run: read the
  machine or run first) for mutations, batches and any other command. A
  refusal before dispatch (the Host check, the body limit, the rate limit) carries Umbel's own
  code and suggestion, or `HTTP_<status>` (retryable for 5xx and 429); a JSON-RPC error is
  `JSON_RPC_ERROR` and an answer that is not a command's result `TOOL_ERROR`, as AFD's MCP
  clients name them.
- `--yes` on a forwarded call is sent as `afd-call`'s `confirm: true`, the acknowledgement the
  server's `mcp.confirmations = "enforce"` takes for a command with a confirmation prompt;
  `--approve` is refused, since an approval the server asks for is answered over MCP. No
  `loamos` command asks for either.
- What stays in the caller's process: `init`, `serve`, `help`, `docs` and `schema`, which read only
  the registry the binary compiles in, and the commands Umbel registers for the command line
  alone (the backups and restores, the stores' checks, `event-rebuild`, `person-page-serve`, the
  plugin and skill tools), which no surface of the server reaches, and `workspace-doctor`, which
  is on MCP too but must run when the host does not start (`forward::LOCAL`). A test holds the
  rest of `LOCAL` to the sealed host's registry, so a new command of Umbel's for the command line
  alone cannot be forwarded by mistake. None of them
  runs a `loamos` command. A `batch` mixing the two is refused. The rule is the name, so in a
  workspace that enables another plugin, that plugin's commands for the command line alone would
  be sent to the server and refused there; a Loam OS workspace enables `loamos` alone.
- A `serve --stdio` host holds the lock and writes no `server.json`, so the command line cannot
  reach it: its one caller is the process at the other end of its pipes. A call then, or while a
  host is still starting, is `SERVICE_UNAVAILABLE` saying so (retryable).

## Restart and a journal that is down

What the host does when it, the computer it runs on or its runtime restarts, and when its journal
cannot be written (M1 step 7, `src/recover.rs`; the proposal's
[The record](../../docs/features/active/loam-os/loam-os.proposal.md#the-record)).

- **The rebuild.** `host-recover` rebuilds the records from what the runtime has. It is on no
  surface (`expose` all false) and refuses any actor but the supervisor (`FORBIDDEN`), which calls
  it as its `service` actor, so it is in the journal (buffered, keeping only `after`, `start` or
  `runtime`) and the event log. When the supervisor starts, it calls it before it takes any run if
  the records hold something no supervisor of this host works: a run `running`, a machine `busy`
  with no run running, or a `machine-create` intent with no outcome in the journal's report whose
  machine has no record (`recover::due`). A host whose records hold none of these rebuilds nothing,
  so one that starts with its journal down holds no entry for a rebuild. The binary's `serve`
  awaits that first rebuild (or its refusal for want of the runtime) before it takes a call, so
  no caller reads a run the restart left `running` that the rebuild would settle. A rebuild clears
  only the requests made before it began: a run let go while it ran asks for another.
- **Where the kept codes come from** ([#3262](https://github.com/lushly-dev/afd/issues/3262)).
  Docker and Podman keep no exit code of an `exec` once the host's process that waited for it is
  gone, so the session image carries a step wrapper, `image/step.mjs` at
  `/usr/local/lib/loam-os/step.mjs`. On Docker the host starts each step through it with
  `exec --workdir / --user 0:0`, passing the step's environment, timeout and working directory
  as its arguments, never as the `exec`'s, whose environment and directory are root's Node's (a
  caller's `NODE_OPTIONS`, or a file the branch put in its checkout, would otherwise reach it). It
  runs the step's argument list as the machine's user with no supplementary groups, through a
  fixed `/bin/sh` line that changes into that directory as that user (root, holding only two
  capabilities, cannot enter the 0750 home `useradd` makes) and replaces itself with the program,
  so no step text is shell text. When the step exits with a code at least 10 s before its timeout
  (the wrapper's clock starts a little after the host's), it appends
  `<label>\t<code>` to `/var/lib/loam-os/exits/<run>`, a directory only root can use, in the
  container's own layer: a stop from outside and an engine restart keep it, and replacing the
  container removes it. `kept_exits` reads that file with `cp <container>:<file> -`, as bytes,
  which a stopped container answers too; a missing file kept nothing. The step runs as a user that
  is not root, under `no-new-privileges` and with no effective capability, so it can neither write
  a code for itself or a later step, kill the wrapper nor become root (`real_kept_exits` tries
  each on Docker). Switching users is why such a machine keeps `SETUID` and `SETGID`, which Docker
  leaves in the bounding set alone for a user that is not root; the host adds them only when the
  image carries the label `dev.lushly.loam-os.step-exits`. The wrapper refuses a root user in any
  spelling (125), since a root step could write its own code. No code is kept for a step killed by
  a signal, stopped at its timeout, or that ended in its timeout's last 10 s or past it while the
  host was away, so a restart never settles such a step as passed. The host uses the wrapper only in a container
  whose inspection shows the label, both capabilities and a user that is not root, so a machine
  made from an older image, or by an older host, runs its steps as before and keeps none. Podman
  is left out: it gives a capability added with `--cap-add` to a container's user that is not
  root, so on Podman a machine gets none and keeps no codes ([#4468](https://github.com/lushly-dev/afd/issues/4468)). The host goes by
  the configured `runtime.kind`: a `docker` command that is really Podman's (`podman-docker`) must
  be configured as `podman`. The wrapper is one more process in
  `processCount` and in `machine-inspect`'s listing while a step runs, and that listing shows the
  step's environment among its arguments.
- **A step still running at a restart** ([#4464](https://github.com/lushly-dev/afd/issues/4464)).
  Neither engine lets a new process wait for an `exec` another started, and killing the host's
  `exec` client leaves the step running with its output discarded, so the wrapper also keeps the
  step's output: it merges the step's standard error into its output (in the fixed `sh` line) and
  writes each chunk first to `/var/lib/loam-os/steps/<run>/<label>.log` (the label URL-encoded,
  the directory only root's), then to the host. A host that stops reading never holds the step
  up: above 1 MiB waiting, the step's pipe is paused, and a host that takes nothing for 30 s, or
  whose pipe fails, is written to no more, while the file still gets everything. Two more modes,
  run through the same root `exec`, read it: `--alive <run> <label>` finds the step's wrapper in
  `/proc` (all four of its uids root's, and its arguments this script, that run and that label,
  so a process the step started cannot pass for it) and prints how long it has run, its timeout
  and the proxy it was given, or `null` (any other exit is a failure to ask, never "none"); `--wait <run> <label>` copies the step's output from its first byte,
  following it until the wrapper ends, and only the wrapper ending ends it, so a step cannot end
  the wait early or write its own end. The host asks these only of a container whose image also
  carries `dev.lushly.loam-os.step-wait`, on top of what the kept codes need.
  When the rebuild finds a run whose every earlier step kept 0 and whose next step's wrapper is
  alive, on a busy machine that names it last and that nothing holds (no stop asked for or
  unconfirmed, no deferred settle), it hands the run back to the supervisor instead of stopping
  it (`data.resumed`). The supervisor makes the run's log again from the machine (the checkout,
  then each ended step, noting where each starts and ends once it is in place) in a new file put
  in place of the old, reads the tree of the run's head from its mirror for the run's `tree`,
  starts the relay again on the port the step was given (the relay retries a port still held for
  5 s), follows the step with what is left of its timeout (the time since the rebuild found it
  counts too, and a step already past it gets the supervisor's minute of grace to copy what it
  wrote), and then runs the later steps as usual. A relay that does not start again leaves
  the step running with no network, and a failure of a step whose policy names hosts is then the
  host's; a step can hold its own port once its first relay ends, so that is a failure it can
  make the host's, retried like any. A followed step that ends with no kept code in its timeout's
  last 10 s is `timed-out`. The run's last restart stops what its steps left running, as for any
  run. A log that cannot be made again (an earlier step's output gone, a disk error) sends the run
  back to the rebuild, which settles it `lost` (`host-restarted`) and stops it, and does not take
  it up again. What the restarted host cannot know is left out or taken from its own
  configuration: the earlier steps' records carry their log offsets and codes, not their
  `durationMs`, `connections` or `hostEnv`, and the followed step's `hostEnv` and policy are the
  configuration's at the restart, not read from the machine. The kept output lives in the
  container's own layer, which the supervisor's disk measure counts, so a step's output counts
  against its machine's disk; replacing the container removes it. Anything else (a step before
  that failed, one with no kept code, an older image, Podman) is settled as below.
  `real_resumed_step` kills a `docker exec` of the wrapper mid-step and takes the step up again on
  Docker.
- **What it settles.** Once the runtime answers, each run in flight that no supervisor of this
  host holds is settled. From the exit codes the runtime kept of every step its record names, it
  is marked `recovered: true`: `failed` at the first step that exited non-zero (the branch's
  fault), or `passed`, but only with evidence the host would have passed it, measured then: the
  machine within its size's disk (the writable layer and its own volumes, as the supervisor
  measures them) and no process killed at its memory limit since its container started. A last
  step can exit 0 after it wrote past the quota, which the supervisor finds at the step's end and
  no kept code shows, so a machine over its disk is `over-limit` (`limit: "disk"`, the branch's),
  and one that saw a kill, that cannot be measured, or whose quota is unknown (a record that kept
  no limits, of a size since removed), is `lost`. A record that names no step is never settled
  from kept codes, and neither is a pass of one with a step that names a pass line: a kept 0 does
  not say the step printed it (#3475). Otherwise the run is `lost`, `fault: "host"`, its `reason`
  saying why its end was not seen: `host-restarted` after a start, `runtime-unreachable` when the
  runtime did not answer as it ended, `machine-stopped` when its container was found stopped after
  a step failed (the engine restarted under it, though it answered again at once, or the container
  was removed), `checkout-failed` when its checkout failed for a reason the host did not itself
  decide while the runtime and its container both answered (M1 step 8), or `settle-refused` when the host's own record of its end was refused for good. A
  run the host itself ended over a limit, or timed out at its own deadline, is never one of these:
  it saw that end, and a timeout stays `timed-out` (the owner's decision: no automatic run again).
  Never `passed` on what was not seen, and `run-wait` on it is woken as each run is written and
  returns at once. What the run left running is stopped from outside, which also starts a
  container the computer's restart left stopped; a stop the engine refuses leaves the machine
  `broken`, written before the run's end, so no later rebuild finds it busy with nothing running
  and frees it. A stop is refused only when a second try fails too while the runtime answers: one
  that fails because the runtime went away, or whose container could not be inspected, leaves the
  run `running` and the rebuild due, to be tried again, and one dropped connection is no refusal.
  Neither is a confirmation, though: each holds the run and its machine as soon as a try fails,
  before the runtime is asked whether it went away and before a second try, so a host that stops
  in between keeps the hold; and a stop that takes at its second try or a later rebuild releases
  nothing. A hold the rebuild finds on only one of the two records (a write that stopped half way)
  it puts on the other (#3675). A machine whose container the runtime no longer has is
  `broken`, its reason saying to destroy it, and a hold on it is released once an inspection by
  its name answers there is no such container, since nothing of it can run
  ([Held machines](#clearing)); one left `busy` with no run running has whatever is
  left in it stopped and is `ready` again, unless it is held: a stop the rebuild delivers is no
  proof the container is gone, so a held machine stays held, for an operator's destroy. A machine whose container carries the host's label and
  no workspace's id, made by a host from before M1 step 8, is neither: it is not this host's to
  read, stop or remove, and not gone either, so the rebuild leaves the machine as it was, held (a
  stop still to carry out stays to carry out, a run in flight stays `running`), and warns
  `CONTAINER_UNOWNED` naming the container, with `unowned[] { machine, container }` in its
  report. **Upgrading a host to M1 step 8:** drain or destroy its machines first; one left over
  stays held until its container is removed with the runtime (`docker rm --force <name>`) and
  the machine destroyed with `machine-destroy`. `run-stop` holds to the same rule, and every stop the
  host makes goes one way (`runtime::stop_container`): `run-stop`, the rebuild, `run-start`'s
  restart of a stopped machine, and the supervisor's own (a step's boundary, a limit, a timeout,
  and its retries after a stop it was told of). The container is inspected by name and restarted
  by the id that inspection answered, only when it carries this workspace's id; the runtime's
  restart takes nothing else (`Runtime::restart` takes an `OwnedContainer`, which only that
  inspection makes), so no container is restarted by its name. A restart of this workspace's own
  container, by the id its inspection answered, is safe to repeat: a second one is wasted, never
  wrong. So the supervisor does not try to prevent one (`src/supervisor/stop.rs`): a running
  step's cancellation, its timeout and a disk breach each ask for a restart (only a disk breach
  is found while a step runs; a memory kill is told after a failed step exits), the runtime's
  `run_step` ends only the step's `exec` at its timeout, and the next step's start and the run's
  end restart the container again whatever an earlier stop did, a cancelled run's included: once its worker
  has finished, the run's last restart is of the very container its steps used, by the id its
  checkout's inspection answered (`runtime::stop_same`), whatever run the machine names last; a
  container gone, or another at the name (a later run made it again), counts as done, so a later
  run's container is never touched, and a machine a destroy has settled is left alone (a test
  admits and stops a second run before the first run's leftover process starts, and sees it
  ended); so a process a slow `exec` started after one restart is still
  ended (tests start a step's process after its stop, at a timeout and after a `run-stop` with a
  normal exit, and see nothing outlive the run). What must not happen is a restart for one step landing on the next: every
  restart (the watcher's, the timeout's, `run-stop`'s, the step boundary's, the run's end) runs
  under the machine's own step guard and names the step it is for
  (`Supervision::restart_for_step`), and each step begins under that guard, so one for a step that
  is no longer current, or a run that has moved on, is dropped (a test asks for a restart for the
  first of two steps once the second has begun). The supervisor's restarts and step
  starts hold the guard alone, not the host's shared lifecycle lock, so one machine's slow restart
  holds up no other machine's step (#3409); `run-start`, `run-stop`, `machine-destroy` and the
  remake of a machine's `work` take the guard before the shared lock, never after it, and a
  failed stop's hold takes the shared lock only for its records' writes. Two kinds of restart
  still run under both: `run-stop`'s own, and the supervisor's of a run already stopped from
  outside, which has left the active index `run-start` admits against, so a start (in that
  machine, or one whose policy conflicts) that comes while that restart is under way waits for
  its outcome to be held. One that comes between the `run-stop` and the worker's last restart is
  not held up, as before #3409; the next run's remake of `work` removes the container in any
  case. A
  slow one of those can delay another machine's `run-start` or `run-stop`, though not its steps;
  the rebuild, under the shared lock, waits for them. What asked first decides the verdict: a breach
  recorded before the timeout is `over-limit` and not `timedOut`, and a timeout seen before any
  breach is `timed-out`, whatever a later measure finds. A stop that fails for a reason that may
  pass is tried again at the watcher's next look (every 200 ms) once its wait is over, 100 ms at
  first and doubling to at most 2 s, ownership checked each time, until it is confirmed or the
  container is shown not this workspace's; once the step has ended it is tried at most four more
  times. The first try that does not go ahead, refused or not confirmed, holds the run and its
  machine on their records at once, while the step may still run, and so does a step whose
  runtime reports it could not stop it at its timeout (`run_step`'s own stop) (#3675). A stop that took never
  releases a hold an earlier one left
  ([Held machines](#clearing)): the run's last restart, a later step's, a retried `run-stop` and
  the rebuild's all leave it, and only a destroy or the rebuild that confirms the container gone
  releases it. Why a stop did not go ahead is kept on the run apart from its
  verdict, as `stop { code, message }` in `run-get` and `run-wait`: `CONTAINER_FOREIGN` or
  `CONTAINER_UNOWNED` for a container that is not this workspace's, and `STOP_UNCONFIRMED` with
  the runtime's error for one it never confirmed. The first reason seen is kept, by each step's stop
  too (a quota stop's `CONTAINER_FOREIGN` stays when a timeout's stop then fails another way), and
  across every handoff: `run-stop` writes it on the run, a later settle merges it, a run let go to the rebuild
  (a checkout whose stop failed) hands it over, which a `run-stop` before the rebuild keeps too, and the machine's record of the end the host saw
  (`settling`) carries it across a restart (tests for each). An inspection that fails says
  nothing of whose it is: a destroy answers `RUNTIME_UNAVAILABLE` (retryable, no removal advice)
  and the rebuild is tried again, each with the hold kept. One with none
  is from before the upgrade (`CONTAINER_UNOWNED`, the advice above); one with another
  workspace's id is that workspace's (`CONTAINER_FOREIGN`, which names it and says to resolve it
  there, never to remove it here); one with no Loam OS label at all is not Loam OS's, and never stopped or removed (while it is at the name nothing shows the machine's own container gone, so the machine stays held). A stop of a run on any of them is held unconfirmed, and a
  retried stop answers the warning and keeps the hold. A destroy that cannot confirm the
  container gone while a run's stop is held on it records nothing destroyed: the machine stays
  `broken` with its container's name and the hold, and a destroy once the container is gone
  finishes (a test destroys, removes the container by hand, and destroys again). Tests start a host over such a container, one
  machine with a stop still to carry out and one with a run in flight, see both held, and stop
  the run and retry a held stop. A `ready` machine whose container is gone with nothing
  in flight needs no rebuild: `run-start` asks the runtime after that one container, records the
  machine `broken` when the runtime answers it is gone (so `machine-get` says so and the branch's
  next `machine-create` replaces it) and refuses with `MACHINE_NOT_READY` (`details.container:
  "missing"`, a suggestion that names `machine-destroy`) before anything runs, as
  `machine-inspect` does; one an engine's restart left stopped (every container, after a restart
  of the runtime's own computer) is started again from outside, as a stop does, and the run goes
  on, unless it is gone by then, which is the same as gone.
- **What a runtime keeps.** Docker and Podman keep no exit code of an `exec` once the host's
  process that waited for it is gone; the codes and outputs the host reads after a restart are the
  step wrapper's ([#3262](https://github.com/lushly-dev/afd/issues/3262),
  [#4464](https://github.com/lushly-dev/afd/issues/4464)), so on Podman, or with an image without
  the wrapper, every run in flight at a restart is lost. The fake runtime keeps codes and running
  steps directly, which the harness's scenario 10 and `tests/it/recover.rs` use.
- **The journal's intents with no outcome** (Umbel D224), after a start: each `machine-create`
  and `run-start` intent is tied to what it made by its call's dispatch id, which a machine's
  record now keeps as a run's does (`records::machine_of_dispatch`, `records::run_of_dispatch`).
  A `machine-create` whose machine has no record stopped between the runtime and the record, so
  what carries its dispatch id as `dev.lushly.loam-os.made-by`, which `machine-create` puts on the
  container and all three of the machine's private volumes (`runtime::MADE_BY_LABEL`) beside the workspace's own
  label, is removed, unless a record names it: the rebuild asks for both labels, so it never
  touches another workspace's machines on the same
  runtime, made by calls of their own host's. `machine-create` itself draws another id when
  the runtime already has an object of a drawn id's names, this workspace's or another's, mounts as the machine's own only the
  volumes its own call made (a host that made one of those names since the draw looked does not
  lend it), and a create that fails part way
  removes only what carries its own call's dispatch id, so neither a name collision nor its
  rollback can take or remove another workspace's machine. A removal the runtime refuses leaves the
  rebuild due, to be tried again. One whose machine is recorded had finished. A `run-start` with no
  run started nothing, and the machine it had marked busy is freed as above; one that changed
  nothing needs no rebuild. The rebuild's result lists each intent, what it made and what was
  removed for it. Umbel reports the same intents at every start and never compacts its
  write-ahead file, so a create whose machine has no record asks for a rebuild at each later start
  too: that one finds nothing of it left, changes nothing and projects no event, and its buffered
  entry is the only trace.
- **While the runtime cannot be reached**, `machine-create`, `run-start` and `machine-inspect` are
  `RUNTIME_UNAVAILABLE` (retryable), and a run in flight stays `running`: a step's `exec` ends when
  its engine goes away, so a run that did not pass while `version` does not answer, or whose
  container is stopped (read before the supervisor's own stop, which would start it again), is
  not taken as ended. The supervisor leaves it to the rebuild and calls `host-recover` again,
  which is refused with `RUNTIME_UNAVAILABLE` until the runtime answers, then settles it as above:
  a beat (5 s) after the first refusal, the wait doubling after each to at most a minute, so an
  hour without the runtime is a few dozen refusals in the journal; it prints a line when the
  refusal begins or changes and when the rebuild runs, not on every try.
- **`host-status`** has `host.restartedAt` when this host started over records an earlier host
  left with something in flight (a run `running`, a machine `busy`), said at the start's rebuild
  even while the runtime does not answer, or when that rebuild removed what a crashed create left.
  A host that started with nothing to account for has none, and neither does one whose only
  reason to rebuild was an old intent that left nothing.
- **When the journal cannot be written** (Umbel's required mode, built in steps 1, 3 and 4):
  `machine-create` and `run-start` are refused with `JOURNAL_UNAVAILABLE` (retryable) before their
  handler runs; `run-stop`, `machine-destroy`, `run-settle` and `host-recover` are carried out and
  their entries held, and written in order before the next entry once the journal takes writes;
  entries for reads and refusals are dropped and counted. A test stops a run and destroys a
  machine with the journal down and finds both entries written, in order, after it returns.
  `journal.writable` is the last write-ahead write's, so it says `true` again once a start's
  intent has been written.
- **A stop or an end whose record cannot be written** (the records share the state directory's
  disk with the journal). `machine-destroy` removes the runtime's objects before it writes the
  record and answers `RECORDS_UNWRITABLE` (retryable), and a repeat finishes it; `run-stop` stops
  the steps from outside before it writes, the same way. A stop the runtime does not confirm
  (`STOP_UNCONFIRMED`), or one whose machine's record cannot be read (`RECORDS_UNREADABLE`, the
  stop not tried and the run's supervisor not told of it, so a repeat carries it out), is kept on the machine's record (`stopPending`),
  which stays `busy`, and a
  rebuild is asked for: once the runtime answers, it stops what is left, and the machine stays
  held until an operator destroys it ([Held machines](#clearing)), so a run the supervisor had let
  go of, with no supervisor to stop it again, never leaves processes in a machine said to be
  `ready`. The supervisor's own stop at a run's end that the runtime does
  not confirm is the same (`run-settle`'s `unstopped`): the stop is on the machine's record before
  the run reads as ended, so no stop of the ended run can free the machine first, and with the stop
  goes how the host saw the run end (`settling`: its state, fault, failed step, limit and reason),
  in the same write: a host that restarts between that write and the run's own settles the run by
  it, never as `lost`, so a timeout the host saw stays `timed-out`. A `run-stop` whose stop the
  runtime did not confirm remembers so before it writes anything, until the hold is on the
  machine's record, and `run-settle`, under the lock the two share, holds the machine for any
  settle of that run, even one its supervisor built while the stop was still open: so even when
  the machine's record cannot be written then, no settle frees it. A rebuild stops each container once, and a container it has
  stopped for a run is not stopped again as a busy machine's. A machine's
  record names the run that last took it (`lastRun`), so a settle that comes after the machine has
  taken a later run, whose start replaced its container, holds nothing, however close the two
  starts were.
  The supervisor tries a run's `run-settle`
  five times, 2 s apart, then holds it and calls it again on each beat until the record takes it
  (one a run in flight, so at most one a machine); a rebuild of the same host never takes a run it
  holds as lost. If the host restarts first, the start's rebuild finds the run in flight and
  settles it as above. A `reason` is cut to the 2,000 characters `run-settle` takes, so no error's
  length can have the supervisor's record refused; one refused for another reason that a repeat
  does not change is left to the rebuild, as `settle-refused`.

## Records

The host keeps a record of every machine and run it made, in the workspace's state and apart from
the journal: `state/loamos/records/machines/<id>.json`, `state/loamos/records/runs/<id>.json`,
and per-machine indexes at `state/loamos/records/by-machine/<id>.json` and
`state/loamos/records/active/<id>.json` (so per-machine looks read only that machine's own runs),
plus checkpoint records at `state/loamos/records/checkpoints/<id>.json` (M2 step 2, `#4874`,
holding `id`, `repository`, `head`, `base`, `image`, `digest` — a deterministic tree
metadata-manifest SHA-256 digest over relative path, type, size, mode, mtime and symlink target,
not a full byte-content hash — `sizeBytes`, `volumes`, `machine`, `run`, `dispatchId`, `createdAt`,
and `state`).
They outlive the process, so a restart rebuilds from them and the runtime
([Restart](#restart-and-a-journal-that-is-down)). Each record is one JSON object with `v: 1`, in
the camelCase the commands return, and an unknown field or another version is an error that names
the file.

A `digest` recorded before [#6285](https://github.com/lushly-dev/afd/issues/6285) cannot be compared
with a later one: the older digest did not say which values belonged to which file. Older records
keep the digest they have.

A write goes to a temporary file beside the record (`.<id>.json.<pid>.<n>.tmp`), is synced, and is
renamed over the record; on Unix the directory is synced too. A crash therefore leaves the old
record or the new one, never a torn one, and a temporary file it leaves is never read as a record.

Why this layout, and not one file of lines or a database:

- **A crash cannot tear a record.** A rename replaces a file in one step on Linux, macOS and
  Windows. An appended log would need the torn-line handling Umbel's write-ahead file has, and a
  compaction it does not have yet.
- **A write touches one record.** A run's record changes at each step's end, and a machine's at
  each run; rewriting a whole file of every record on each change would grow with the host's
  history.
- **Keeping time is a file's age.** `host-prune` removes an expired record by removing its
  file, with no compaction.
- **No second store.** The records are few (a lane makes a handful of machines a day) and read
  whole. An embedded database would add a dependency and a schema to migrate for no query the host
  needs, and Umbel's own stores belong to spaces and plugins with grants, not to the host's state.
- **An operator can read them** with any JSON tool when the host is down.

One host process writes them: callers reach the running server (step 10), and within it a write
excludes reads.

They share the state directory's disk with the journal. The proposal asks for space reserved apart
from the journal's ([The record](../../docs/features/active/loam-os/loam-os.proposal.md#the-record)),
and a separate directory does not reserve it: a full disk fails both. Stopping still works then:
step 7 carries out a stop before its record and writes the record when the disk takes it
([Restart](#restart-and-a-journal-that-is-down)).

## The scenario harness

`tests/it/scenarios.rs` runs all 18 feature scenarios (`m1` and `warm`,
`docs/features/active/loam-os/scenarios/`) in process, as Umbel's ideas plugin runs its own. Each
file gets a fresh host built by `install`, seeded from its fixture merged over the fixture's
`base` (`tests/it/support/fixture.rs`): the configuration in `umbel.toml`, a stopped clock at the
fixture's `now`, and fakes for the runtime, the git source and the records. Umbel's journal is
real; only the storage under its policies is faked, so it can fail writes as a full disk does.
Every call is the test actor's.

`SCENARIOS` holds how far each file runs before it reaches a command or behaviour not built yet,
and the step after that must not pass, so a step that builds one has to move its row. A step whose
command is built, whose earlier steps are not, and which reads nothing they returned also runs
alone against a fresh host. `fixture::PARTS` names what the harness does with each part of a
fixture, or the step that will use it, and a test fails on a part it does not name. CI runs the
harness when the scenarios or fixtures change.

## Run it

```sh
cd endpoints/loam-os
cargo build --release
mkdir -p ~/loam-os && cp examples/umbel.toml ~/loam-os/   # then edit the image digest and paths
./target/release/loam-os --workspace ~/loam-os call workspace-doctor   # in this process
./target/release/loam-os --workspace ~/loam-os serve --http --bind 127.0.0.1:7420 &  # MCP on loopback
./target/release/loam-os --workspace ~/loam-os call host-status       # sent to the host
```

`host-status` drives the runtime through `docker` or `podman` with fixed arguments (`version`,
`ps`, `volume ls`), never with a caller's input. `machine-create` and `machine-destroy` call the
rest of `CliRuntime` (`volume create`, `volume inspect`, `create`, `start`, `rm`, `volume rm`, `system df`), and runs call
`exec`, `cp`, `restart`, `top`, `container inspect --size` and `stat`, `df` and `cat` through
`exec`, and each step's relay through `exec --interactive`. `host-prune` calls `ps`, `volume ls`,
`rm`, `volume rm` and `system df`, as those do, and the mirror's `for-each-ref` and `update-ref
--stdin`: the mirror's run against real `git` in every test run, and the runtime's against
Docker 29.10.1 in `real_exit`'s scenario 16 (2026-12-04). The machine and
run commands' calls ran against Docker 29.9.3 on
the Windows machine on 2026-11-28 in `real_runtime` and on 2026-11-29 in `real_limits`, on the
M0 session image with the mount paths added, and on 2026-11-29 in `real_network` on step 6's
image; the mirror
and the checkout's `git` commands also run against real `git` in every test run. Only Docker has been run so far: 29.9.3 on the Windows machine, 29.10.1 on Linux, and
29.5.2 in Colima on the lane host, where the launchd service from the image runbook ran
too (both 2026-11-26). The Podman path is the same command line and has not been tried on a Podman
host.

The command line is Umbel's (`loam-os --help`). [`examples/umbel.toml`](examples/umbel.toml) is
a complete workspace, and `schemas/config.schema.json` says what each key of
`[plugins.loamos.config]` means. Building the session image and pinning it is in
[the image runbook](../../docs/operations/loam-os-image.md).

## Check it

```sh
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --no-fail-fast --locked
```

This unit is its own Cargo workspace with a committed `Cargo.lock`. It builds Umbel's crates by
path, on the toolchain Umbel pins. CI runs it in `umbel.yml`'s `loam-os` job whenever it (its
session image's relay and container file among it, which its tests read), Umbel or the afd crate
changes.
