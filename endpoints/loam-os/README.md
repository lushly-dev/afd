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
  are read live from Umbel's `JournalHealth` handle. `capacity.usedGb` stays `null` until M1
  step 5 measures disk inside the runtime's virtual machine.
- The machine commands (M1 step 3) and the run commands with their supervisor (M1 step 4),
  below.
- Configuration checks in `workspace-doctor` (`plugins.config_checks`). These catch an image not
  pinned by digest, a repository naming an image or size that does not exist, disk too small for
  the most machines of the largest size, a default time to live over its maximum, a mount path
  that is not absolute or is used twice, a secret pattern that is not a regular expression, and a
  runtime that does not answer (a warning).
- Each command's journal policy (`JOURNAL_POLICIES` in `src/lib.rs`): what starts something is
  `required` (`machine-create`, `run-start`), what stops something `buffered` (`machine-destroy`,
  `run-stop`, `run-settle`), and reads `droppable` (`host-status`, `machine-get`, `machine-list`,
  `run-get`, `run-wait`, `run-log`); a test fails when a command in the manifest has none. A
  required call's intent is written before its handler runs and keeps the input keys its
  manifest's digest mode keeps (Umbel D224), so `machine-create` keeps only `repository`, `for`,
  `image`, `size` and `ttlMinutes`, and `run-start` only `machine`, `head` and `base`, none of
  which can hold a secret; a test holds every required command's kept keys to that list
  (`REQUIRED_KEEP_ALLOWED`), and another pins the list itself. `install`
  builds the host the same way for the binary and the tests, and the host's own calls (the
  supervisor's and the reaper's, from M1 step 4) go through `call_as_service`, so each has a
  dispatch id (D221).
- The records of machines and runs (`src/records.rs`, below).
- The `Runtime` trait (`src/runtime.rs`): make and remove labelled containers and volumes, run a
  step and report its exit, kill a run's processes from outside, copy a file in and an output
  out, and read usage and disk.
  `CliRuntime` drives the Docker or Podman command line with each value as an argument of its
  own, never through a shell, and is tested against stand-in scripts. That holds for a program;
  a `runtime.command` that is a Windows batch file runs under `cmd.exe`, which Rust escapes the
  arguments for. A machine's container gets no network, no capabilities, no new privileges, no
  core files, an init process that reaps orphans and 2 GB of shared memory for Chromium, and is
  never pulled: its image must be on the runtime already. Its idle first process is
  `/usr/bin/sleep` by its path, since a restart (every stop from outside) starts it again and the
  image puts directories the machine's user owns first on `PATH`. The `Source` trait
  (`src/source.rs`) is where a repository's commits come from, and `GitMirror` is the host's bare
  mirror of each repository that fills it.

There is no fake in `src/`: the fakes live in the test tree (`tests/it/support/fakes.rs`), so the
shipped binary has one runtime and one configuration schema. `machine-inspect`, `host-prune`
and `checkpoint-*` arrive in the later steps of M1 and in M2
([the M1 plan](../../docs/features/active/loam-os/m1.plan.md)).

The plugin drives the runtime's command line with no `http` grant, and what a caller gives
reaches it only as arguments of their own, never through a shell (Umbel D226, the owner's
decision of 2026-11-28). The commands that change something on the runtime declare the `external`
effect, so `plugin-show` and the doctor show it.

## Machines

A machine is a container and two volumes of its own on the runtime, each labelled with the
machine's id, and the record the host keeps. `src/machines.rs` holds the four commands; every
input is a closed object, so an unknown field (a host path, an environment variable, a
privilege) is a `VALIDATION_ERROR`, and every refusal carries a suggestion.

