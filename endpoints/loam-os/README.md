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
  when the measure has not answered within its wait.
- The machine commands (M1 step 3), the run commands with their supervisor (M1 step 4), the
  limits the supervisor enforces (M1 step 5), each step's network through the host's proxy
  (M1 step 6), what a caller can see of a machine and of the host's record (M1 step 9,
  [Seeing](#seeing)), and the rebuild after a restart (M1 step 7,
  [Restart and a journal that is down](#restart-and-a-journal-that-is-down)), below.
- Configuration checks in `workspace-doctor` (`plugins.config_checks`). These catch an image not
  pinned by digest, a repository naming an image or size that does not exist, disk too small for
  the most machines of the largest size, a default time to live over its maximum, a mount path
  that is not absolute or is used twice, a policy host that is not a lowercase host name, a secret
  pattern that is not a regular expression, and a runtime that does not answer (a warning).
- Each command's journal policy (`JOURNAL_POLICIES` in `src/lib.rs`): what starts something is
  `required` (`machine-create`, `run-start`), what stops something `buffered` (`machine-destroy`,
  `run-stop`, `run-settle`, and the supervisor's rebuild, `host-recover`), and reads `droppable` (`host-status`, `machine-get`, `machine-list`,
  `machine-inspect`, `run-get`, `run-wait`, `run-log`); a test fails when a command in the
  manifest has none. Every command is journaled in digest mode, keeping only the input keys
  `DIGEST_KEEP` lists ([Seeing](#seeing)). A
  required call's intent is written before its handler runs and keeps the input keys its
  manifest's digest mode keeps (Umbel D224), before anything is looked up, so what it keeps is
  the caller's to the letter, refused or not. It keeps only values of a fixed shape no caller can
  write words into: `machine-create` its `ttlMinutes`, and `run-start` its `head` and `base`,
  40 hexadecimal digits by the schema. Not a branch (`for`, #3166), nor a name (`repository`,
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
  arguments for. A machine's container gets no network ([Network](#network)), no capabilities, no new privileges, no
  core files, an init process that reaps orphans and 2 GB of shared memory for Chromium, and is
  never pulled: its image must be on the runtime already. Its idle first process is
  `/usr/bin/sleep` by its path, since a restart (every stop from outside) starts it again and the
  image puts directories the machine's user owns first on `PATH`. The `Source` trait
  (`src/source.rs`) is where a repository's commits come from, and `GitMirror` is the host's bare
  mirror of each repository that fills it.

There is no fake in `src/`: the fakes live in the test tree (`tests/it/support/fakes.rs`), so the
shipped binary has one runtime and one configuration schema. `host-prune` and `checkpoint-*`
arrive in the later steps of M1 and in M2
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
  network, no capabilities and no new privileges, as `CliRuntime` always makes one, under the
  operator's `machine.user` (the image's own when unset), with the volumes at the operator's
  `machine.mounts` paths (`/loam/work`, `/loam/build` and `/loam/downloads` by default, which
  the session image makes, owned by `agent`, so a new volume mounted there is the user's). `work` and `build` are the machine's own. `downloads`, the package
  caches, is one volume per repository (`loam-os-cache-<repository>`, labelled `cache`), shared by
  its machines until M2 retires it (the proposal's [Warm starts](../../docs/features/active/loam-os/loam-os.proposal.md#warm-starts-m2));
  `host-status` counts a configured repository's cache as listed.
- `machine-get` returns the machine (`credentials: []`, `network.default: none`, its mounts,
  limits and expiry), its last ten runs and `runsTotal`, and once destroyed `destroyedBy` and
  `reason`. A machine not destroyed also has `processCount`, the processes running in it beside
  its own idle ones, counted from outside (`top`), `null` when the runtime does not answer; and
  `usage { diskGb, peakMemoryGb }`, the disk at the supervisor's last measure and the most memory
  any run used, from the runs' records and, while the host runs, the supervisor's measures of a
  run in progress; both `null` before the first run.
- `machine-list` filters by `repository`, `for` and `state` (`active` is every state but
  `destroyed`) and pages by id with `limit` and `cursor`.
- `machine-destroy` removes the container and the machine's own volumes, keeps the shared cache
  and the records, and says what it removed and freed. It then trims the runtime's data disk on
  a thread of its own ([Limits](#limits)), so the destroy does not wait for it. Again, it changes
  nothing
  (`changed: false`, no event). A machine with a run active is `RUN_ACTIVE` unless `force` is
  true, which cancels the run's record.
- Records that cannot be read or written are `RECORDS_UNREADABLE` and `RECORDS_UNWRITABLE`, both
  retryable, and a repeat finishes the work: a destroy removes the runtime's objects, then ends
  the runs it cut short, and only then records the machine destroyed. An id no record can have
  is `NOT_FOUND`. A make or a destroy holds the plugin's lock, so two calls never take one seat
  or make two machines for one branch.
- A host that stops between making a machine on the runtime and writing its record leaves a
  labelled container and volumes no record names. `host-status` counts them as unlisted, and the
  next start's rebuild ties them to the journal's unsettled `machine-create` intent and removes
  them ([Restart](#restart-and-a-journal-that-is-down)); `host-prune` (step 8) removes any other.
- A repository's shared cache is made again by every create and kept when it exists: Docker's
  `volume create` does that, and Podman's is given `--ignore` (untried on a Podman host).

Over MCP, the first-class tools are the proposal's eight (`host-status`, `machine-create`,
`machine-get`, `machine-destroy`, `run-start`, `run-get`, `run-wait` and `run-stop`), and
`machine-list`, `machine-inspect` and `run-log` are reached through discovery. MCP's cap is eight first-class tools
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
  timeout, environment and a pass line) and at most sixteen outputs (a name and a path). The keys
  its journal intent keeps are held to those shapes by the schema, which Umbel checks before the
  intent is written, so no credential can be kept there. It checks, in order: every string against
  the operator's `secret_patterns` (`SECRET_IN_INPUT`, before anything else, naming where the
  match was and never its value); the machine (`NOT_FOUND`, `MACHINE_NOT_READY` for one destroyed
  or broken, `RUN_ACTIVE` for one with a run); each step's label (unique), policy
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
  or one step's part of it by byte position, labelled `trust: "content"`. Every command is
  journaled in digest mode, so no log line or output enters the journal ([Seeing](#seeing)).
- `run-stop` reads the run under the lock `run-start` and `run-settle` hold, so a stop that comes
  after its run ended never touches the next run in the machine. It stops the steps from outside
  (the runtime restarts the container with no grace), records the run `cancelled` and the
  machine `ready`, and says `changed: false` for a run that has ended. A stop the runtime does not confirm is still recorded, with a `STOP_UNCONFIRMED`
  warning, and the supervisor stops the steps again once it sees the stop.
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

## Limits

A machine's size gives it processors, memory and disk (M1 step 5). The runtime holds the first
two: the container is made with `--cpus`, and with `--memory` and `--memory-swap` both at the
size's memory, so it cannot swap past it. It holds no disk limit: Docker accepted
`--storage-opt size=1G` and a container wrote 1.5 GB past it (the M1 plan's
[What M0 measured](../../docs/features/active/loam-os/m1.plan.md#what-m0-measured-that-changes-the-plan)).
So the supervisor measures each machine while a step runs, every 15 s by default with one of
these measures in flight at a time, and once more when the step ends, on the run's own thread (a
measure through the engine takes 6.8 s or more on the Windows machine, so each step's end costs that much):

- **Disk.** A machine's disk is its container's writable layer and its own volumes, `work` and
  `build`. Past the size's `diskGb`, found by either measure, the step is stopped from outside
  and the run is `over-limit` with `limit: "disk"` and `fault: "branch"`, its reason naming what
  the breaching measure found. A machine's `build` keeps what a run wrote, so a later run of a
  machine that is past its quota is over it at once; the reason says to destroy it.
- **The shared cache is not counted.** The repository's `downloads` volume is written by all its
  machines and kept by a destroy, so counting it would put one branch's fault on what others
  wrote. Its growth falls to the host's disk reserve below, so a branch that fills it is stopped
  as the host's fault, which the lane requeues and pauses on for the operator, until M2 retires the
  shared cache. A cell's smaller size therefore needs room only for its own `work` and `build`.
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
  through `colima ssh`, as root with `sudo -n`: `du -sx` of each volume's directory under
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
  `host-status` and `HOST_FULL` add up the engine's own `system df`, with no free space to read.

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
the image instead (`AFD_DEPENDENCY_CACHE`, the [image's README](image/README.md)). Until M2 retires the repository's shared `downloads` volume, `run-start` refuses a concurrent run
on another live machine of the same repository whenever any step of either run allows a different
host set (`POLICY_CONFLICT`, retryable), including after an unconfirmed `run-stop` until the
runtime confirms termination or the machine is destroyed, so cooperating code under a narrower
policy cannot pass traffic through a socket or FIFO on `downloads` to a concurrent step under a
wider one. Because the shared cache volume is named `loam-os-cache-<repository>` on the container
runtime, this M1 guard coordinates machines within one Loam OS workspace/host — separate workspaces
must not share the same container runtime and repository name until M2 retires the shared cache.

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
  for `work`, `build` and `downloads` (the repository's shared cache). The machine's own idle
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
  calls, and the reaper's `machine-destroy` (step 8) as `reaper`; a test calls `machine-destroy`
  as the reaper will.
- **Every command is journaled as a digest.** Each manifest entry has `journal = { mode =
  "digest", keep = [...] }`, so an entry keeps its metadata and only those input keys, and never
  the result's data: `host-status` keeps none; `machine-get`, `machine-inspect`, `run-get`,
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
  was removed), or `settle-refused` when the host's own record of its end was refused for good. A
  run the host itself ended over a limit, or timed out at its own deadline, is never one of these:
  it saw that end, and a timeout stays `timed-out` (the owner's decision: no automatic run again).
  Never `passed` on what was not seen, and `run-wait` on it is woken as each run is written and
  returns at once. What the run left running is stopped from outside, which also starts a
  container the computer's restart left stopped; a stop the engine refuses leaves the machine
  `broken`, written before the run's end, so no later rebuild finds it busy with nothing running
  and frees it. A stop is refused only when a second try fails too while the runtime answers: one
  that fails because the runtime went away leaves the run `running` and the rebuild due, to be
  tried again, and one dropped connection is no refusal. A machine whose container the runtime no
  longer has is `broken`, its reason saying to destroy it; one left `busy` with no run running has
  whatever is left in it stopped and is `ready` again. A `ready` machine whose container is gone
  with nothing in flight needs no rebuild: `run-start` asks the runtime after that one container,
  records the machine `broken` when the runtime answers it is gone (so `machine-get` says so and
  the branch's next `machine-create` replaces it) and refuses with `MACHINE_NOT_READY`
  (`details.container: "missing"`, a suggestion that names `machine-destroy`) before anything
  runs, as `machine-inspect` does; one an engine's restart left stopped (every container, after a
  restart of the runtime's own computer) is started again from outside, as a stop does, and the
  run goes on, unless it is gone by then, which is the same as gone.
- **What a runtime keeps.** Docker and Podman keep no exit code of an `exec` once the host's
  process that waited for it is gone, so on them `kept_exits` is always empty and every run in
  flight at a restart is lost; only the fake runtime keeps codes, which the harness's scenario 10
  uses. Keeping them in the machine is [#3262](https://github.com/lushly-dev/afd/issues/3262). A
  step still running at a restart is not taken up again, as the proposal's The record asked:
  neither engine lets a new process wait for an `exec` another started.
- **The journal's intents with no outcome** (Umbel D224), after a start: each `machine-create`
  and `run-start` intent is tied to what it made by its call's dispatch id, which a machine's
  record now keeps as a run's does (`records::machine_of_dispatch`, `records::run_of_dispatch`).
  A `machine-create` whose machine has no record stopped between the runtime and the record, so
  what carries its dispatch id as `dev.lushly.loam-os.made-by`, which `machine-create` puts on the
  container and the machine's own volumes (`runtime::MADE_BY_LABEL`), is removed, unless a record
  names it; never the shared cache, which carries none, and never another workspace's machines on
  the same runtime, made by calls of their own host's. `machine-create` itself draws another id when
  the runtime already has an object of a drawn id's names, mounts as the machine's own only the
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
  rebuild is asked for: once the runtime answers, it stops what is left and frees the machine, so
  a run the supervisor had let go of, with no supervisor to stop it again, never leaves processes
  in a machine said to be `ready`. The supervisor's own stop at a run's end that the runtime does
  not confirm is the same (`run-settle`'s `unstopped`): the stop is on the machine's record before
  the run reads as ended, so no stop of the ended run can free the machine first, and with the stop
  goes how the host saw the run end (`settling`: its state, fault, failed step, limit and reason),
  in the same write: a host that restarts between that write and the run's own settles the run by
  it, never as `lost`, so a timeout the host saw stays `timed-out`. A `run-stop` whose stop the
  runtime did not confirm remembers so before it writes anything, until the hold is on the
  machine's record, and `run-settle`, under the lock the two share, holds the machine for any
  settle of that run, even one its supervisor built while the stop was still open: so even when
  the machine's record cannot be written then, no settle frees it before the rebuild's stop. A rebuild stops each container once, and a container it has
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
`state/loamos/records/active/<id>.json` (so per-machine looks read only that machine's own runs).
They outlive the process, so a restart rebuilds from them and the runtime
([Restart](#restart-and-a-journal-that-is-down)). Each record is one JSON object with `v: 1`, in
the camelCase the commands return, and an unknown field or another version is an error that names
the file.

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
and a separate directory does not reserve it: a full disk fails both. Stopping still works then:
step 7 carries out a stop before its record and writes the record when the disk takes it
([Restart](#restart-and-a-journal-that-is-down)).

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
./target/release/loam-os --workspace ~/loam-os call workspace-doctor   # in this process
./target/release/loam-os --workspace ~/loam-os serve --http --bind 127.0.0.1:7420 &  # MCP on loopback
./target/release/loam-os --workspace ~/loam-os call host-status       # sent to the host
```

`host-status` drives the runtime through `docker` or `podman` with fixed arguments (`version`,
`ps`, `volume ls`), never with a caller's input. `machine-create` and `machine-destroy` call the
rest of `CliRuntime` (`volume create`, `run`, `rm`, `volume rm`, `system df`), and runs call
`exec`, `cp`, `restart`, `top`, `container inspect --size` and `stat`, `df` and `cat` through
`exec`, and each step's relay through `exec --interactive`. Those ran against Docker 29.9.3 on
the Windows machine on 2026-11-28 in `real_runtime` and on 2026-11-29 in `real_limits`, on the
M0 session image with the mount paths added, and on 2026-11-29 in `real_network` on step 6's
image; the mirror
and the checkout's `git` commands also run against real `git` in every test run. Only Docker has been run so far: 29.9.3 on the Windows machine, and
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