- `machine-create` takes `repository`, `for` (the branch), and at most an `image`, a `size` and a
  `ttlMinutes` from what the operator configured. It checks, in order: the repository
  (`REPOSITORY_NOT_ALLOWED`), the image (`IMAGE_UNKNOWN`, or `HOST_CONFIG_INVALID` for one not
  pinned by digest), the size (`SIZE_UNKNOWN`) and the time to live against `ttl_minutes.max`
  (`VALIDATION_ERROR`); then the branch's machine. The same image and size return it with
  `created: false` and no event, even on a full host; another image (or the same name on a new
  digest) or size is `ALREADY_EXISTS`, naming it in `details.machineId`; a `broken` one is
  destroyed and replaced. Then capacity: `HOST_FULL` (retryable) for the count of machines not
  destroyed, and for disk when `capacity.disk_gb` minus what the runtime reports for labelled
  objects is under `min_free_disk_gb`. Until step 5 measures the runtime's whole disk, that is all
  the host counts, so scenario 16's nearly full host is not refused yet. An unreachable runtime is
  `RUNTIME_UNAVAILABLE` (retryable). A create that fails part way removes what it made, and names
  anything it could not remove.
- The runtime's disk measure (`system df`) took 23.5 s cold on Hero, and a compiled call's
  deadline is 25 s, past which the caller gets a non-retryable `OUTCOME_UNKNOWN`. So the host
  keeps its last measure (`src/disk.rs`): one under a minute old, taken since the host last made
  or removed anything, is used as it is; otherwise a new one starts on a thread of its own, and
  `machine-create` waits for it at most 8 s, outside the lock, then uses the last measure (marked
  `measureStale` in a refusal's details) or, with none yet, makes the machine with a
  `DISK_UNMEASURED` warning. A repeat is answered before any measure, and `machine-destroy`
  never takes one: its `freedGb` comes from the last measure, `null` with none.
- The container is made idle with the image by digest, the size's processors and memory, no
  network, no capabilities and no new privileges, as `CliRuntime` always makes one, under the
  operator's `machine.user` (the image's own when unset), with the volumes at the operator's
  `machine.mounts` paths (`/loam/work`, `/loam/build` and `/loam/downloads` by default, which
  the session image makes, owned by `agent`, so a new volume mounted there is the user's). `work` and `build` are the machine's own. `downloads`, the package
  caches, is one volume per repository (`loam-os-cache-<repository>`, labelled `cache`), shared by
  its machines until M2 retires it (the proposal's [Warm starts](../../docs/features/active/loam-os/loam-os.proposal.md#warm-starts-m2));
  `host-status` counts a configured repository's cache as listed.
- `machine-get` returns the machine (`credentials: []`, `network.default: none`, its mounts,
  limits and expiry), its last ten runs and `runsTotal`, and once destroyed `destroyedBy` and
  `reason`. The draft's `processCount` and `usage` wait for the steps that measure them (5 and 9).
- `machine-list` filters by `repository`, `for` and `state` (`active` is every state but
  `destroyed`) and pages by id with `limit` and `cursor`.
- `machine-destroy` removes the container and the machine's own volumes, keeps the shared cache
  and the records, and says what it removed and freed. Again, it changes nothing
  (`changed: false`, no event). A machine with a run active is `RUN_ACTIVE` unless `force` is
  true, which cancels the run's record.
- Records that cannot be read or written are `RECORDS_UNREADABLE` and `RECORDS_UNWRITABLE`, both
  retryable, and a repeat finishes the work: a destroy removes the runtime's objects, then ends
  the runs it cut short, and only then records the machine destroyed. An id no record can have
  is `NOT_FOUND`. A make or a destroy holds the plugin's lock, so two calls never take one seat
  or make two machines for one branch.
- A host that stops between making a machine on the runtime and writing its record leaves a
  labelled container and volumes no record names. `host-status` counts them as unlisted;
  reconciling them with the journal's unsettled `machine-create` intent is step 7's, and removing
  them `host-prune`'s (step 8).
- A repository's shared cache is made again by every create and kept when it exists: Docker's
  `volume create` does that, and Podman's is given `--ignore` (untried on a Podman host).

Over MCP, the first-class tools are the proposal's eight (`host-status`, `machine-create`,
`machine-get`, `machine-destroy`, `run-start`, `run-get`, `run-wait` and `run-stop`), and
`machine-list` and `run-log` are reached through discovery. MCP's cap is eight first-class tools
and Umbel puts `workspace-show` and `event-list` first, so the eight need the operator's
`mcp.first_class_tools`, which the example sets; without it `run-wait` and `run-stop` are left
to discovery (Umbel D31, D45). The manifest's
`instructions` paragraph (Umbel D211) gives the order of calls, that every step names its
network policy, which run states are final and that `for` is a branch.

## Runs

`src/runs.rs` holds the run commands and `src/supervisor.rs` the supervisor that works each run.
A run is a record (`state/loamos/records/runs/<id>.json`), a log
(`state/loamos/logs/<id>.log`) and its outputs (`state/loamos/outputs/<id>/<name>`).

- `run-start` takes a machine (an id's shape), a full SHA-1 `head`, at most a full SHA-1 `base`
  (the mirror and the checkout use Git's default object format, so a SHA-256 repository is not
  offered), the steps (each a label of its own, an argument list, a network policy, at most a
  timeout and environment) and at most sixteen outputs (a name and a path). The keys its
  journal intent keeps are held to those shapes by the schema, which Umbel checks before the
  intent is written, so no credential can be kept there. It checks, in order: every string
  against the operator's `secret_patterns` (`SECRET_IN_INPUT`, before anything else, naming where
  the match was and never its value); the machine (`NOT_FOUND`, `MACHINE_NOT_READY` for one
  destroyed or broken, `RUN_ACTIVE` for one with a run); each step's label (unique), policy
  (`POLICY_UNKNOWN`), environment names (letters, digits and `_`) and timeout against
  `steps.max_timeout_seconds` (`VALIDATION_ERROR`); each output's path, relative
  to the workspace with no `..` (`OUTPUT_OUTSIDE_WORKSPACE`); the runtime (`RUNTIME_UNAVAILABLE`);
  and that the repository's configured source holds `head` and `base` (`HEAD_NOT_FOUND`,
  retryable when the source could not be read, did not answer within 10 s or its mirror is busy
  fetching for a run). With no `base` it is the commit the source's base branch points at, which
  the mirror's fetch then holds as its head. The supervisor's fetch and bundle each get 30
  minutes. It records the run
  `running` and the machine `busy`, and hands the run to the supervisor. Its journal intent keeps
  only `machine`, `head` and `base`, so a refused `run-start` writes its steps nowhere (a test
  reads the journal and the write-ahead file for them).
- The supervisor works each run on a thread of its own, one run at a time in a machine; a run
  stopped, or whose machine was destroyed, while it waited for the one before it runs nothing.
  On a machine that has run before it first removes the container and the `work` volume and
  makes both again, as `machine-create` made them, holding the lock `machine-create` and
  `machine-destroy` hold, so a destroy never lands in the middle of the remake, so nothing a branch wrote into its checkout's git
  directory or the container's home reaches the next run; `build` and the shared cache stay. It
  fetches `head`, `base` and the base branch from the repository's source into the host's bare
  mirror (`state/loamos/mirrors/<repository>.git`, the commits kept under
  `refs/loam/commits/<id>`), writes a bundle of what `head` and `base` reach, copies it into the
  container, and runs the checkout there as the machine's user before any step: `git init`, a
  fetch from the bundle, `head` checked out detached, and the base branch and `origin/<base
  branch>` set to `base` (`checkout_commands` in `src/source.rs`, with `GIT_CONFIG_GLOBAL` at
  `/dev/null` and `PATH` the image's system directories only). The mirror is never mounted. Once the first step has started, the host runs no
  `git` there. A test runs the checkout against real `git` and finds only objects `head` and
  `base` reach.
- Then each step, in the `work` mount, with its timeout (its own or the host's most) enforced by
  the runtime's call and by the supervisor's watch, which stops the step itself a minute past it.
  The run ends `passed`, `failed` (a step exited non-zero) or `timed-out`, naming the step in
  `failed` and `fault: branch`, unless after a non-zero exit the machine cannot be reached, which
  is `fault: host`; trouble of the host's (the mirror, the copy, the checkout, a step
  the runtime could not run) is `failed` with `fault: host` and a `reason`. `over-limit` is step
  5's and `lost` step 7's. A record that kept no fault reads as the proposal's rule says: the
  host's for a lost run and the branch's otherwise.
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
  `run-settle` needs a turn too, so waits must always leave one free: with every turn taken by
  waits, a settle waits for one of them to answer `waitExpired`. `run-log` pages through the whole log
  or one step's part of it by byte position, labelled `trust: "content"`. Every run command is
  journaled in digest mode, so no log line or output enters the journal.
- `run-stop` reads the run under the lock `run-start` and `run-settle` hold, so a stop that comes
  after its run ended never touches the next run in the machine. It stops the steps from outside
  (the runtime restarts the container with no grace), records the run `cancelled` and the
  machine `ready`, and says `changed: false` for a run that has ended. A stop the runtime does not confirm is still recorded, with a `STOP_UNCONFIRMED`
  warning, and the supervisor stops the steps again once it sees the stop.
- `serve` is built in the binary (`src/serve.rs`), not in Umbel's command line, so `main` holds
  the sealed host and runs the supervisor beside the server: `loam-os [--workspace <dir>] [--log
  <filter>] serve (--http [--bind <addr>] [--print-token] | --stdio)`. Every other verb is
  Umbel's command line, whose process runs no supervisor, so `run-start` there is
  `SERVICE_UNAVAILABLE` until M1 step 10 forwards the command line to the server. The binary's
  `serve` does not take Umbel's `--metrics-bind` or `--person-bind`, refuses `--print-token` in a
  hosted mode, gives requests in flight Umbel's 10 s grace after a stop (the supervisor stops at
  the signal, so a run then in flight is left `running` for step 7's recovery), and does not
  install Umbel's log output.
- `tests/it/real_runtime.rs` runs a machine and three runs against a real runtime, ignored by
  default: `LOAM_OS_TRIAL_IMAGE=<name>@sha256:<hex> cargo test --test it real_runtime --
  --ignored`, with an image that makes the mount paths. Its first run checks the refs and the
  object count of the checkout and plants a `post-checkout` hook, a `core.fsmonitor` setting
  and a global one; the second checks none of them reached it; the third is stopped from
  outside.

## Records

The host keeps a record of every machine and run it made, in the workspace's state and apart from
the journal: `state/loamos/records/machines/<id>.json` and `state/loamos/records/runs/<id>.json`.
They outlive the process, so a restart rebuilds from them and the runtime (step 7). Each record is
one JSON object with `v: 1`, in the camelCase the commands return, and an unknown field or another
version is an error that names the file.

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
- **Keeping time is a file's age.** `host-prune` (step 8) removes an expired record by removing its
  file, with no compaction.
- **No second store.** The records are few (a lane makes a handful of machines a day) and read
  whole. An embedded database would add a dependency and a schema to migrate for no query the host
  needs, and Umbel's own stores belong to spaces and plugins with grants, not to the host's state.
- **An operator can read them** with any JSON tool when the host is down.

One host process writes them: callers reach the running server (step 10), and within it a write
excludes reads.

They share the state directory's disk with the journal. The proposal asks for space reserved apart
from the journal's ([The record](../../docs/features/active/loam-os/loam-os.proposal.md#the-record)),
and a separate directory does not reserve it: a full disk fails both. Stopping must still work
then, so step 7, which builds the journal-down path, decides how `machine-destroy` and the
supervisor carry out a stop whose record cannot be written.

## The scenario harness

`tests/it/scenarios.rs` runs the feature's `m1` scenarios
(`docs/features/active/loam-os/scenarios/`) in process, as Umbel's ideas plugin runs its own. Each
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
./target/release/loam-os --workspace ~/loam-os call workspace-doctor
./target/release/loam-os --workspace ~/loam-os call host-status
./target/release/loam-os --workspace ~/loam-os serve --http --bind 127.0.0.1:7420   # MCP on loopback
```

`host-status` drives the runtime through `docker` or `podman` with fixed arguments (`version`,
`ps`, `volume ls`), never with a caller's input. `machine-create` and `machine-destroy` call the
rest of `CliRuntime` (`volume create`, `run`, `rm`, `volume rm`, `system df`), and runs call
`exec`, `cp`, `restart` and `stat` through `exec`. Those ran against Docker 29.9.3 on Hero on
2026-11-28 in `real_runtime`, on the M0 session image with the mount paths added; the mirror
and the checkout's `git` commands also run against real `git` in every test run. Only Docker has been run so far: 29.9.3 on Hero, and
29.5.2 in Colima on the lane host, `random`, where the launchd service from the image runbook ran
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
path, on the toolchain Umbel pins. CI runs it in `umbel.yml`'s `loam-os` job whenever it, Umbel
or the afd crate changes.
