# Loam OS: status

Epic: [#2595](https://github.com/lushly-dev/afd/issues/2595).

Read this before the [proposal](loam-os.proposal.md). It records exactly what is done and what is
not, so an agent never has to scan the code to learn what is current. It follows the shape of the
[Patterns status](../../complete/patterns/STATUS.md).

## How to keep this file

- "Done" means merged to `main` with evidence linked. Anything else is "in progress" or "open",
  with what remains spelled out.
- Record how you verified it, the command or check, and the absolute date.
- Write down follow-ups that are not yet issues, with the date and who raised them. Link the issue
  when one exists.
- Never delete history. Mark an entry superseded and point to what replaced it.
- Each step has its own line in [Steps](#steps), made before the step starts. No sentence here
  says which steps are done or next.

## Status block

- **State:** active. Drafted 2026-11-21 as `proposed/agent-os` against `main` at `a91acface`,
  revised after five-reader path walks and two independent reviews ([#1912](https://github.com/lushly-dev/afd/pull/1912)),
  revised again on 2026-11-22 after a fresh end-to-end review against `main` at `39ca857fd`
  ([#2121](https://github.com/lushly-dev/afd/pull/2121)), and approved and promoted to `active/loam-os`
  by the owner on 2026-11-25.
- **Epic:** [#2595](https://github.com/lushly-dev/afd/issues/2595).
- **Decided by the owner:**
  - **2026-11-21:** commands first with no interface in M0–M3; a machine per session as the first
    form; authority outside the machine; a separate binary on Umbel's host library; a branch's
    validation run as the first workload; AFD inside a machine from M3 and not before; Umbel's
    journal rule and principle 11 bend for this binary; from M1 a cell may repeat a failed run in
    a machine of its own.
  - **2026-11-25:** named **Loam OS**; full desktop/OS UI beyond M5 built on AFD with a web-based
    Loam shell (no standalone headless-only product edition); all 18 jobs kept in proposed build
    order; lives in `afd` under `endpoints/` for M0–M4 (revisit splitting out at M5); minimal
    headless Ubuntu LTS base for M0–M4; hand-built digest-pinned images in M0–M1; no container
    runtime preference before M0 benchmarks; Linux-only validation including `coverage` (rely on CI
    for macOS/Windows); hook-free lane push in M1 via `main`'s verify-record check; Factory Gateway
    G4 amended at M1 exit. The proposal's [Decisions](loam-os.proposal.md#decisions) has the full
    table.
  - **2026-11-28:** for M1: the host plugin may drive the container runtime without Umbel's
    `http` grant, with step arguments passed as plain arguments, recorded as an Umbel decision, and
    step 3 starts; a step that times out is not re-run automatically, the branch is ejected; a
    cell's own runs get a smaller machine size on the lane host. The M1 plan's
    [Decided by the owner](m1.plan.md#decided-by-the-owner) quotes them.
  - **2026-12-02:** the Linux lane host's sizes, small while Loam OS is in development, since the
    host also carries the AFD lane and other sessions: `lane` 8 processors, 16 GB and 200 GB of
    disk; `cell` 4, 8 GB and 100 GB; `capacity.machines = 2`.
  - **2026-12-03:** pin the Linux lane host's first image on check run 2, which passed every step
    but tooling tests a network outage failed. The exception is for this pin only; the runbook's
    rule, an image is used only after `pnpm verify --all` on `main` passes in it, is unchanged
    ([2026-12-02: the Linux lane host](#2026-12-02-the-linux-lane-host)).
  - **2026-12-04:** a machine keeps only loopback; loam-web's `webrtc 'block'` probe, which
    cannot gather there, is what changes ([#4104 reproduced](#2026-12-04-4104-reproduced)).
  - **2026-12-06:** accepted the Factory Gateway G4 amendment proposed in
    [#4450](https://github.com/lushly-dev/afd/pull/4450) as worded, and held M1's exit until the
    idle-lane disk reading completed
    ([M1 exit](#2026-12-07-m1-exit-idle-lane-disk-reading-and-g4-acceptance)).
  - **2026-12-10:** for M2's lane (step 6): raise the lane host's `capacity.machines` to 3, with
    one checkpoint build at a time, once a build's free-memory readings show the headroom; a
    checkpoint runs `pnpm install` then `pnpm verify --all`, revisited if step 1's measurements
    warrant it ([the M2 plan](m2.plan.md#decided-by-the-owner)).
- **Built:** see [Steps](#steps); what has been measured is in
  [M0 measurements](#m0-measurements) (the Windows machine) and
  [M0 measurements on the lane host](#m0-measurements-on-the-lane-host).
- **Verification:** the initial scenario checks ran on 2026-11-22 at `d91d228a5` on Node 26.13.1.
  The [steps](#steps) link later checks and measurements. The M2 merge and dependency records
  were checked against GitHub and `main` at `25fd7dd5` on 2026-12-13.

## Steps

| Step | State | Evidence |
| --- | --- | --- |
| Draft the proposal | Merged in [#1912](https://github.com/lushly-dev/afd/pull/1912) | [`loam-os.proposal.md`](loam-os.proposal.md) |
| Write the jobs as scenarios | Merged in [#1912](https://github.com/lushly-dev/afd/pull/1912) | [`scenarios/`](scenarios/), 18 files, 131 steps |
| Check the scenarios | Run 2026-11-22, after the end-to-end review revision | [How the jobs were checked](#how-the-jobs-were-checked) |
| Walk the paths with readers who did not write them | Walked 2026-11-21 by three readers, one in each seat, a second pass by a fourth after the revision, and a walk of job 18 by a fifth | Proposal, [Walking the paths](loam-os.proposal.md#walking-the-paths) |
| Independent review of the proposal | Reviewed 2026-11-21 by two reviewers and revised; a focused pass then checked the fixes; end-to-end review merged in [#2121](https://github.com/lushly-dev/afd/pull/2121) | [How it was reviewed](#how-it-was-reviewed) |
| The owner cuts, adds and ranks the jobs, and answers the proposal's [For the owner](loam-os.proposal.md#for-the-owner) | Approved 2026-11-25; promoted to `active/loam-os` in [#2598](https://github.com/lushly-dev/afd/pull/2598) | Proposal, [Decisions](loam-os.proposal.md#decisions); Epic [#2595](https://github.com/lushly-dev/afd/issues/2595) |
| M0: stand it up | **Exited 2026-11-27** ([#2596](https://github.com/lushly-dev/afd/issues/2596)): all three exit criteria hold. `host-status` answers over MCP on the lane host and names the image by digest; `pnpm verify --all` on `main` at `f2d827efa` passed 171 of 171 steps in a fresh container from `loam-os-session@sha256:1403e876…`, in 7790 s (2 h 10 min; run 7); and the open M0 items and Umbel's outcomes are settled in writing below (Colima's start at a login, a follow-up outside M0's "settles", stays open). Before that, planned in [#2596](https://github.com/lushly-dev/afd/issues/2596) and not exited: on 2026-11-26 `host-status` answered on the lane host with the image by digest and the "Not verified" items were settled in writing, and `pnpm verify --all` on `main` did not yet pass there in full ([#2799](https://github.com/lushly-dev/afd/issues/2799)); see the exit row below. Still not exited on 2026-11-27: #2799 is fixed, and three more full runs each failed one step on an intermittent test, [#2855](https://github.com/lushly-dev/afd/issues/2855) once and [#2872](https://github.com/lushly-dev/afd/issues/2872) twice, both fixed since | Proposal, [M0](loam-os.proposal.md#m0-stand-it-up); [M0 measurements on the lane host](#m0-measurements-on-the-lane-host) |
| M0: Umbel's seams for the host, a server identity option and plugin configuration checks, and decisions D206 to D208 ([#2616](https://github.com/lushly-dev/afd/issues/2616)) | Merged in [#2629](https://github.com/lushly-dev/afd/pull/2629) | Umbel [decisions](../../../../endpoints/umbel/docs/decisions.md) D206 to D208 |
| M0: the host unit with `host-status`, configuration checks and a fake runtime ([#2617](https://github.com/lushly-dev/afd/issues/2617)) | Merged in [#2669](https://github.com/lushly-dev/afd/pull/2669) | [`endpoints/loam-os/`](../../../../endpoints/loam-os/README.md); `host-status` answered against Docker 29.9.3 (linux/amd64) on the Windows machine, 2026-11-26; the service files in the [image runbook](../../../operations/loam-os-image.md#install-the-host-as-a-service) are not yet run on any machine (superseded 2026-11-26: the launchd agent ran on the lane host, [M0 measurements on the lane host](#m0-measurements-on-the-lane-host)) |
| M0: the session image and its runbook ([#2618](https://github.com/lushly-dev/afd/issues/2618)) | Merged in [#2664](https://github.com/lushly-dev/afd/pull/2664). Built and checked on the Windows machine (amd64) 2026-11-26: `pnpm verify --all` on `main` at `4a5118f69` passes in it, 167 of 167 steps. Not yet built or checked on the lane host (arm64) (superseded 2026-11-26: built, pinned and checked there, [M0 measurements on the lane host](#m0-measurements-on-the-lane-host)) | [`endpoints/loam-os/image/`](../../../../endpoints/loam-os/image/), [runbook](../../../operations/loam-os-image.md), [M0 measurements](#m0-measurements) |
| M0: exit on the lane host ([#2596](https://github.com/lushly-dev/afd/issues/2596)): Colima on the lane host, the image built and pinned there, `host-status` and the service, `pnpm verify --all` in it, and what M0 settles | Run 2026-11-26 in [#2810](https://github.com/lushly-dev/afd/pull/2810), against the proposal's M0 exit and the "settles" it lists. `host-status` answers on the lane host and names the image by digest: holds. The open M0 items and Umbel's outcomes settled in writing: holds. `pnpm verify --all` on `main` passes in a container from the image: does not hold yet. Run 3, on `660ecec09`, passed 170 of 171 steps in 10600 s; the check failed on one test that fails every check on this host, from the disk's sync latency ([#2799](https://github.com/lushly-dev/afd/issues/2799)). The criterion holds when a full run passes. Re-run 2026-11-27 in [#2878](https://github.com/lushly-dev/afd/pull/2878) (the lane host's runs 4 to 6, 2 h 23 min to 2 h 26 min each): `host-status` still answers over MCP on `127.0.0.1:7420` and names the image by digest, and the check passed every time with #2799 fixed. Each run failed one step, and each failure was re-run alone. Run 4 failed the mail engine's CLI test, which passed every re-run, 30 times alone and 60 in its test binary ([#2855](https://github.com/lushly-dev/afd/issues/2855)). Runs 5 and 6 failed `loam-web`'s `P4-E9` keybindings test, which failed 4 of 20 alone with the container otherwise idle ([#2872](https://github.com/lushly-dev/afd/issues/2872)). Still does not hold: M0 waits for a full pass, and #2872 is the failure that recurs (superseded 2026-11-27 by run 7). Run 7, 2026-11-27, in [#2903](https://github.com/lushly-dev/afd/pull/2903): **holds; M0 has exited** ([run 7](#2026-11-27-run-7-the-exit-run-on-the-lane-host)) | [M0 measurements on the lane host](#m0-measurements-on-the-lane-host), [What is not verified](#what-is-not-verified), [runbook](../../../operations/loam-os-image.md#container-runtime-on-the-macos-lane-host) |
| M1: validation in a machine | **Exited 2026-12-07** ([#2925](https://github.com/lushly-dev/afd/issues/2925)): all five exit criteria hold (with `/dev-work/loam-os` compared against the 20:11Z reading), G4's amendment was accepted by the owner on 2026-12-06, and the idle-lane disk reading completed on the lane host at 2026-12-07 03:25Z with `machines.active = 0` ([M1 exit](#2026-12-07-m1-exit-idle-lane-disk-reading-and-g4-acceptance)). Planned in [the M1 plan](m1.plan.md) ([#2932](https://github.com/lushly-dev/afd/pull/2932)): 13 steps, [#2913](https://github.com/lushly-dev/afd/issues/2913) to [#2925](https://github.com/lushly-dev/afd/issues/2925) | Proposal, [M1](loam-os.proposal.md#m1-mvp-validation-in-a-machine); [m1.plan.md](m1.plan.md) |
| M1 step 1: Umbel's required journal ([#2913](https://github.com/lushly-dev/afd/issues/2913)) | Merged in [#2947](https://github.com/lushly-dev/afd/pull/2947): built and tested in Umbel's own tests (the scenarios' harness is step 2) | Umbel [D224](../../../../endpoints/umbel/docs/decisions.md), [`journal_policy.rs`](../../../../endpoints/umbel/src/journal_policy.rs) |
| M1 step 2: records and the harness ([#2914](https://github.com/lushly-dev/afd/issues/2914)) | Merged in [#2974](https://github.com/lushly-dev/afd/pull/2974) (`f03a28cb3`). Built: the records of machines and runs (one JSON file each under `state/loamos/records/`, written by rename), the `Runtime` trait with `CliRuntime`'s container, volume, step, usage and disk calls (stand-in scripts only, not yet run on a runtime), the `Source` seam, the fakes moved to the test tree, `host-status` reporting `journal.mode: required` and the live counts, the host's own calls through `registry.execute`, and the scenario harness. The harness's table on 2026-11-27: the `host-status` steps of 01, 09, 14 and 17 pass in order, and the last steps of 08 and 18 alone, against fixtures with no active machine, so they show only that a destroyed machine is not counted (09 shows the count); 18 stops at `run-get` (step 4), 10 at `host-status`'s `restartedAt` (step 7), and every other `m1` file at `machine-create` (step 3). Checked on 2026-11-27: `cargo fmt`, `cargo clippy -D warnings` and `cargo test` in `endpoints/loam-os` on the Windows machine, and clippy and the tests on Linux in a container from `loam-os-session:m0e` | [`endpoints/loam-os/`](../../../../endpoints/loam-os/README.md#records), [`tests/it/scenarios.rs`](../../../../endpoints/loam-os/tests/it/scenarios.rs) |
| M1 step 3: machines ([#2915](https://github.com/lushly-dev/afd/issues/2915)) | Merged in [#3137](https://github.com/lushly-dev/afd/pull/3137). Built: `machine-create`, `machine-get`, `machine-list` and `machine-destroy` on real labelled containers and volumes through the `Runtime` trait, with `credentials: []`; `created: false` (and no event) on a repeat for the same repository and branch, `ALREADY_EXISTS` naming `details.machineId`, `HOST_FULL` (retryable) for the count and for disk, `REPOSITORY_NOT_ALLOWED`, `IMAGE_UNKNOWN` and `SIZE_UNKNOWN`, closed inputs and a suggestion on every refusal; the journal policies (`machine-create` required in digest mode keeping only names and a time, `machine-destroy` buffered, the reads droppable); the MCP tools of the proposal's eight that exist (`host-status`, `machine-create`, `machine-get`, `machine-destroy`) and the server's instructions, with discovery tests; the owner's decision of 2026-11-28 recorded as Umbel [D226](../../../../endpoints/umbel/docs/decisions.md) (the runtime driven with no `http` grant, a caller's values only as arguments). Changed from the draft: `downloads` is one shared volume per repository, so `machine-destroy` removes `work` and `build` (job 08) and the proposal's shared cache until M2 holds; disk for `HOST_FULL` counts what carries the host's label until step 5 measures the whole disk, so 16 is not refused yet; `machine-get`'s `processCount` and `usage` wait for steps 5 and 9; the configuration gains `ttl_minutes` and `machine` (`user`, `mounts`). The runtime's disk measure (23.5 s cold on the Windows machine, against a compiled call's 25 s deadline) is kept between calls and waited for at most 8 s outside the lock, so a create with no measure yet is made with a `DISK_UNMEASURED` warning, and a destroy never measures. The harness's table on 2026-11-28: 01, 02 and 14 pass their first two steps and 17 its first two, 09 its first seven (every `machine-create` refusal and the repeat), and 03 to 08, 11 and 15 their `machine-create`, each stopping at `run-start` (step 4); 08's `machine-list`, expired machine and `host-status`, 14's read and destroy and 17's read run alone; 10, 16 and 18 stay at step 0. Checked on 2026-11-28 on the Windows machine: `cargo fmt --check`, `cargo clippy -D warnings` and `cargo test` in `endpoints/loam-os` | [`src/machines.rs`](../../../../endpoints/loam-os/src/machines.rs), [`tests/it/machines.rs`](../../../../endpoints/loam-os/tests/it/machines.rs), [README](../../../../endpoints/loam-os/README.md#machines) |
| M1 step 4: runs ([#2916](https://github.com/lushly-dev/afd/issues/2916)) | Merged in [#3176](https://github.com/lushly-dev/afd/pull/3176). Built: the host's bare mirror per repository (`state/loamos/mirrors/<repository>.git`, commits kept under `refs/loam/commits/<id>`) and its fetch of `head`, `base` and the base branch from the configured source; a bundle of only what `head` and `base` reach, copied into the machine and checked out there as its user before any step (`git init`, fetch, `head` detached, `main` and `origin/main` at `base`), with no `git` once a step has started; a later run in a machine removes and remakes its container and `work` volume, keeping `build` and the cache; `run-start` (`NOT_FOUND`, `MACHINE_NOT_READY`, `RUN_ACTIVE`, `HEAD_NOT_FOUND`, `POLICY_UNKNOWN`, `SECRET_IN_INPUT` against the operator's `secret_patterns`, `OUTPUT_OUTSIDE_WORKSPACE`, and a `timeoutSeconds` over `steps.max_timeout_seconds`, 6 h by default, as `VALIDATION_ERROR`), `run-get`, `run-wait` (`waitExpired`, at most 20 s a call, under the 25 s compiled-call deadline), `run-stop` (kills from outside), `run-log` (paged by byte position, `trust: content`); the supervisor, run by the binary's `main` beside the server (`src/serve.rs` builds the host itself for `serve`), which runs each step, enforces its timeout, records codes and durations, copies outputs (a regular file with no link on its path, checked with `stat` after the steps' processes are stopped; anything else listed as omitted with its size) and calls `run-settle` as the `service` actor `supervisor` through `registry.execute`; `run-settle` on no surface, with a test over MCP, `afd-call` and the command line; bounded results (the failing step's last 20 lines, `log.location`, `stepsTotal`, `outputsTotal`); journal policies (`run-start` required in digest mode keeping `machine`, `head`, `base`, pinned by a test; `run-stop` and `run-settle` buffered; reads droppable; every run command digest, so no log line enters the journal); the image makes `/loam/work`, `/loam/build` and `/loam/downloads` owned by `agent`. Every machine already ran with `--ulimit core=0` (step 3). Changed from the draft: with no `base`, `run-start` resolves the source's base branch, which the mirror's fetch then holds as its head (the fetch happens in the supervisor, past a call's deadline); an omitted output has no hash (hashing would copy it out); a failed run with no recorded fault reads as the branch's, the proposal's rule; the proposal's eight MCP tools fill the cap only with the operator's `mcp.first_class_tools`, which the example sets; a command line that opens the workspace itself runs no supervisor, so its `run-start` is `SERVICE_UNAVAILABLE` until step 10. The harness's table on 2026-11-28: 01, 02, 05 to 09, 14, 17 and 18 run in full (14 and 17 earlier than the plan's step 7, from steps 1 and 3 and the fault rule); 03 and 04 their first two steps (connections are step 6's, limits step 5's); 11 its first four (the events' `record` is step 9's); 15 its first two (`machine-inspect`, step 9); 10 and 16 stay at step 0. Checked on 2026-11-28 on the Windows machine: `cargo fmt --check`, `cargo clippy -D warnings` and `cargo test` in `endpoints/loam-os`, the checkout test against real `git` 2.x. Run once against a real runtime, Docker 29.9.3 on the Windows machine on 2026-11-28 (`tests/it/real_runtime.rs`, ignored by default, on `loam-os-session:m0e` with the three mount paths added, a small repository and no `pnpm`): the checkout held `head` detached with `main` and `origin/main` at `base` and two commits, an output came back with its hash, a link and a directory came back omitted, a hook, a repository setting and a global setting planted by the first run did not reach the second, a third run was stopped from outside, and the destroy left only the shared cache. Scenario 01's own steps (`pnpm install`, `pnpm verify`) were not run there: the session image on the lane host must be rebuilt with the mount paths and pinned again first. Follow-ups filed 2026-11-28 from its reviews: [#3166](https://github.com/lushly-dev/afd/issues/3166) (`machine-create`'s intent keeps `for`) and [#3167](https://github.com/lushly-dev/afd/issues/3167) (step 8's prune and `work` replacement, remote sources, `run-wait` turns, the doctor) | [`src/runs.rs`](../../../../endpoints/loam-os/src/runs.rs), [`src/supervisor.rs`](../../../../endpoints/loam-os/src/supervisor.rs), [`tests/it/runs.rs`](../../../../endpoints/loam-os/tests/it/runs.rs), [README](../../../../endpoints/loam-os/README.md#runs) |
| M1 step 5: limits ([#2917](https://github.com/lushly-dev/afd/issues/2917)) | Merged in [#3216](https://github.com/lushly-dev/afd/pull/3216). Built: the size's processors and memory held by the runtime (`--cpus`, and `--memory` with `--memory-swap` at the same value, since step 3); the `Runtime` trait's `disk_usage`, `trim`, `memory` and `process_count`, with a Colima implementation (`runtime.vm`, measured as root in its virtual machine: `du -sx` of each volume, `df` of `/var/lib/docker`, `fstrim -v` there) and a plain Docker one (the engine's `system df --verbose` for volumes, `df` of the `work` mount in the machine), both reading the writable layer with `container inspect --size` (`src/runtime/measure.rs`); the supervisor measuring a running step's machine every 15 s, one measure in flight, and once more at the step's end: past the size's `diskGb` (writable layer, `work` and `build`) the step is stopped and the run is `over-limit`, `limit: "disk"`, `fault: "branch"`; under 1 GB left on the data disk with the machine within its quota it is `over-limit`, `limit: "disk"`, `fault: "host"`, `reason: "host-disk-full"` (at a step's end only for a step that failed); a step that failed after the control group's `oom_kill` count rose is `over-limit`, `limit: "memory"`; `run-settle` taking `limit` and `usage` (disk and peak memory, kept on the run); `machine-get`'s `processCount` (`top -o pid,args`, less the idle `docker-init` and `sleep`) and `usage { diskGb, peakMemoryGb }`; `host-status`'s `capacity.usedGb` and `machine-create`'s `HOST_FULL` for disk from the runtime's whole data disk (and its own free space when less than the operator's figure); `fstrim` on a thread of its own after `machine-destroy`, one at a time. Changed from the draft: the repository's shared `downloads` volume is no machine's own, so it is left out of every quota, and a branch that fills it is stopped as the host's fault (`host-disk-full`) until M2 retires the shared cache; a file a process holds open after it is deleted is counted by `df` only, so filling the disk that way is the host's fault too; a machine whose `build` is over its quota stays over it, so its next run is `over-limit` at once and the reason says to destroy it; plain Docker has no virtual machine the host reaches, so `trim` does nothing there and `host-status` adds up `system df` with no free space. The harness's table on 2026-11-29: 04 runs in full (a hanging step reaches its timeout by the script in the harness, as the scenario's clock cannot move), and 16 its first two steps (the refusal and `host-status`; then `host-prune`, step 8); the rest as at step 4. Checked on 2026-11-29 on the Windows machine: `cargo fmt --check`, `cargo clippy -D warnings` and `cargo test` in `endpoints/loam-os`. Run once against a real runtime, Docker Desktop 29.9.3 on the Windows machine on 2026-11-29 (`tests/it/real_runtime.rs`'s `real_limits`, ignored by default, on step 4's trial image), a machine of 1 processor, 1 GB and 2 GB: the container held `NanoCpus` 1000000000 and `Memory` and `MemorySwap` 1073741824; one measure of the idle machine took 6.8 s, and 34.7 s with the computer's processors fully busy (16 KB used); a step holding 2 GB in memory was killed (137) and the run was `over-limit` on memory, peak 1.07 GB; a step writing 3 GB into `build` was `over-limit` on disk at 3.15 GB, found at its end since it wrote in 3.5 s. Not run: the Colima implementation on the lane host, and a breach found mid-step on a real runtime (superseded for the breach, 2026-12-04: [`real_exit`](#2026-12-04-the-exits-five-scenarios-on-a-real-runtime) found one; the Colima implementation is still not run) | [`src/runtime/measure.rs`](../../../../endpoints/loam-os/src/runtime/measure.rs), [`src/supervisor.rs`](../../../../endpoints/loam-os/src/supervisor.rs), [`tests/it/limits.rs`](../../../../endpoints/loam-os/tests/it/limits.rs), [README](../../../../endpoints/loam-os/README.md#limits) |
| M1 step 6: network ([#2918](https://github.com/lushly-dev/afd/issues/2918)) | Merged in [#3244](https://github.com/lushly-dev/afd/pull/3244). Built: a machine still has no network of its own (`--network none`: only loopback, no route, resolver or IPv6); for each step the supervisor starts the image's relay (`image/relay.mjs`, root-owned, run as `nobody` through the runtime's `exec --interactive`), which listens on a kernel-picked loopback port in the machine and carries each connection over its standard input and output to the host's proxy (`src/network.rs`, made by `main` beside the supervisor); the proxy allows only a `CONNECT` to port 443 of a name the step's policy lists exactly, resolves and dials it itself (never the host's loopback, an unspecified, link-local, private, benchmarking, reserved or multicast address, nor one of those inside IPv6, NAT64 or 6to4), refuses an address, another port, another method, an unreadable request or one over 8 KB (403, 405, 400, 431) and counts each by host and port, and answers an allowed host it cannot reach 502, counted as unreachable; at most 256 connections a step, each held until its worker on the host stops, and closing a step's tunnel freezes its counts, stops the relay and shuts every upstream socket; before each step after the first the host stops whatever the step before left running (a restart from outside, as `run-stop` does); every step gets the proxy variables and `NO_PROXY` for loopback, and a step whose policy allows no host `UV_OFFLINE=1`, over the caller's values, recorded as the step's `hostEnv`; `run-get` has each step's `connections { allowed, refused[] { host, port, count }, refusedTotal, unreachable[]? }`; a step that exited non-zero while an allowed host was unreachable is `fault: "network"` (its reason names up to three); a relay that does not start, or ends under a step that then fails, is the host's fault; the doctor's `POLICY_HOST_INVALID` for a policy host that is not a lowercase name, and the schema no longer takes a `*.` wildcard; the image carries the C++ build's two `FetchContent` files (`/opt/afd-dependencies`, `AFD_DEPENDENCY_CACHE`, a test holding them to `packages/cpp/cmake/AfdDependencies.cmake`), so `registries` stays the package registries; `umbel.yml` runs the unit's tests when its image or those pins change. Changed from the draft: `refusedTotal` counts connections, not entries; `unreachable[]` and `hostEnv` are added; the proxy variables are set under `none` too, so what a step tries is listed; a timed-out step is not judged the network's. Deferred: machines of one repository sharing `downloads` can pass bytes through a socket file there ([#3240](https://github.com/lushly-dev/afd/issues/3240)). The harness's table on 2026-11-29: 03 runs in full (through the host's own proxy, which the fake relay reaches with what the fixture says each step tried); the rest as at steps 5 and 10. Checked on 2026-11-29 on the Windows machine: `cargo fmt --check`, `cargo clippy -D warnings` and `cargo test` in `endpoints/loam-os`, the image's `relay.mjs` run by Node against the proxy, and `pnpm verify` (24 of 24). Run against a real runtime, Docker Desktop 29.9.3 on the Windows machine on 2026-11-29 (`real_network`, ignored by default, on `loam-os-session@sha256:72aac1cc78df…`, built from this step's container file, 69 s): every bypass failed (only `lo` and no route; no name lookup; an address, port 80 and IPv6 "Network is unreachable", unseen by the proxy; the relay neither killable nor writable by the steps' user); through the proxy an address, another port and plain HTTP were refused and counted, `registry.npmjs.org` answered 200, and everything under `none` was refused; a process the step before left running was gone; an allowed name that does not resolve made the failed step's fault `network`. **Measured** (`real_validate`, the image before the relay's last fix, `sha256:a47291dd84e1…`, a machine of 16 processors and 24 GB, `main` at `6fe5f5090`): a cold install under `registries` (`pnpm install --frozen-lockfile`, each `uv sync` verify runs, `cargo fetch --locked` in every Cargo workspace) took 43 s, made 273 connections and was refused none, so no GitHub host is needed; then `pnpm verify --all --keep-going` under `none` with `UV_OFFLINE=1` passed 169 of 177 steps in 2 h 35 min (the C++ build among them, from the image's files). The eight that failed each fetch from a registry during validation: the release tests' `pnpm pack` (a fixture's `packageManager` pins `pnpm@10.30.1`), installs of packed tarballs into a fresh project (`pnpm@12.22.0` as a config dependency, or a third-party package), and Botcore's and Health's wheel smoke tests (`mcp` not in uv's cache); 166 connections were refused, 136 of them to `registry.npmjs.org`. **So validate runs under `registries`** (superseded 2026-11-30: it can run under `none`, below), the proposal's fallback, which still refuses every other host; `none` waits on [#3251](https://github.com/lushly-dev/afd/issues/3251). The fallback itself is not yet measured end to end. Measured again on 2026-11-30, after [#3342](https://github.com/lushly-dev/afd/pull/3342): the eight pass under `none`, so the conclusion above is superseded and validate can run under `none` ([M1 measurements](#2026-11-30-validate-under-none-on-a-linux-machine)) | [`src/network.rs`](../../../../endpoints/loam-os/src/network.rs), [`image/relay.mjs`](../../../../endpoints/loam-os/image/relay.mjs), [`tests/it/network.rs`](../../../../endpoints/loam-os/tests/it/network.rs), [README](../../../../endpoints/loam-os/README.md#network) |
| M1 step 7: restart and a journal that is down ([#2919](https://github.com/lushly-dev/afd/issues/2919)) | Merged in [#3340](https://github.com/lushly-dev/afd/pull/3340). Built: `host-recover` (`src/recover.rs`), on no surface and the supervisor's alone (`FORBIDDEN` otherwise), buffered and journaled as a digest keeping only `after` (`start` or `runtime`); the supervisor calls it before it takes any run when the records hold something no supervisor of this host works (a run `running`, a machine `busy` with no run running, or a `machine-create` intent with no outcome whose machine has no record), and on each 5 s beat while one is due, refused with `RUNTIME_UNAVAILABLE` until the runtime answers; the binary's `serve` awaits the start's rebuild before it takes a call, and a rebuild clears only the requests made before it began. Once it answers, each run in flight no supervisor holds is settled from the exit codes the runtime kept of every step its record names (`recovered: true`, `passed` or `failed` at the first non-zero step; never from a record that names no step) or else `lost`, `fault: host`, `reason` `host-restarted`, `runtime-unreachable`, `machine-stopped` or `settle-refused`, its waiters woken as it is written; what it left running is stopped from outside, and a stop that fails leaves the machine `broken`, written before the run; a machine whose container is gone is `broken`, one left `busy` is `ready`; a `ready` one whose container is gone with nothing in flight is refused by `run-start` (`MACHINE_NOT_READY`, `details.container: "missing"`, a suggestion naming `machine-destroy`), and one an engine's restart left stopped is started again for the run. The journal's unsettled intents (Umbel D224) after a start: each tied to what it made by its dispatch id, which a machine's record now keeps too (`records::machine_of_dispatch`, beside step 9's `run_of_dispatch`); `machine-create` now labels the container and the machine's own volumes with its dispatch id (`dev.lushly.loam-os.made-by`), so a create with no record has exactly what it made removed, never the shared cache nor another workspace's machines on the same runtime, and a removal the runtime refuses is tried again; a `run-start` with no run started nothing. While the runtime cannot be reached, `machine-create` and `run-start` are `RUNTIME_UNAVAILABLE` (since steps 3 and 4) and a run in flight stays `running`: a run that did not pass while `version` does not answer, or whose container was found stopped, is left to the rebuild, not settled. `host-status`'s `host.restartedAt` is the time of the start's rebuild when the records held a run in flight or a busy machine, or when that rebuild removed what a crashed create left; an old intent Umbel keeps reporting asks for a rebuild at each start, which then changes nothing and says no restart. A refused rebuild is tried again after a wait that doubles from one beat to a minute, with a line printed only when its refusal changes. A `run-settle` that did not take after its five tries is held, one a run in flight, and called again on each beat, its `reason` cut to the 2,000 characters `run-settle` takes, and a rebuild of the same host never takes a run it holds as lost; `machine-destroy` and `run-stop` already carried out the stop before writing its record and finish on a repeat. A test stops a run and destroys a machine while the journal is down and finds both entries written in order after it returns. The `Runtime` trait gains `kept_exits`; on Docker and Podman it is always empty (no engine keeps an `exec`'s code for another process), so every run in flight at a real restart is lost until [#3262](https://github.com/lushly-dev/afd/issues/3262) keeps the codes in the machine. Changed from the draft: a step still running at a restart is not taken up again (the proposal's The record), for the same reason; `restartedAt` is absent when the host started with nothing to account for. Each new test was watched failing against the host with its behaviour taken out (deferral, kept codes, leftover removal, the settle's retry, freeing a busy machine, marking one broken, `restartedAt`, the start's rebuild, `run-stop` buffered), and again with each defect the first review found put back (removal by name rather than by the create's call, a rebuild clearing a later request, a pass from a record with no steps, a failed stop not recorded, a stopped container not checked, a failed removal taken as done, a gone container taken by `run-start`, a settle not held). A third review, of the merged head, found six more, each fixed with a test watched failing without it: a pass recovered from zero codes now needs a measure at the rebuild (the machine within its disk, no kill at its memory limit), else `over-limit` or `lost`; a stop the runtime did not confirm is kept on the machine's record (`stopPending`), busy until a rebuild stops it; a timeout the host saw stays `timed-out` and an unconfirmed cleanup holds the machine instead (`run-settle`'s `unstopped`); `machine-create` draws again when the runtime already has a drawn id's names, and its rollback removes only what carries its own call; a stop that fails because the runtime went away leaves the run running for a later rebuild; and `run-start` records a machine `broken` when the runtime answers that its container is gone. A focused re-check of those found seven more paths, each fixed with a test watched failing without it: no pass when the quota is unknown; `run-stop` refuses (`RECORDS_UNREADABLE`) rather than skip the stop when the machine's record cannot be read; a create mounts only volumes its own call made; a stop is refused only when a second try fails too while the runtime answers; a container gone between the look and its restart is gone; `run-settle` puts the pending stop on the machine before the run reads as ended; and a late settle never holds a machine that has taken a later run. A last check of those found two still open and one new: `run-stop` now tells the run's supervisor of the stop only after its machine's record is read; a machine's record names the run that last took it (`lastRun`), so a late settle holds nothing after a later run however close their starts, and reads that one record instead of every run's. The parent session's final check found two more, each fixed with a test watched failing without it: a `run-stop` whose stop the runtime did not confirm, and whose machine could not be written, now tells the run's supervisor, which settles the run `unstopped` so its machine stays held; and the machine's write that holds a stop now carries how the host saw the run end (`settling`), which a rebuild after a restart between that write and the run's settles by (a test starts a new host over a copy of the records). Its verify-only pass found the first of those still open to one ordering, a settle the supervisor built while the stop was still open; `run-settle` now asks, under the lock it shares with `run-stop`, whether the run's stop is unconfirmed, and that is remembered until the hold is on the machine's record, with a test that holds the stop open until the settle is queued. `runs.rs`'s unit tests moved to `src/runs/tests.rs`, as the supervisor's did, since the file passed the 1,500-line hook limit. The second reviewer's round added a later start over the same write-ahead file (no `restartedAt`, no event), a rebuild called while a settle is held (the run stays `running`), and a recorded and a destroyed machine that survive the leftover removal. Scenario 10's fixture now names its runs' two steps, so their kept codes are read against them. The harness's table on 2026-11-29: 10 runs in full, each file waiting for the start's rebuild before its first step; 14 and 17 as at step 4 (nothing in flight in their fixtures); the rest as at step 9. Checked on 2026-11-29 on the Windows machine: `cargo fmt --check`, `cargo clippy --all-targets -D warnings` and `cargo test` in `endpoints/loam-os` (74 unit and 149 integration tests passed, 5 by-hand runs ignored). Not run against a real runtime | [`src/recover.rs`](../../../../endpoints/loam-os/src/recover.rs), [`tests/it/recover.rs`](../../../../endpoints/loam-os/tests/it/recover.rs), [`tests/it/journal.rs`](../../../../endpoints/loam-os/tests/it/journal.rs), [README](../../../../endpoints/loam-os/README.md#restart-and-a-journal-that-is-down) |
| M1 step 8: clearing ([#2920](https://github.com/lushly-dev/afd/issues/2920)) | Merged in [#3347](https://github.com/lushly-dev/afd/pull/3347). Built: the reaper (`src/reaper.rs`), long-lived work of `main` beside the server and the supervisor, which every minute reads the machines' records and the host's clock and calls `machine-destroy` (never `force`, `reason: "expired: idle past its expiresAt"`) for each `ready` or `broken` machine past its `expiresAt`, leaving a `busy` one and any `machine-destroy` refuses with `RUN_ACTIVE` until a later round, so a machine with a run in progress is never destroyed; and every hour (the first an hour after the start) calls `host-prune`; both as the `service` actor `reaper` through the registry, so `event-list` shows them as `reaper`. `host-prune` (`src/prune.rs`, `dryRun?`), removing: containers then volumes carrying the host's label that no active machine's record names (a configured repository's cache never), each run's record with its log, outputs and bundle once it ended more than `records_days` ago, a log alone past `logs_days` (then `run-log` answers no lines with `LOG_EXPIRED`), logs and output folders no record names, a destroyed machine's record past `records_days` that no run names, and mirror commits (`refs/loam/commits/`) no remaining run names, in one `update-ref --stdin` (the `Source` trait's `prune_commits`; a busy mirror is skipped, not waited for); the lock creates, destroys and run starts hold held only while it lists the leftovers, logs and output folders and removes the leftovers, a container removed by the id its inspect answered and only when that answer carries the host's label (for `machine-destroy` too), then a trim on its own thread; its time counted from the call's start (the measure waited for at most 4 s, the lock until 8 s, else `HOST_BUSY`, and no removal or mirror started past 12 s, `PRUNE_BUDGET`, with `more: true` and `PRUNE_PARTIAL`), so no work starts past 12 s; the one in flight can still run past the 25 s deadline (a runtime removal of two calls of the runtime's timeout, a large output folder); the machine and commit keep-sets taken from the runs that remain, so a run whose record could not go keeps its machine and commits; only an absent file read as gone; a log's expiry marked on the record (`logExpired`, `run-get`'s `log.expired`), a mark that failed retried; a run record whose id no record can have makes no path (`RECORDS_INVALID`), and the records on disk refuse one whose id is not its file's name; every mirror on disk pruned, a repository no longer configured among them; `RUNTIME_UNAVAILABLE` before anything is removed, `HOST_BUSY` and `RECORDS_UNREADABLE`, and what it could not remove a warning (`ORPHANS_LEFT`, `FILES_LEFT`, `RECORDS_UNWRITABLE`, `MIRROR_UNPRUNED`); journaled `buffered` in digest mode keeping only `dryRun` (`DIGEST_KEEP` and its pin test), reached through discovery and marked destructive; the `Records` trait's `remove_run` and `remove_machine`. **Nothing of an active machine is removed**, its runs' records and logs included, which settles #3167's step 8 item: `run-start` still sees a used machine as used, and a test prunes 200 days on with the machine active, then sees the next run replace `work`. After a second review (GPT-6.2 Astra, high, from the parent session): everything the host makes also carries `dev.lushly.loam-os.host=<id>`, its workspace's id (`h-` and 16 hexadecimal digits, made once in `state/loamos/host-id`), and listing, removing a container or a volume, a destroy and a prune act only on what carries it, so two workspaces on one runtime never touch each other's machines (what has another id or none is `host-prune`'s `unowned`, never removed); a volume's label is asked again just before its `volume rm`; the mirror's keep-set is read inside the mirror's own lock, so a run admitted mid-prune keeps its commits; a mirror that is a link or a junction, or resolves outside the mirrors' folder, is refused; a log or a bundle is removed as a file only, never a folder in its place; every removal counts toward `changed`; and what a call could not remove the next tries after everything else. After a focused re-check of those fixes (GPT-6.2 Astra, high): what earlier calls could not remove waits as an ordered list across calls, tried after everything untried of every kind and moved to the back each time it fails again, so failing items neither starve the rest nor each other; a repository's shared cache has the workspace's id in its name, and a volume found already there is mounted only when it carries the id; Podman's listings are read as JSON, since its volume template has no `.Label` (untried on a Podman host); the plugin keeps the id it read by state folder and only an id it had, so a clone in another workspace reads its own and a repaired file is read with no restart; the id is written whole and linked into place. After a third focused check (GPT-6.2 Astra, high): a machine's container is made stopped, every volume it holds is checked, and it starts only when each is the workspace's (for a run's remade container too, with its kept `build` and `downloads`); what waits is kept for each workspace apart and applied at a call's end to what is kept then; mirrors are scanned from where a partial call stopped; a leftover is retried by its kind, its records error is a warning, and no retry or dry-run scan starts past the budget; `host-status` counts the machines when the workspace's id cannot be had. After a fourth focused check (GPT-6.2 Astra, high): a container is started and, when refused, removed by the id `create` answered, and a cleanup that fails says so; a prune tries everything least recently tried first, across every kind, every failure taking a later turn, so neither a failing retry nor a slow mirror holds back the rest; with time left, what the runs a call removed no longer name goes in the same call. After a fifth focused check (GPT-6.2 Astra, high), the parent session's decision: the mirror scheduling was simplified, since every round had found the next corner of its pass state. No pass or scanned mark is kept: every mirror is a candidate at every prune, in least-recently-tried order, each scan taking a later turn, so a host with many mirrors clears them over several hourly prunes and a failing mirror only moves to the back; a dry run keeps turns of its own; a late removal never erases a newer failure's turn; a records error inside a mirror's scan is its `MIRROR_UNPRUNED`; `expired.machines` counts the same-call follow-up's machines. Changed from the draft: no `checkpoints` until M2; `expired` and `removed` also count `outputs` (folders no record names), `machines` and `commits`; `orphansTotal`, `dryRun` and `more` added. The harness's table on 2026-11-29: 16 runs in full; the rest as at step 9 (10 none, step 7). Checked on 2026-11-29 on the Windows machine: `cargo fmt --check`, `cargo clippy --all-targets -D warnings` and `cargo test` in `endpoints/loam-os` (90 unit and 235 integration tests passed, 5 by-hand runs ignored), the mirror's prune against real `git`, and the container removal's inspect format against Docker Desktop 29.9.3 by hand; the new tests were seen to fail with the reaper forcing, with its expiry check removed, with its prune unscheduled, with the active-machine rule removed, without the lock, with the keep-sets taken from the candidates, without the id check and without the unconfigured mirrors, and after the second review and its re-check with each of their fixes removed in turn (ninety-nine mutants; not the id file's atomic write, whose interleaving no test makes, or a retried leftover's own budget check) (not with only `NotFound` read as absent, which no portable test makes; a Windows-only test holds a log open without delete sharing to see `FILES_LEFT` and the retry). The new listing's `.Label` template was not run against a real engine: Docker Desktop was not running. Not run: `host-prune` and the reaper against a real runtime (step 13 runs 16 there), and on the lane host (superseded for a real runtime, 2026-12-04: [`real_exit`](#2026-12-04-the-exits-five-scenarios-on-a-real-runtime) ran both; the reaper's schedule there and the lane host are still open) | [`src/reaper.rs`](../../../../endpoints/loam-os/src/reaper.rs), [`src/prune.rs`](../../../../endpoints/loam-os/src/prune.rs), [`tests/it/clearing.rs`](../../../../endpoints/loam-os/tests/it/clearing.rs), [README](../../../../endpoints/loam-os/README.md#clearing) Merged with step 7 (#3340): its `made-by` dispatch label and the workspace's label go on every container and volume (the shared cache carries only the workspace's), `host-recover` reads, stops and removes only this workspace's objects (`made_by` asks for both labels), a create's taken-id check counts another workspace's objects too, the reaper leaves a machine with a stop or a settle still to carry out (`stopPending`, `settling`) as it leaves a `busy` one, and a checkout the host itself refused (a container it removed unstarted because a volume became another workspace's, which the runtime's error says) is the host's failure, while any other failed checkout is left to the rebuild, whatever the runtime answers after it (`checkout-failed` when the runtime and the container both look healthy); a volume whose label cannot be read is no such refusal. After a focused check of the merge (GPT-6.2 Astra, high): `host-prune` refuses with `HOST_RECOVERING` (retryable; a dry run is answered) until the rebuild at the host's start has succeeded, so it never removes that rebuild's evidence; and a container a record names that carries no workspace's id (made by a host from before this step) is unowned, not gone: the rebuild leaves its machine held, a stop still to carry out and a run in flight as they were, and warns `CONTAINER_UNOWNED`. **Upgrade note:** drain or destroy a host's machines before upgrading it to this step; a machine left over stays held until its container is removed with the runtime and the machine destroyed. The fake runtime now carries the workspace label as the real one does: an object with none is no workspace's. Merged with the planned batch (#3369): `host-prune` keeps each machine's run index (#3247) to the runs left, removing a pruned run from `by-machine/<machine>.json` (the file itself once empty) and a destroyed machine's index files with its record; a run the `active/` index names, cancelled without the runtime confirming its stop (#3240), is never pruned, nor its machine's record, and the records themselves refuse either; the reaper leaves a machine the active index names; the shared cache's workspace id in its name means the policy guard covers exactly the machines that share one. `records.rs`'s tests moved to `records/tests.rs` and the checkout to `supervisor/checkout.rs`, under the file-size gate. After a focused check of that merge: `run-stop` never stops a container this workspace does not own (the hold stays, `CONTAINER_UNOWNED` on a retry); the records drop stale `active/` entries (a final run with no hold, or no run file) before any removal, so a crash at a run's start or end never blocks retention; a destroy that confirms its container gone clears its runs' unconfirmed stops first; and the reaper's own destroy refuses a machine that took a hold since its scan. Then: `run-stop` and the rebuild stop a container only by the id its inspection answered and only when it carries this workspace's id, telling a container from before the id (`CONTAINER_UNOWNED`) from another workspace's (`CONTAINER_FOREIGN`, resolved there); and a destroy that cannot confirm the container gone while a run's stop is held leaves the machine `broken` with its container and the hold, for a later destroy to finish. And every stop the host makes, the live supervisor's included, goes through that one inspected, by-id path (the runtime's restart takes only an inspected container this workspace owns); an inspection that fails keeps the hold and is retried, never taken for a container from before the id; and the first `run-stop` of a container that is not this workspace's says whose it is. A stop the supervisor wants while a step runs (a cancellation, a timeout past its grace, a disk or memory limit) stays pending and is retried with bounded backoff, ownership checked each time, until it takes, the container is shown another's, or the step ends; the fake runtime's timeout stop goes through the same owned inspection, and each fake container has its own id. Then, simplified after each round's stop coordination made the next race: a restart of the workspace's own container is safe to repeat, so the step's end and the run's end always restart it again, and what is prevented instead is a restart crossing into the next step (each runs under the lifecycle lock and names its step; one for a step no longer current is dropped); the runtime's `run_step` ends only its `exec` at a timeout; what asked first decides the verdict; and why a stop did not go ahead is kept on the run as `stop { code, message }` across `run-stop`, a later settle, the rebuild and the machine's `settling` record, shown by `run-get` and `run-wait`. Then: a cancelled run's machine gets the run's last restart too, once its worker is done (guarded by run and step, dropped for a later run's machine or a destroyed one); a step's first refusal is kept apart from its last outcome; and `run-stop` keeps a reason a checkout handed to the rebuild. Then a run's last restart is of the very container its steps used (its inspected id), so it is never skipped because the machine names a later run, and never touches that run's container. Then, the owner's decision after each round of releasing a hold by a later confirmation found more races (2026-11-30): **conservative holds**. A machine whose stop was not confirmed (failed, refused for ownership, or not inspectable) stays held until an operator's `machine-destroy` (no `force` needed with no run active) or the rebuild confirms its container gone; nothing else releases it, no settle, no later or earlier stop that took, no retried `run-stop` (`MACHINE_HELD`), no final restart. The stop-number counter and every confirmation path were removed. A destroy that cannot confirm the container gone keeps the machine `broken` with its container and the hold; the reaper and the prune never touch a held machine. Operators find held machines in `host-status` (`capacity.machines.held`) and `machine-get`/`machine-list` (`held: true`). Then, made strict: a hold is set by any stop refused, unconfirmed or uninspectable anywhere (a step's first refusal, though a later stop of it took; a checkout's failed stop, carried to the rebuild with its reason; the rebuild's own refusal, on the machine's flag too), and released only on positive evidence the container is gone (an inspection by name answering no such container, or a removal by the inspected id), never a label-filtered listing; `machine-create` refuses to replace a held machine (`MACHINE_HELD`); the views count a hold on the machine or any of its runs. Then [#3675](https://github.com/lushly-dev/afd/issues/3675), from #3347's final review: the paths that still left a flag unset hold both at the moment the stop does not go ahead. The supervisor writes the hold on the run and its machine at once (`src/supervisor/hold.rs`), at a step's first try that is refused or not confirmed though a later try takes, at a refusal while the step still runs, and at a checkout's failed stop, so a `run-stop` that takes before the rebuild finds them held; a retried `run-stop` of a hold on one record alone puts it on the other first; the rebuild holds both when its stop cannot inspect the container, its runtime goes away, or the stop takes only at its second try (step 7's "one dropped connection is no refusal" still breaks nothing, but now holds); and a machine whose record names no container is held, `broken`, with `CONTAINER_UNRECORDED`, by a destroy and the rebuild, which remove and release nothing of it, and a `run-stop` or forced destroy of a run running on one holds the run too. GPT-6.2 Astra's review then had each failed try hold in the same hold of the lifecycle lock as the try, the rebuild hold before it asks whether the runtime went away or tries again, a half-written hold finished on the other record by the rebuild, a retried `run-stop` act only for the machine's last run, a forced destroy that removes a held step's container not write its hold back, and a step whose runtime could not stop it at its timeout hold. Tests for each, each seen failing on the code before. |
| M1 step 9: seeing ([#2921](https://github.com/lushly-dev/afd/issues/2921)) | Merged in [#3245](https://github.com/lushly-dev/afd/pull/3245). Built: `machine-inspect` (`src/inspect.rs`), droppable and reached through discovery, answering `trust: "content"`, the machine's id, the run in progress (`run { id, step, elapsedSeconds }`, the step from the supervisor's live record of it, `null` before the first step and between two steps), the twenty busiest `processes[] { pid, command, cpuPercent, memoryMb, elapsedSeconds }` (by processor use, then memory; each command cut at 2,000 characters) with `processesTotal`, less the machine's own idle processes, and `mounts[] { name, usedGb }` for `work`, `build` and `downloads`; refusals `NOT_FOUND` and `MACHINE_NOT_READY` (destroyed or broken, `details.state`, or a container the runtime no longer has, `details.container: "missing"`), and `RUNTIME_UNAVAILABLE` (retryable) when the runtime does not answer or the container is not running. It runs nothing in the machine: the `Runtime` trait's `processes` is the engine's `top <container> -o pid,pcpu,rss,etimes,args` (Podman's own descriptors, `pid pcpu rss etime args`, pinned by a stand-in test and untried on a Podman host), and the mounts come from the host's kept `system df` measure (`DiskGauge::labelled`), waited for at most 8 s, with `DISK_UNMEASURED` (no measure, `usedGb: null`) or `DISK_STALE`; a test compares every call into the fake machine before and after a look. The event log's records: `machine-create`, `machine-destroy`, `run-start`, `run-stop` and `run-settle` name the machine or run they changed (`dev.umbel/record`), so `event-list` shows each with its actor, the supervisor's `run-settle` as `service` `supervisor` and a `machine-destroy` called as the reaper will call it (step 8) as `service` `reaper`. Every command journaled as a digest: `host-status`, `machine-get`, `machine-list` and `machine-destroy` were plain until now; `DIGEST_KEEP` in `src/lib.rs` lists each command's kept keys and a test pins it and holds the manifest to it (a destroy's `reason` stays in its record, out of the journal). No kept key holds the caller's text: a required intent is written before anything is looked up, so it keeps only `machine-create`'s `ttlMinutes` and `run-start`'s `head` and `base`, not a branch ([#3166](https://github.com/lushly-dev/afd/issues/3166)), a repository, image or size name, or a machine's id (changed from the proposal's The record, which kept the machine), and `machine-list` keeps `state` and `limit`, not its filters; a test puts markers in each, refused ones among them, and finds them in neither the journal, the write-ahead file nor the event log. So each run's record keeps the dispatch id of the `run-start` that made it (Umbel [D229](../../../../endpoints/umbel/docs/decisions.md): a compiled plugin now sees its call's dispatch id), and step 7 ties an unsettled `run-start` intent to its run by that id (`records::run_of_dispatch`), which a test shows for two runs of the same commits on two machines. `run-log` refuses an id no run can have before it makes any path, which a unit test counts. A test puts a marker in a log line, an output file's text, a process's command line, an accepted step, two refused steps (an unknown policy and a credential), a credential and a destroy's reason, checks that the answers carry each, and finds none in the journal's file, its write-ahead storage or `event-list`. Changed from the draft: the result also names `machine`; `elapsedSeconds` is the step's own time. Also fixed: `run-log` with `step` read nothing of a step in progress, since its place in the log reached the record only when the run was settled, so 15's look at the hung step's log passed on an empty list; the supervisor now keeps each step's place until then (for at most the 16 newest runs whose settle did not take), a running step's page ends where the log ended before its place was read, so it never holds the next step's lines, and tests read a hung step's lines and replay that moment, one through `run-log` with a stand-in supervisor that ends the step between its two reads. Filed: [#3247](https://github.com/lushly-dev/afd/issues/3247) (find a machine's runs without reading every run's record). And a `run-start` refused for want of a supervisor no longer says step 10 is to come. The harness's table on 2026-11-29: 11 and 15 run in full (15's look lets the fake's held steps run as far as the step that hangs, which then hangs until stopped), and a row one step short of either fails; 01, 02, 04 to 09, 14, 17 and 18 as before; 03 its first two steps (step 6), 10 none (step 7) and 16 its first two (step 8). Checked on 2026-11-29 on the Windows): `cargo fmt --check`, `cargo clippy --all-targets -D warnings` and `cargo test` in `endpoints/loam-os` (60 unit and 102 integration tests passed, 3 by-hand runs ignored). Run once against a real runtime, Docker Desktop 29.9.3 on the Windows machine on 2026-11-29 (`tests/it/real_runtime.rs`'s `real_inspect`, on step 4's trial image): a step running `yes` beside a `sleep` was named `busy`, its processes listed `yes` first at 98.1 % with the `sh` and `sleep`, the three mounts measured, the run still running after the look and then stopped; the first look took 6.3 s (a cold `system df`), the next 66 ms. Not run: Colima on the lane host, and Podman | [`src/inspect.rs`](../../../../endpoints/loam-os/src/inspect.rs), [`tests/it/inspect.rs`](../../../../endpoints/loam-os/tests/it/inspect.rs), [`tests/it/journal.rs`](../../../../endpoints/loam-os/tests/it/journal.rs), [README](../../../../endpoints/loam-os/README.md#seeing) |
| M1 step 10: one host, many callers ([#2922](https://github.com/lushly-dev/afd/issues/2922)) | Merged in [#3218](https://github.com/lushly-dev/afd/pull/3218). Built: every `serve` holds an exclusive lock on `state/loamos/host.lock` and is refused while another host holds it; `serve --http` in mode `none` without TLS writes where it listens to `state/loamos/server.json` once bound and removes it when a stop begins; a caller checks the lock before it sends anything, so a stale file never sends the token to whatever took the port; the command line (`call`, the `<domain> <action>` form and `batch`) sends each call to that host as `afd-call` or `afd-batch` over loopback HTTP MCP with the bearer token in `state/keys/http.token`, so every caller is `agent:loopback` and the records, the plugin's locks and the supervisor stay in one process; Umbel's command line still parses the input and prints the result (Umbel [D227](../../../../endpoints/umbel/docs/decisions.md): `cli::Forward` and `cli::run_forwarding`, a seam the proposal's table had not expected); with no host a call is `SERVICE_UNAVAILABLE` (retryable) naming the launchd and systemd services and `serve --http`, a token the host does not hold `UNAUTHORIZED`, a call with no answer `OUTCOME_UNKNOWN`, other refusals `HTTP_<status>`, `JSON_RPC_ERROR` or `TOOL_ERROR` as AFD's MCP clients name them; `--yes` is sent as `afd-call`'s `confirm: true` and `--approve` refused on a forwarded call. Decided: `init`, `serve`, `help`, `docs`, `schema` and `workspace-doctor` (on MCP too, but needed when the host does not start) and Umbel's commands for the command line alone (backups, restores, store checks, `event-rebuild`, the plugin and skill tools; `forward::LOCAL`, pinned to the registry by a test) stay in the caller's process and run no `loamos` command; a batch mixing the two is refused; a `serve --stdio` host is not reachable from the command line. So `run-start` on the command line now starts a run. Umbel's open follow-up on the write-ahead file's per-process `seq` is closed for Loam OS: only the server writes it now. Tests (`tests/it/forward.rs`): a call reaches the server's records, write-ahead file and journal as `agent:loopback`, and a run started on the command line passes; four callers at once get one machine made once; with no host, or a host that was killed, a call is refused and opens nothing while the doctor and `help` still run; a bad token is refused; a stale `server.json` sends nothing to the process that took its port; a second `serve` of either transport is refused; a batch runs on the server; a host that never answers gives `OUTCOME_UNKNOWN`; the real binary serves and is called from other processes. Not yet checked: the launchd service on the lane host with the forwarding command line | [`src/forward.rs`](../../../../endpoints/loam-os/src/forward.rs), [`tests/it/forward.rs`](../../../../endpoints/loam-os/tests/it/forward.rs), [README](../../../../endpoints/loam-os/README.md#one-host-many-callers) |
| M1 step 11: the lane ([#2923](https://github.com/lushly-dev/afd/issues/2923)) | Merged in [#3601](https://github.com/lushly-dev/afd/pull/3601) (`7d60187ba`). Built: `botcore-factory`'s `validate_in = "machine"` for validation and coverage (`adapter.py`, `loam_os.py`, `lane_machine.py`, `lane.py`, `lane_coverage.py`, `lane_merge.py`, `lane_process.py`, `cells.py`, `world.py`, `real_world.py`); `HttpLoamOsHost` loopback MCP client checking `state/loamos/host.lock`, `state/loamos/server.json` and Umbel's pre-token HMAC-SHA256 loopback challenge (HTTP 401 on the same TCP socket with `auto_open = 0`) before sending `http.token`; step translation dropping host `path` and `CARGO_TARGET_DIR`, sizing `timeoutSeconds` up to 6 hours (`21600`) and setting per-step network policies (`install: registries`, `validate`/`coverage: none`); `lane-start` capacity check (`capacity.machines.max >= lane.slots + 1`) and image toolchain verification (`toolchain_mismatches` + branch pin checks against `host-status`); slower 15 s polling cadence reading `log.location.path` and `machine-get`'s nested `machine.usage.peakMemoryGb`, and every row of the proposal's answer table including `POLICY_CONFLICT` holding and the repeated host-fault / checkout-failure guard (pausing on the 2nd failure, after 1 retry, per `(branch, queuedHead, base)` before `lane-error`, matching `supervisor.rs` and #3347); warm machine reuse across slot-held reruns with foreign-run replacement via nested `machine.runs`/`runsTotal`; machine destruction on every slot-free path (`push_and_open`, `eject`, `land`, `release_slot`, non-`main-moved` requeues, `lane-drop`, `lane-stop --force` including queued entries and `coveragePending`, holds); restart adoption of active validation and coverage runs via `machine-get`; external `scripts/verify-record-check.mjs` seam (tracked in `botcore.toml`'s `shared_paths` and `gate_paths`) calling `main`'s `acceptRecord`; and two-part hook-free push verification (`--no-verify`) rejecting mismatches on `state`, `head`, `tree`, `base`, `output.location.path` SHA-256 or `acceptRecord` refusal without pushing (requeuing lane-side refusals and ejecting branch-side refusals). Checked 2026-11-30: `pnpm verify --keep-going` (30/30 steps, 1375 passed in `botcore-factory` including 33/33 in `test_lane_machine.py` with real git + `scripts/verify-record-check.mjs` + planted failing `pre-push` hook integration, 42/42 in `scripts/verify-record.test.mjs`, and 37/37 in `test_provenance.py`) and all 25 CI checks across Linux, macOS and Windows. Not yet checked: end-to-end fleet run on the lane host (M1 step 13) | [`loam_os.py`](../../../../endpoints/botcore/plugins/botcore-factory/src/botcore_factory/loam_os.py), [`lane_machine.py`](../../../../endpoints/botcore/plugins/botcore-factory/src/botcore_factory/lane_machine.py), [`verify-record-check.mjs`](../../../../scripts/verify-record-check.mjs), [`test_lane_machine.py`](../../../../endpoints/botcore/plugins/botcore-factory/tests/test_lane_machine.py) |
| M1 step 12: a cell's own run ([#2924](https://github.com/lushly-dev/afd/issues/2924)) | In progress on `lush/loam-os-step12-2924` (2026-11-30) (superseded: merged in [#3669](https://github.com/lushly-dev/afd/pull/3669), `6f2bb63`, which closed #2924 on 2026-12-01; a cell first ran it on the lane host in step 13, [the report](#2026-12-06-step-13s-report-the-exit-on-the-lane-host)). Built: updated `run-fleet`'s cell brief, `ejected` event guidance (`machineRun`) and host notes with the M1 cell reproduction workflow and limits (`size: "cell"`, `install` before targeted failing test/suite, 20 s `run-wait` loop, `POLICY_CONFLICT` mutual-exclusion handling, one machine per cell for its own branch while unseated, destroyed before `lane-enqueue`, never touching another machine or run, `HOST_FULL` / `MACHINE_NOT_READY` / flake handling); updated `botcore-factory`'s `factory` docs topic (`docs.py`) with `validate_in = "machine"`, machine adapter keys, `lane-start` refusals and cell reproduction rules (provenance refreshed); wrote the Loam OS operator runbook (`docs/operations/loam-os.md`), added a commented 16 GB `sizes.cell` preset to `endpoints/loam-os/examples/umbel.toml`, and updated `SETUP.md` and `docs/operations/loam-os-image.md`; added `scenario_18_runs_through_the_command_line_as_a_cell_would` in `endpoints/loam-os/tests/it/forward.rs`, running all 9 steps of `18-reproduce-a-failure-in-a-machine.scenario.yaml` end-to-end through the forwarding `loam-os` CLI against a fake-backed loopback server plus post-destroy `MACHINE_NOT_READY` refusal. Per the owner's 2026-11-25 decision ([proposal](loam-os.proposal.md#decisions), [M1 plan](m1.plan.md#steps)), amending Factory Gateway G4 stays in M1 step 13 (`#2925`) at M1 exit. Checked 2026-11-30: `endpoints/loam-os` `cargo test --no-fail-fast --locked` (83 unit + 161 integration tests including scenario 18 CLI), `endpoints/botcore` `pytest tests/test_provenance.py` (37/37), `check-doc-links` (731 files), `check-doc-lines`, and `pnpm check:skills`. Not yet checked: live cell reproduction on the lane host (M1 step 13) | [runbook](../../../operations/loam-os.md), [cell brief](../../../../.claude/skills/run-fleet/references/runbook.md#the-cell-brief), [`docs.py`](../../../../endpoints/botcore/plugins/botcore-factory/src/botcore_factory/docs.py), [`forward.rs`](../../../../endpoints/loam-os/tests/it/forward.rs) |
| M1 step 13: exit ([#2925](https://github.com/lushly-dev/afd/issues/2925)) | In progress (superseded 2026-12-07: done, **M1 has exited**, [M1 exit](#2026-12-07-m1-exit-idle-lane-disk-reading-and-g4-acceptance)). The lane's switch to machines was on `lush/loam-os-lane-machine-2925` (2026-12-02), a draft that lands only once the lane host's Loam OS host serves the pinned session image ([#3662](https://github.com/lushly-dev/afd/issues/3662)); superseded: it merged in [#4063](https://github.com/lushly-dev/afd/pull/4063) (`1173916`) after #3662 closed. `botcore.toml`'s `[plugins.factory]` sets `validate_in = "machine"` with the runbook's `machine_*` settings, in a `lane`-size machine, and runs install, validate and coverage all under `registries` (the fallback step 6 names), since `pnpm verify` syncs the uv projects and fetches the Cargo crates after install, which a cold machine or a branch with a new Python or Rust dependency lacks. A machine run now reports suites that passed only on their retry as a slot does: the lane reads the passed run's whole `validate` step through `run-log`, page by page, records `flaky` on the `validated` record (a failed run's too), opens the `flaky` event and names them on the pull request, holding the result while the host's refusal is retryable and validating again when the host's retention removed the log (`LOG_EXPIRED`). Step 13's fleet evidence counts only validations started after the lane restarts onto it. On 2026-12-04 the lane restarted onto it. Its first machine validation failed on loam-web's WebRTC test, which found no ICE candidates on a machine whose only interface is loopback; that interface is the likely cause, not yet reproduced (superseded 2026-12-04: reproduced, [#4104 reproduced](#2026-12-04-4104-reproduced)) ([#4104](https://github.com/lushly-dev/afd/issues/4104); #4105 was its duplicate). The lane was rolled back to slot validation, its checkout held at `a53ae92`, while `botcore.toml` on `main` still sets `validate_in = "machine"` ([2026-12-04](#2026-12-04-the-lanes-first-machine-validation)). **Blocked on #4104.** Reproduced on the lane host on 2026-12-04; by the owner's decision the test changes and the machines do not, in [#4201](https://github.com/lushly-dev/afd/pull/4201), checked in a loopback-only container and on Docker's bridge ([#4104 reproduced](#2026-12-04-4104-reproduced)). The disposable test repository and the real-runtime runs of 01, 03, 04, 08 and 16 do not wait for #4104: `real_exit` ([#4197](https://github.com/lushly-dev/afd/pull/4197)) runs all five, and they passed on a Linux workstation on 2026-12-04 ([the run](#2026-12-04-the-exits-five-scenarios-on-a-real-runtime)). Not yet done: that run on the lane host, on the session image, the fleet run, the planted branches, the report and G4's amendment (superseded 2026-12-05: `real_exit` passed on the lane host on the pinned session image, [the run](#2026-12-05-the-exits-five-scenarios-on-the-lane-host)). Still not done: the fleet run, the planted branches, the report and G4's amendment (superseded 2026-12-06: the fleet run and both planted branches are done and reported, [the report](#2026-12-06-step-13s-report-the-exit-on-the-lane-host), and G4's amendment is proposed. M1 has not exited: disk back at baseline on an idle lane is not yet read ([#4447](https://github.com/lushly-dev/afd/issues/4447)), and the amendment waits on the owner's acceptance) (superseded 2026-12-07: the owner accepted G4's amendment as worded on 2026-12-06, and the idle-lane disk reading at 2026-12-07 03:25Z completed with `machines.active = 0`; **M1 has exited**, [M1 exit](#2026-12-07-m1-exit-idle-lane-disk-reading-and-g4-acceptance)). On 2026-12-05 the fleet run found a passed run's expired machine pausing the lane, fixed in [#4348](https://github.com/lushly-dev/afd/pull/4348) ([the fault](#2026-12-05-a-passed-runs-expired-machine-paused-the-lane-4321)) | [`botcore.toml`](../../../../botcore.toml), [runbook](../../../operations/loam-os.md#factory-adapter-botcoretoml), [`lane_machine.py`](../../../../endpoints/botcore/plugins/botcore-factory/src/botcore_factory/lane_machine.py) |
| M2: warm starts | Planned on 2026-12-10 in [the M2 plan](m2.plan.md): 7 steps, [#4873](https://github.com/lushly-dev/afd/issues/4873) to [#4879](https://github.com/lushly-dev/afd/issues/4879). M1's deferred follow-ups, recorded in this row and the next, are merged and are not the plan's steps. Started 2026-12-06 with [#3262](https://github.com/lushly-dev/afd/issues/3262): the step wrapper in the session image (`image/step.mjs`) keeps each step's exit code in the machine, where the step cannot write it, and `CliRuntime::kept_exits` reads it with `cp`, so a restart settles a run whose steps had ended; on Docker only, a machine whose image has the wrapper keeps `SETUID` and `SETGID` for it, and Podman keeps no codes ([approach](https://github.com/lushly-dev/afd/issues/3262#issuecomment-7467007433)). Tested against stand-in scripts, the wrapper under Node, and `real_kept_exits` on Docker 29.10.1 on Linux against a small trial image with the wrapper and a 0750 home; the session image's own run, the Windows machine's run and the image's rebuild and re-pin on the lane host are not done, and until the re-pin nothing changes (superseded 2026-12-11 for the lane host: session image rebuilt from `c00ee7b42`, checked with `real_network`, `real_kept_exits` and `pnpm verify --all` (205/205), and pinned on Ghostwheel as `sha256:1edc3794…`; the Windows machine's run and a live mid-step host restart stay open, [2026-12-11](#2026-12-11-session-image-rebuilt-and-re-pinned-on-the-lane-host-3262-4464)). [#4464](https://github.com/lushly-dev/afd/issues/4464) (2026-12-07) takes up a step still running at a restart, as the proposal's [The record](loam-os.proposal.md#the-record) asks: the wrapper also keeps each step's output in the machine (`/var/lib/loam-os/steps`, root's) and answers `--alive` and `--wait`; the rebuild hands a run whose earlier steps all kept 0 and whose step's wrapper is alive back to the supervisor (`data.resumed`), which makes the log again from the machine, starts the relay again on the step's port and follows the step with the time left, gated by the image label `dev.lushly.loam-os.step-wait`. Tested against the fake runtime (`tests/it/recover.rs`), the wrapper under Node, and `real_resumed_step` and `real_kept_exits` on Docker 29.10.1 on Linux against a trial image; a whole host binary restarted mid-step was not run, and the image's rebuild and re-pin are the lane host's, as for #3262. Planned for M2 by the owner on 2026-12-05, from M1's deferred follow-ups once their blockers merged: [#3262](https://github.com/lushly-dev/afd/issues/3262) (a step's exit code kept in the machine, so a restart settles a run in flight), [#3409](https://github.com/lushly-dev/afd/issues/3409) (one machine's slow restart no longer holding up another's step start; built on 2026-12-06 as a per-machine step guard taken before the shared lock, which the supervisor's restarts and step starts hold alone, in [#4467](https://github.com/lushly-dev/afd/pull/4467)) and [#4276](https://github.com/lushly-dev/afd/issues/4276) (`run-wait` turns, the doctor's `first_class_tools` warning, and the fault of a passed run whose stop was not confirmed, which step 11 did not decide), the last split from [#3167](https://github.com/lushly-dev/afd/issues/3167) | Proposal, [M2](loam-os.proposal.md#m2-warm-starts) |
| M2: `run-wait` turns, the doctor's `first_class_tools` warning and a passed run whose stop was not confirmed ([#4276](https://github.com/lushly-dev/afd/issues/4276)) | Merged in [#4565](https://github.com/lushly-dev/afd/pull/4565) on 2026-12-07. [Approach](https://github.com/lushly-dev/afd/issues/4276#issuecomment-7476377524), corrected twice once the code was read: [first](https://github.com/lushly-dev/afd/issues/4276#issuecomment-7476523976) (the doctor is Umbel's `workspace-doctor`, and both settings are Umbel's) and [second](https://github.com/lushly-dev/afd/issues/4276#issuecomment-7477102109) (the lane cannot accept such a pass). Built: `install` reads `limits.compiled_calls`, and at most one fewer `run-wait` calls wait at once. A wait past that answers at once with a `WAITS_BUSY` warning, so waits never take every turn. Other calls still share the turns. Umbel's existing `plugins.first_class` check already warns, naming `run-wait` and `run-stop`, when `mcp.first_class_tools` is unset. A Loam OS test now pins that warning, and pins the pass with the example's list. A run that passed but whose final stop was not confirmed stays `passed` with no fault. Its machine is held, and no output is copied. `run-get` and `run-wait` now show `stopUnconfirmed`, which they did not before. With no verify record the lane cannot push such a pass, and until now it ejected the branch as `final-failed` at the push. `botcore-factory`'s lane now treats it as a host fault: it destroys the held machine (released only once the container is shown gone) and validates the branch again in a new machine, counted with the host's other faults. If the destroy cannot confirm the container gone, the branch cannot validate again (one machine per branch), so it emits a `machine-held` event and pauses for the operator. Each test was seen failing without its change: the wait bound (removed, and its place never given back), the view, and the lane's handling. Checked on 2026-12-07 on the Windows machine: `cargo fmt --check`, `cargo clippy -D warnings` and the new tests in `endpoints/loam-os`, and the factory plugin's new tests | [`src/runs.rs`](../../../../endpoints/loam-os/src/runs.rs), [`tests/it/runs.rs`](../../../../endpoints/loam-os/tests/it/runs.rs), [`tests/it/host_status.rs`](../../../../endpoints/loam-os/tests/it/host_status.rs), [`lane_machine.py`](../../../../endpoints/botcore/plugins/botcore-factory/src/botcore_factory/lane_machine.py), [README](../../../../endpoints/loam-os/README.md#runs) |
| M2 step 1: measure how a checkpoint is kept on the lane host ([#4873](https://github.com/lushly-dev/afd/issues/4873)) | Measurements merged in [#4932](https://github.com/lushly-dev/afd/pull/4932). The session left cleanup of `m2m-*` and `/dev-work/m2-measure` for after merge. Measured on Ghostwheel on 2026-12-10/11 (no host code) and **chose XFS reflink copy** (`cp -a --reflink=always` between ordinary Docker local volumes) for steps 2 to 4. Cold `pnpm verify --all` (`9ab8a3761`, `none` with `UV_OFFLINE=1` after multi-tool `bin/install.sh` on Docker's bridge): 11,143 s (3 h 06 min; overlapped ~80 min with the re-pin check), 201 of 205 passed (all 4 failures are [#4900](https://github.com/lushly-dev/afd/issues/4900)); reflink warm same-head (`m2m-b2`): 9,346 s (2 h 36 min, upper-bound saving 1,797 s / 16.1% due to the cold-run overlap), 198 of 205 (4 `#4900` + 3 missing `uv` cache); reflink warm one-merge-ahead (`m2m-b3`, `eca549e3a`, load-contaminated at 61.33): 9,781 s, same 198 of 205. Checkpoint copy: 5.48 s; machine start: 5.75–6.34 s; live checkpoint removal under `m2m-b3`: 6.93 s with machine intact and restartable. Runs used the prior pinned image (`sha256:6dc0c3ee…`), not `sha256:1edc3794…` | [M2 plan](m2.plan.md#steps), [M2 step 1 measurements](#2026-12-11-m2-step-1-checkpoint-mechanism-measurements-on-the-lane-host-4873) |
| M2 step 2: checkpoint records and `checkpoint-list` ([#4874](https://github.com/lushly-dev/afd/issues/4874)) | Merged in [#5009](https://github.com/lushly-dev/afd/pull/5009): full `checkpoint_steps` in `run-start` shape (`label`, `args`, `network`, `timeout_seconds`, `env`, `pass_line`) checked by `Config::problems()` / `workspace-doctor` (including `secret_patterns` as `SECRET_IN_CONFIG`); `[checkpoints]` config (`keep`, optional `path`); `host.json` `maxTimeoutSeconds` and `warm`/`warm-red` `build` timeout raised to `18,000 s` with `build` under `registries`, matching `examples/umbel.toml` (`pass_line = "[verify] summary"`); `CheckpointRecord` (`state/loamos/records/checkpoints/<id>.json`, required `state` `Creating`/`Ready`, `checkpoint_of_dispatch`, tree metadata-manifest digest); `checkpoint-list` (droppable, digest-journaled `keep = []`, discovery-exposed, newest-first with dynamic `current`/`stale` against the pinned image digest, `REPOSITORY_NOT_ALLOWED`); `host-status` exposing `checkpointSteps`, `checkpoints` and accounting for recorded checkpoint volumes in `unlisted.volumes`; `Runtime` checkpoint calls (`supports_checkpoints`, `create_checkpoint`, `clone_checkpoint`, `remove_checkpoint`) using `--user 0:0` + `CHOWN`/`DAC_OVERRIDE`/`FOWNER` `cp -a --reflink=always` helper containers on `CliRuntime` (Docker only; Podman refuses as unsupported) and in-memory copy isolation on `FakeRuntime`, plus a by-hand `real_checkpoint` test in `tests/it/real_runtime.rs` for an XFS Docker host; `warm` and `warm-red` fixtures wired into the harness (13's `checkpoint-list` step passes alone; 12 and 13 stop at step 0). Checked 2026-12-12 on Linux: `cargo fmt --all --check`, `cargo clippy --locked --all-targets -- -D warnings`, and `cargo test --no-fail-fast --locked` in `endpoints/loam-os` (122 unit + 297 integration tests passed, 9 by-hand ignored) | [`src/checkpoints.rs`](../../../../endpoints/loam-os/src/checkpoints.rs), [`src/runtime/checkpoint.rs`](../../../../endpoints/loam-os/src/runtime/checkpoint.rs), [`tests/it/checkpoints.rs`](../../../../endpoints/loam-os/tests/it/checkpoints.rs), [M2 plan](m2.plan.md#steps) |
| M2 step 3: `checkpoint-create` ([#4875](https://github.com/lushly-dev/afd/issues/4875)) | Merged in [#5171](https://github.com/lushly-dev/afd/pull/5171): implemented `checkpoint-create` (`JournalPolicy::Required`, digest `keep = []`, discovery-exposed, `effects = ["plugin-state", "external"]`) with the full refusal table (`NOT_FOUND`, `RUN_ACTIVE`, `NOT_ON_BASE`, `RUN_NOT_PASSED`, `RUN_NOT_CONFIGURED`, `MACHINE_NOT_READY` for broken/destroyed/missing-container/non-cold `from`/shared mount, `MACHINE_HELD`, `CHECKPOINT_IN_PROGRESS`, `CHECKPOINTS_UNSUPPORTED` naming `podman`, `REPOSITORY_NOT_ALLOWED`, `RUNTIME_UNAVAILABLE`, `RECORDS_UNREADABLE`/`RECORDS_UNWRITABLE`, `JOURNAL_UNAVAILABLE`); host-side base-head enforcement via `RunRecord.base_branch_head` recorded at `run-start` from `Source::branch_head`, exact `checkpointSteps` matching across every field (`label`, `args`, `network`, `timeoutSeconds`, `env`, `passLine` with no extra `env`), `Runtime::halt` / `halt_owned` (`stop -t 0`) stopping the machine without restarting before copying volumes, idempotent repeat (`created: false`, no second copy), machine reservation (`MachineRecord.checkpointing`) blocking `run-start`, idle `machine-destroy`, reaper and concurrent `checkpoint-create` through copy completion with rollback on copy failure and discard on `machine-destroy --force`, active helper-container accounting in `host-status`, and `host-recover` restart cleanup of interrupted `Creating` checkpoints, stale reservations and unsettled `checkpoint-create` journal intents; real machines with the shared `downloads` cache remain refused until step 4; scenarios 12 and 13 advance to their first two steps (and 13's `checkpoint-list` alone) using fake machines with private mounts. Checked 2026-12-14 on Linux: `cargo fmt --all --check`, `cargo clippy --locked --all-targets -- -D warnings`, and `cargo test --no-fail-fast --locked` in `endpoints/loam-os` (126 unit + 307 integration tests passed, 9 by-hand ignored) | [`src/checkpoints.rs`](../../../../endpoints/loam-os/src/checkpoints.rs), [`src/recover.rs`](../../../../endpoints/loam-os/src/recover.rs), [`tests/it/checkpoints.rs`](../../../../endpoints/loam-os/tests/it/checkpoints.rs), [M2 plan](m2.plan.md#steps) |
| M2 step 4: a machine from a checkpoint, and the shared `downloads` volume retired ([#4876](https://github.com/lushly-dev/afd/issues/4876)) | In progress on `t3/loam-os-m2-checkpoint-scenarios` (2026-12-15): implemented `machine-create`'s `checkpoint` (`"current"` or `c-…` id, validated before allocating volumes or replacing broken machines: `CHECKPOINT_STALE` with `"current"` resolved against the repository's pinned image digest before checking image overrides, `NOT_FOUND` for missing/`Creating`/foreign-repository checkpoints on the same image, `CHECKPOINTS_UNSUPPORTED` on Podman; repeat idempotence by image digest and `ALREADY_EXISTS` on mismatch); retired the repository-shared `downloads` volume and removed `POLICY_CONFLICT` (`src/policy_guard.rs`), making every mount (`work`, `build`, `downloads`) private per machine (`access: "private"`, removed by `machine-destroy`, scenario 08 updated to `[work, build, downloads]`, `real_exit.rs`/`real_runtime.rs` cleanup updated); recorded `from { checkpoint, head }` on machines and runs; added bounded-timeout `Source::is_ancestor` / `GitMirror::is_ancestor` and `warm_checkout_commands` for compatible first runs (rebuilding `.git` cleanly from the restricted bundle via `rm -rf .git`, `init`, `fetch`, `read-tree`, `status -uno`, `clean -fd`, detached `checkout` so extra checkpoint-build commits/stashes are stripped while preserving `.gitignore`d dependencies and unchanged tracked file mtimes, updating `main` and `origin/main` to `base`) with cold `replace_work` + fresh clone fallback when incompatible or on later runs; added `UV_CACHE_DIR=/loam/downloads/uv` to step `hostEnv` (leaving `PNPM_STORE_DIR` in `/loam/work`); settled per-machine `size.diskGb` accounting on per-mount checkpoint baseline subtraction (`writable_layer + Σ max(0, vol_bytes - baseline_bytes)`, captured in `CheckpointRecord.mount_bytes` -> `MachineRecord.baseline_bytes` with apparent-byte `du -sb`/`du -sxb` consistency across plain Docker and Colima, now counting `downloads`, clearing `"work"` baseline on `replace_work`); refused `run-start` on legacy shared-mount machines (`MACHINE_NOT_READY`, `reason: "shared-mount"`) and made unmounted legacy cache volumes prunable by `host-prune`; all 18 scenarios (including 08, 12 and 13) run complete in the harness. Checked 2026-12-15 on Linux: `cargo fmt --all --check`, `cargo clippy --locked --all-targets -- -D warnings`, and `cargo test --no-fail-fast --locked` in `endpoints/loam-os` (130 unit + 316 integration tests passed, 9 by-hand ignored, including real-`git` warm/cold checkout tests) plus `pnpm verify`. Not run: XFS reflink real-runtime checks (this host's `/var/lib/docker` is `ext4`, not XFS `reflink=1`) | [`src/machines/checkpoint.rs`](../../../../endpoints/loam-os/src/machines/checkpoint.rs), [`src/machines/destroy.rs`](../../../../endpoints/loam-os/src/machines/destroy.rs), [`src/supervisor/checkout.rs`](../../../../endpoints/loam-os/src/supervisor/checkout.rs), [`tests/it/warm_start.rs`](../../../../endpoints/loam-os/tests/it/warm_start.rs), [M2 plan](m2.plan.md#steps) |
| M2 step 5: checkpoint retention and the lane host's disk ([#4877](https://github.com/lushly-dev/afd/issues/4877)) | Merged. Prune and the reaper keep ready checkpoints per repository and protect live references through the last destroy. Linux host admission and status use physical disk space on the selected filesystem. The doctor checks reflink support. | [M2 plan](m2.plan.md#steps) |
| M2 step 6: the lane makes checkpoints and starts machines from them ([#4878](https://github.com/lushly-dev/afd/issues/4878)) | Implemented and tested offline. The [machine lane](../../../../endpoints/loam-os/README.md) defaults to cold starts. Explicit `machine_checkpoints = true` enables main builds, serialized coverage and warm branch starts. A pending allocation can still reach the 30-minute hold limit across a long deferral while an already-running branch holds its machine. A successful new allocation resets the timer. Live validation remains on hold (ev-132). | [M2 plan](m2.plan.md#steps) |
| M2 step 7: exit ([#4879](https://github.com/lushly-dev/afd/issues/4879)) | Open. The [image was re-pinned](#2026-12-11-session-image-rebuilt-and-re-pinned-on-the-lane-host-3262-4464) in [#4891](https://github.com/lushly-dev/afd/pull/4891) ([#4477](https://github.com/lushly-dev/afd/issues/4477)). The exit run still needs steps 3–6. | [M2 plan](m2.plan.md#steps) |
| M3 to M5 | Direction only, with no scenarios and no exit. M3 is specified when M1 exits (due since 2026-12-07, when M1 exited), M4 when M3 exits and M5 when M4 exits. Waiting for M3: remote sources for the host's mirror ([#4277](https://github.com/lushly-dev/afd/issues/4277), split from [#3167](https://github.com/lushly-dev/afd/issues/3167) on 2026-12-05) | Proposal, [Milestones](loam-os.proposal.md#milestones) |

## M0 measurements

### 2026-11-26: the session image on the Windows machine (amd64)

Measured on the Windows machine (Windows 11, Docker Desktop with BuildKit 0.34.2, a linux/amd64
engine given 32 processors and 31 GiB). **These are not the lane host's numbers:** the lane host is
Apple silicon, so its machines are arm64, and nothing has been built or run there yet (superseded
2026-11-26: [M0 measurements on the lane host](#m0-measurements-on-the-lane-host)). Other sessions
used the Windows machine, and at times its container engine, throughout, so durations are upper
bounds.

**The image**, built from [`endpoints/loam-os/image/Containerfile`](../../../../endpoints/loam-os/image/Containerfile)
as it merges here (Ubuntu 26.04):

| | amd64 | arm64 |
| --- | --- | --- |
| Index digest (containerd store, `docker images --digests`) | `sha256:8ceeab5dd94e46b644a7ff81fb3aeaf257d03b43fa6c5556a1a72df58787213e` | `sha256:c82179c16cec89fdd3bc96f481a61e3e571c23b72fce7ff2c332be0aac421902` |
| Size, unpacked / compressed layers | 5.24 GB / 1.38 GB | 5.02 GB / 1.33 GB |
| Build time | 286 s, from nothing but the uv stage | 607 s under QEMU emulation; toolchain smoke-checked (`node`, `pnpm`, `rustc` with `wasm32-wasip2`, Python, Git, CMake, both browsers, WebKitGTK), no suite run |

Runs 4 and 5 used the build before a comment in the file was corrected, `sha256:a9c6df1b…`: the
same layers and creation time, with only the index's provenance attestation different.
These digests are the Windows machine's local builds and pin nothing: the image to pin is the one
built on the lane host (runbook,
[Pin it by digest](../../../operations/loam-os-image.md#pin-it-by-digest)).

**`pnpm verify --all` in it**, run as `agent` in a container (`--init --shm-size=2g`, the
default seccomp profile, no added privileges) from a clean clone made inside it, with
`--keep-going`. Runs 1 to 3 used earlier versions of the file on Ubuntu 24.04; independent
review then found that CI's `ubuntu-latest` has been 26.04 since 2026-10-30, and the file moved
to it for runs 4 and 5:

| Run | Image | `main` | Result | Time |
| --- | --- | --- | --- | --- |
| 1 | 24.04, the first version | `7e75987e9` | 160 of 167 steps pass | Clone 30 s, install 21 s, verify 6832 s |
| 2 | 24.04, with run 1's fixes | `7e75987e9` | 167 of 167 pass | Clone 28 s, install 10 s, verify 6686 s; another session's two verify containers ran during its first 30 minutes |
| 3 | Run 2's container, network removed | `7e75987e9` | 163 of 167 pass | Every `node_modules` removed, `pnpm install --frozen-lockfile --offline` 1 s, verify 5631 s |
| 4 | 26.04, as merged | `4a5118f69` | **167 of 167 pass** | Clone 30 s, install 9 s, verify 6612 s (1 h 50 min) |
| 5 | Run 4's container, network removed | `4a5118f69` | 163 of 167 pass, the same four as run 3 | Every `node_modules` removed, offline install 1 s, verify 5482 s |

Run 4's time by workflow, in seconds: `loam.yml` 2208 (`test:browser` 1002 and `test:walk` 855
of it), `loam-plugins.yml` 1349 (the mail engine's two debug test runs, 637 and 629),
`specimen.yml` 984, `umbel.yml` 519, `cpp.yml` 234, `rust.yml` 224, `conformance.yml` 217,
`botcore-factory.yml` 182, the check 155, `botcore.yml` 139, `fast-af.yml` 89, `loam-desktop.yml`
83, `python.yml` 79, `hosted-fixtures.yml` 67, `violet.yml` 47, and under 20 each for
`health-dashboard.yml`, `alfred.yml`, `auth-browser.yml` and `health.yml`.

After runs 4 and 5 the container held 53 GB beyond the image (run 1's, on 24.04, held 67 GB):
dependencies, every workspace's `target` and the caches. A machine's `build` and `downloads`
volumes need room for that.

**Run 1's failures, and what changed.** Seven steps failed: six because of the image and one
flaky test.

- Specimen's Chromium did not start (`test:specimen`, `test:stories`, loam-web's
  `test:browser`, loam-app-violet's `test:specimen`): the runtime's default seccomp profile
  refuses the user namespace Chromium's sandbox needs, and the Specimen host cannot see that in
  the kernel's settings. The image sets `SPECIMEN_CHROMIUM_SANDBOX=0`, the switch
  `foundations/specimen/README.md` names for a container.
- The browsers were in a shared, root-owned `PLAYWRIGHT_BROWSERS_PATH`. Better Auth's
  hosted-fixture runner starts with only `PATH`, `HOME` and `TMPDIR`, so it did not find them
  (`hosted-fixtures.yml`), and Specimen's packed-consumer check inside `test:specimen`
  (`tests/consumers/specimen/verify-artifacts.mjs`) could not install into it. They are now in
  the user's default `~/.cache/ms-playwright`, as on CI.
- Ubuntu 24.04's Git 2.43 prints a UTC `%aI` as `+00:00`, and a botcore-factory test expects
  the `Z` of later Git. Run 2 took Git from the git-core PPA; on 26.04 the archive's Git 2.53
  prints `Z`. The test is [#2636](https://github.com/lushly-dev/afd/issues/2636).
- Umbel's `two_writer_processes_and_a_reader_here` ran past its store lock's timeout under the
  run's load. Alone it passed three times out of three, and it passed in runs 2 and 4:
  [#2637](https://github.com/lushly-dev/afd/issues/2637).

No suite failed only because it ran on Linux.

**With no network (runs 3 and 5).** The proposal's aim is an install step under `registries`
and a validate step under `none` ([Network](loam-os.proposal.md#network)). After an online
install and a full run, `pnpm install --offline` relinks every `node_modules` from the store, and
Cargo, uv's environments, CMake's fetched dependencies and the browsers all run from what the
first run left. The same four steps failed both times:

- Three build a wheel with build isolation, and uv asks PyPI for the build backend
  (`setuptools`, `hatchling`): health-dashboard's `verify-health-isolation.mjs` and the
  `package_smoke.py` of Botcore and Health. With `UV_OFFLINE=1` all three pass with no
  network, on both images, so a validate step under `none` needs the host to set it.
- botcore-factory's `test_push_uses_the_worktree_record_accepted_by_the_real_pre_push_decision`
  read the verify record the previous run had written in the clone: `scripts/pre-push.mjs`
  resolves the record's path against its own checkout, which shows on a second run in one
  primary clone, network or not ([#2659](https://github.com/lushly-dev/afd/issues/2659)).

So, given `UV_OFFLINE=1`, this repository validates with no network once its install step has
fetched (corrected 2026-11-26: runs 3 and 5 reused a container after a full online run, so what is
shown is no network after an online run has fetched and built; after the install step alone is
M1's to measure, [What is not verified](#what-is-not-verified)). Which hosts that install step
reaches is not yet measured (superseded 2026-11-26: measured through a proxy on the lane host,
[M0 measurements on the lane host](#m0-measurements-on-the-lane-host)).

## M0 measurements on the lane host

### 2026-11-26: the lane host (arm64)

Measured on the lane host, the always-on Mac: a Mac mini with an Apple M4 (10 cores, 24 GB), macOS
27.2. The runtime is Colima 0.10.3 (Lima 2.3.0, Apple's Virtualization framework with Rosetta,
virtiofs), installed that day at the owner's word; its engine is Docker 29.5.2 for linux/arm64 with
the containerd image store. Its virtual machine has 6 processors, 16 GB and a 200 GB disk, kept on
the external Dev volume
([runbook](../../../operations/loam-os-image.md#container-runtime-on-the-macos-lane-host)). The factory's
and Lushly's lanes ran throughout: sampled every five minutes during run 1, the host's load average
was between 14 and 189, and macOS reported 35 to 62 % of memory free. All durations are upper
bounds.

**The image**, built natively for linux/arm64 from the container file on `main` at `0c3f113c7`,
with `docker buildx build --platform linux/arm64 --load`:

| | The lane host (arm64, native) |
| --- | --- |
| Index digest | `sha256:1403e876e7d7e29def2c85ebd13744736a5d239dbeaeb1c8956a5f513ccb6e67` |
| Size, unpacked / compressed layers | 5.02 GB / 1.33 GB |
| Build time | 405 s from an empty cache, unpacking into the image store 108 s of it (the Windows machine's arm64 build under emulation: 607 s) |

This is the digest the lane host pins (`~/loam-os/umbel.toml`).

**The host.** `cargo install --path . --locked --root ~/.local` from `endpoints/loam-os` took
456 s on four jobs, beside the image build. From the repository's root,
`cargo install --path endpoints/loam-os` picked the default toolchain (1.94) instead of the unit's
1.100.0 and refused, so the runbook now says to install from the unit's folder. In the workspace
`~/loam-os` (`command = "/opt/homebrew/bin/docker"`, one repository, the `afd` checkout as its
`source`, a size of 6 processors, 14 GB and 80 GB, capacity for one machine and 180 GB with 20 GB
kept free):

- `workspace-doctor`: every check passes, `plugins.config_checks` included.
- `host-status`: `runtime` `{ kind: docker, version: 29.5.2, reachable: true, error: null }`, the
  image by the digest above with its toolchain (Node 26.13.1, pnpm 12.22.0, Rust 1.100.0),
  `unlisted` `{ containers: 0, volumes: 0, error: null }`, the journal `best-effort` (Umbel D208),
  0.4 s a call.
- **The service.** The runbook's launchd agent on `127.0.0.1:7420` ran as written: launchd kept it
  up, `host-status` over MCP answered with the runtime reachable, a call without the bearer token
  got HTTP 401, and `loam-os call host-status` still answered beside it. The workspace stays on
  the internal disk: a job launchd starts cannot read the external Dev volume until macOS has its
  consent for that binary ([runbook](../../../operations/loam-os-image.md#container-runtime-on-the-macos-lane-host)). The
  Docker client still reaches Colima's socket there.

**`pnpm verify --all` in it**, as on the Windows machine: as `agent` in a container
(`--init --shm-size=2g`, the default seccomp profile, no added privileges), from a clean clone made
inside it, with `--keep-going`:

| Run | `main` | Result | Time |
| --- | --- | --- | --- |
| 1 | `0c3f113c7` | 167 of 170 steps pass | Clone 14 s, install 6 s, verify 12716 s (3 h 32 min) |
| 2 | Run 1's container, network removed, `UV_OFFLINE=1` | 167 of 170 pass | Every `node_modules` removed, `pnpm install --frozen-lockfile --offline` 4 s, verify 7113 s (1 h 59 min) |
| 3 | `660ecec09`, a fresh container | 170 of 171 pass | Clone 16 s, install 6 s, verify 10600 s (2 h 57 min) |

Run 3's one failure was the check, on the todo backend's thousand-writes test alone
([#2799](https://github.com/lushly-dev/afd/issues/2799)): every other step passed, among them
`test:stories` ([#2767](https://github.com/lushly-dev/afd/issues/2767)) and Umbel's store tests
([#2800](https://github.com/lushly-dev/afd/issues/2800)). By then `main` had
[#2701](https://github.com/lushly-dev/afd/pull/2701) (the child processes' lock wait) and
[#2731](https://github.com/lushly-dev/afd/pull/2731) (the pack check's remounting), though neither
addresses #2800 or the page deadline of #2767, so passing here shows less load, not a fix. In the same container, `pnpm check:all` on its own failed on that test again (15,483 ms) at a
host load average of 8 to 12, so the check's own parallel tests are load enough; with
`TMPDIR=/dev/shm`, where the test's database syncs cost nothing, the check did not fail on it.
Run 3 took 10600 s against run 1's 12716 s, with the host less loaded in the evening: `loam.yml`
3206 s, `loam-plugins.yml` 2103, `specimen.yml` 1162, `umbel.yml` 1147, `rust.yml` 836.

Run 1's time by workflow, in seconds: `loam.yml` 3633 (`test:browser` 1746 and `test:walk` 1182
of it), `umbel.yml` 2094 (its workspace tests 1257), `loam-plugins.yml` 2087 (the mail engine's
two debug test runs, 969 and 893), `rust.yml` 1365, `specimen.yml` 1029, `conformance.yml` 386,
the check 369, `cpp.yml` 364, `loam-desktop.yml` 311, `fast-af.yml` 285, `botcore-factory.yml`
280, `botcore.yml` 176, `python.yml` 115, `hosted-fixtures.yml` 84, `violet.yml` 68, and under
40 each for `health-dashboard.yml`, `auth-browser.yml`, `alfred.yml` and `health.yml`. Against the
Windows machine's run 4 (6612 s on 32 processors), this machine took about twice as long on 6: the
Rust and browser suites, which use every processor, grew the most.

The container peaked at 12.2 GB of memory (Umbel's workspace tests) and held 54.8 GB beyond the
image after the run. The virtual machine's data disk then took 63 GB on the Dev volume.

**Run 1's three failures, each re-run on its own in the same container:**

- The check: `src/store/sqlite.test.ts > SqliteStore > keeps order past a thousand writes in one
  millisecond` in the TypeScript todo backend timed out at Vitest's 5 s while the check ran every
  package's tests at once. Alone it passed three times out of three, and the package's whole suite
  passed. It makes 1,500 writes, each synced to disk (local-db's SQLite adapter sets
  `synchronous = FULL`), on a virtual disk that is a file on an external USB SSD, and it failed in
  every full run here: [#2799](https://github.com/lushly-dev/afd/issues/2799). **Load on the
  disk**: run 3 below shows the check alone fails it, and that it passes with its temporary files
  on tmpfs.
- `umbel.yml`'s `cargo test -p umbel-store -p umbel-store-embedded`: four tests failed on
  `busy: a lock wait ran past the lock timeout`. Their writers in child processes are
  [#2637](https://github.com/lushly-dev/afd/issues/2637), and
  [#2701](https://github.com/lushly-dev/afd/pull/2701), merged after `0c3f113c7`, gives those
  children 60 s. One of them, `memory_conformance::the_memory_groups_pass`, failed on both a child
  process case (`two_processes_write_densely`) and `two_threads_write_densely_and_read_their_writes`,
  which contends between two threads in one process on the default 5 s that #2701 does not change:
  [#2800](https://github.com/lushly-dev/afd/issues/2800). Alone the command failed once and passed
  once. **Load**; the child-process part fixed on `main` since.
- `specimen.yml`'s `pnpm test:stories`: all 410 stories passed, then opening a page ran past
  Specimen's 10 s deadline. It failed the same way re-run alone, in a sequence of re-runs that began at a
  host load average of 33 (one-minute), passed when the host's was between 6 and 13 (536 s), and passed again with six
  busy loops inside the container (983 s; the host's 11 at its start). So it follows the load
  outside the virtual machine, not inside it; that is an inference from four runs, not a
  measurement of the cause.
  [#2767](https://github.com/lushly-dev/afd/issues/2767). **Load.**

No step failed because it ran on arm64 or on Linux.

**With no network (run 2).** After run 1 and its re-runs, the container's network was removed
(a request to the npm registry failed), every `node_modules` removed and relinked offline, and
`pnpm verify --all --keep-going` run with `UV_OFFLINE=1`. Nothing failed for want of the network:
the three steps that build a wheel with build isolation (health-dashboard's
`verify-health-isolation.mjs`, the `package_smoke.py` of Botcore and Health) passed, as on the
Windows machine with `UV_OFFLINE=1`, and so did `pnpm test:stories`, whose `violet-message-media`
story asks MDN for audio ([#2752](https://github.com/lushly-dev/afd/issues/2752)). botcore-factory's
tests passed too: run 1 failed, so it wrote no verify record for them to read
([#2659](https://github.com/lushly-dev/afd/issues/2659), fixed since by
[#2692](https://github.com/lushly-dev/afd/pull/2692)). Three steps failed, each on a timing limit.
The failing tests of the first two passed alone in the same container with no network; the steps
themselves were not re-run whole after run 2:

- The check: the todo backend's thousand-writes test again ([#2799](https://github.com/lushly-dev/afd/issues/2799)), and the Loam kernel's
  `mounted-approvals.test.ts` > `P5-A6` > `asks once with the preview; …` at Vitest's 5 s. Alone,
  three times each, they passed: the todo test in 2.8 to 3.3 s, over half its limit, and the
  kernel test file in about 4 s. The kernel package's whole suite passed too (34 s); the todo
  package's had passed alone after run 1. **Load.**
- `fast-af.yml`'s `violet-elements test:browser`: `violet-data-grid.spec.ts` > `bounds 10k by 61
  presentation work and reuses sort keys across direction changes` measured 546.8 ms against its
  500 ms budget. Alone it passed three times, and the whole suite once. **Load.**
- Umbel's store tests: only `two_threads_write_densely_and_read_their_writes`
  ([#2800](https://github.com/lushly-dev/afd/issues/2800)) failed, behind
  `conformance::the_suite_passes`. It was not re-run after run 2; its only re-run alone is run 1's
  (failed once, passed once). **Load.**

Run 2 took 7113 s against run 1's 12716 s because every Rust build and the C++ build were already
done: `loam.yml` 2644 s, `loam-plugins.yml` 1501, `specimen.yml` 920, `umbel.yml` 706.

So on this host too, given `UV_OFFLINE=1`, this repository validates with no network once an
online run has fetched and built.

**Through a proxy.** In a second container on an internal network whose only way out was a
logging proxy (tinyproxy, `HTTPS_PROXY` and `HTTP_PROXY` set), the install step alone, on `main`
at `0c3f113c7`, took 159 s, and every part passed: the clone (38 s), `pnpm install
--frozen-lockfile` (30 s), `uv sync` in the six uv projects, `cargo fetch --locked` in the seven
Cargo workspaces, and CMake's configure of `packages/cpp`. A direct connection from it was
refused. pnpm, git, uv, Cargo and CMake all honoured the proxy. It opened connections to eight
hosts: `registry.npmjs.org` (876), `files.pythonhosted.org` (198), `static.crates.io` (10),
`index.crates.io` (7), `pypi.org` (2), and three that the example's `registries` policy does not
list: `github.com` (the clone, and CMake's `FetchContent`), `release-assets.githubusercontent.com`
and `raw.githubusercontent.com` (CMake's `FetchContent` of the C++ dependencies). Nothing reached
`cdn.playwright.dev`: the browsers are in the image. In M1 the clone comes from the host's mirror,
but CMake still asks `github.com` first (`packages/cpp/cmake/AfdDependencies.cmake` downloads from
`github.com/…/releases/download/…`, which redirects), so `registries` needs all three GitHub hosts
beyond what it lists, or the C++ dependencies in the image.

**Disk limits and which disk.** With the containerd snapshotter on ext4, Docker accepts
`--storage-opt size=1G` and ignores it: a container started with it wrote 1.5 GB into its root.
The engine's data disk is one ext4 file system for every container, so a machine's disk limit
cannot come from the runtime here. Inside the virtual machine, `df` on `/var/lib/docker` is what
the machines use. On the host, the data disk is a sparse file that grows as the machine writes
and does not shrink when it deletes: after run 1's container was removed, the virtual machine's
file system went from 59 GB used to 8 GB, while the file on the Dev volume stayed at 73 GB until
`fstrim -v /var/lib/docker` in the virtual machine (6 s, 65 GB trimmed) brought it to 9.5 GB. The
file system is mounted without `discard`; Ubuntu's weekly `fstrim.timer` is the only trim. So the
host must measure inside the virtual machine, or trim after it destroys a machine, before it
compares disk use with its level before a run (M1's exit).

**Checkpoints.** The engine has no experimental mode and no CRIU, so `docker checkpoint` is not
available: a checkpoint here is a file system, not a process. `docker commit` of run 1's
container after both runs (about 55 GB of changes beyond the image: dependencies, every `target`
and the caches) had written about 8 GB into the image store after 21 minutes, when it was
cancelled; the virtual machine's disk went back to where it was. It did not finish in 21 minutes;
at that rate, an estimate, a whole-container commit would take more than two hours. So a committed
container is not a usable checkpoint here. Keeping the warm state in volumes that can be
snapshotted or copied (the dependency stores and build directories) is untried; M2 measures it.

**The journal.** Twenty `host-status` calls added 1,420 bytes each to `state/journal.jsonl`: the
whole result is written, not a digest. A lane that reads `host-status` every 10 s would add about
12 MB a day.

**A cell's commit that is not queued.** A commit made with `git commit-tree` in a worktree, with no
ref anywhere, sits in the object store the worktrees share with the lane's checkout. Into an empty
bare mirror, `git fetch <the lane's checkout> <sha>` over protocol version 2 (Git 2.54's default)
fetched it with its history in 3 s; into a mirror already holding `main`, in 0.07 s. (The source
was the lane host's primary checkout, which the worktrees' objects live in.) Protocol
version 0 refuses it (`Server does not allow request for unadvertised object`), so the host must not
force version 0.

**Copying a checkout's history.** `main`'s history is 1,911 commits in a 47 MB pack. On the host,
from that mirror, a clone took about 5 s (49 MB of `.git`, 162 MB with the working tree), a
shallow clone 8 s (28 MB) and `--shared` 10 s; the host's load made those noisy, and checking the
tree out costs the most. A clone of every branch from GitHub inside the container took 14 s (351
MB of `.git`). Either is negligible beside a validation of more than three hours.

**The cost of the runtime.** The virtual machine took 43 s to start the first time. Apple's
Virtualization framework showed its full 16 GB resident while it ran, leaving the lanes about 8 GB.
Nothing it keeps is on the internal disk except Colima's 322 MB download cache. Its LaunchAgent
(`dev.lushly.colima`) runs `colima start` under launchd. Its first run waited about nine minutes,
most likely for macOS's consent to read the external volume, given at the screen, and then found
the virtual machine already up; with the virtual machine stopped, a kick of the agent started it
within 25 s. Logging in again has not been tried ([runbook](../../../operations/loam-os-image.md#container-runtime-on-the-macos-lane-host)) (checked
2026-11-27: still not tried, since the lane host has not restarted or been logged in to since; see
below).

### 2026-11-27: the re-run on the lane host

The same host, the same Colima virtual machine (6 processors, 16 GB, 200 GB) and the same pinned
image, `sha256:1403e876…`, still present by digest. The container file and every pin it reads
(`rust-toolchain.toml`, `.nvmrc`, `packageManager`) were unchanged on `main` since `0c3f113c7`, so
the image was not rebuilt. The runs follow the runbook's
[Check it before use](../../../operations/loam-os-image.md#check-it-before-use) with the same flags
and no other limits. Each one cloned `main` into a fresh container, as `agent`.

**Did Colima start after login? Not tested: there has been no login.** The lane host last started on
2026-11-22 at 14:24 (`last reboot`, `kern.boottime`). Its console login from 14:25 that day is still
open, and later entries in `last` are terminal sessions only. The LaunchAgent was installed on
2026-11-26 at 12:18, after both. At 00:42 on 2026-11-27:

- `colima status`: running (Virtualization framework, aarch64, docker, virtiofs).
- `launchctl print gui/501/dev.lushly.colima`: `state = not running` (it runs `colima start` and
  exits), `runs = 26`, `last exit code = 0`.
- The agent's log: 25 runs between 12:28 and 22:12 on 2026-11-26 printed
  `already running, ignoring`. One at 22:29:51 started the machine (ready at 22:30:08), which
  matches the M0 exit session's kick of the agent with the machine stopped.

So `RunAtLoad` at a real login is still unproven. The repeated runs are most likely
`StartOnMount`, which runs the agent at every volume mount, and they cost nothing while the machine
is up. Nobody logged out or restarted the machine to test it.

**Load and disk at the start** (00:42): load average 5.45, 5.59, 7.65; `top` showed 22 GB of 24 GB physical memory
used, cache included. No containers. The internal disk had 45 GB free and the Dev volume 473 GB. Inside the virtual
machine, `/var/lib/docker` had 4.7 GB used of 196 GB, and the data disk's file took 5.9 GB on the
Dev volume. The factory's and Lushly's lanes ran throughout. Sampled every five minutes, the host's
one-minute load average was 4.8 to 49.6 in run 4, 4.5 to 109 in run 5 and 3.2 to 114 in run 6, and
`memory_pressure` reported 35 to 75 % of memory free.

**`pnpm verify --all` in it**, numbered after the earlier runs:

| Run | `main` | Result | Time |
| --- | --- | --- | --- |
| 4 | `4f19cc8b6`, with [#2815](https://github.com/lushly-dev/afd/pull/2815), a fresh container | 170 of 171 steps pass | Clone 11 s, install 5 s, verify 8708 s (2 h 25 min) |
| 5 | `cd67e3bd3`, a fresh container | 170 of 171 pass | Clone 19 s, install 12 s, verify 8749 s (2 h 26 min) |
| 6 | `871c97dcf`, a fresh container | 170 of 171 pass | Clone 17 s, install 6 s, verify 8598 s (2 h 23 min) |

The check passed in all three runs: 263 s, 423 s and 268 s. The todo backend's thousand-writes
test, which failed every check before #2815 ([#2799](https://github.com/lushly-dev/afd/issues/2799)),
did not fail again. Run 4 failed one step; runs 5 and 6 both failed a different one. Each failing
test was re-run on its own in a fresh container from the same image, at the commit of the run that
first failed it:

- **Run 4**, `loam-plugins.yml`'s `cargo test --no-fail-fast --locked` in the mail engine:
  `tests/cli.rs` > `a_command_runs_and_prints_its_result_as_json`. The second `mail-rebuild` call on
  the same data directory exited 1, and the assert prints no message. The same test passed in the
  `--features test-doubles` step right after. Alone, everything passed: the crate's whole suite
  (711 s), the test alone 30 of 30, the `cli` binary 30 of 30, and the same binary with
  `--test-threads=1` 30 of 30. The host's load average was 14 when the re-run started and 69 when
  it ended. The suspected cause, not proven, is a race between the store's `flock` and a child process forked by a parallel test:
  [#2855](https://github.com/lushly-dev/afd/issues/2855). **Rare, and not shown to depend on load.**
- **Runs 5 and 6**, `loam.yml`'s `loam-web test:browser`, the same one test of 604 each time:
  `keybindings.test.ts` > `P4-E9` >
  `puts an override in force with its source and what it shadows, and keeps its action`. At line
  212, after Escape and `shell-focus-next`, a poll for a focused element with a `data-part` ran out
  of time. Alone, the file failed 4 of 20 runs on this test, with the container's own load average
  at 1.2 to 2.2, while the host's other lanes ran (its one-minute load average 54 when the re-run
  started and 9 when it ended): [#2872](https://github.com/lushly-dev/afd/issues/2872). So it fails
  far more often than a rare race does, even with the container otherwise idle. Whether the host's
  load drives it is not measured, and its cause is suspected, not shown. `loam.yml` has been green
  on CI's runners.

Whether either failure depends on arm64 or Linux is unknown: #2855's suspected mechanism is not
specific to Linux, and #2872 was not tried on x86-64.

Time by workflow, in seconds, runs 4, 5 and 6, for the nine largest in runs 5 and 6:

| Workflow | Run 4 | Run 5 | Run 6 |
| --- | --- | --- | --- |
| `loam.yml` (`test:browser`, `test:walk`) | 2823 (1191, 994) | 2875 (1327, 978) | 2997 (1460, 1016) |
| `loam-plugins.yml` | 1875 | 1670 | 1644 |
| `umbel.yml` | 1126 | 932 | 896 |
| `specimen.yml` | 845 | 1060 | 1078 |
| `rust.yml` | 560 | 435 | 514 |
| The check | 263 | 423 | 268 |
| `conformance.yml` | 245 | 232 | 196 |
| `fast-af.yml` | 121 | 278 | 194 |
| `cpp.yml` | 197 | 189 | 174 |

Each run was about 2,000 s faster than run 3's 10600 s, and about 4,000 s faster than run 1's
12716 s. The container's memory peaked at 8.1 GiB (8.7 GB) in the five-minute samples, which miss short
peaks; run 1's 12.2 GB was measured otherwise.

### 2026-11-27: run 7, the exit run on the lane host

The same host, the same Colima virtual machine and the same pinned image, run the same way as
runs 4 to 6. `colima list` showed 6 processors, 16 GiB and a 200 GiB disk (`vz`, `virtiofs`,
aarch64), with the engine still Docker 29.5.2 for linux/arm64.
`loam-os-session@sha256:1403e876e7d7e29def2c85ebd13744736a5d239dbeaeb1c8956a5f513ccb6e67` was
still present by that digest. The container file, `rust-toolchain.toml`, `.nvmrc` and
`packageManager` were unchanged on `main` since `0c3f113c7`, so the image was not rebuilt.

**Did Colima start after login? Still not tested: there has been no login.** At 11:32 on
2026-11-27, `last reboot` still gave 2026-11-22 14:24 as the lane host's last start, and
`kern.boottime` agreed. The console login from 14:25 that day was still open, and every later
entry in `last` was a terminal session (the last one, `last -1`, on 2026-11-24 at 18:27). The
LaunchAgent dates from 2026-11-26, so `RunAtLoad` at a login is still unproven. The agent had
run 45 times, the last exiting 0. Its log's last 15 runs, from 03:49 to 11:17 that day, printed
only `already running, ignoring`, most likely from `StartOnMount`. Nobody logged out or restarted
the machine.

**The host at the start** (11:32): `uptime` 4 days 21 h, with a load average of 19.33, 17.72
and 13.19. `top` showed 22 GB of 24 GB physical memory used (10 GB of it compressed) and 1.3 GB
unused. There were no containers. The internal disk had 43 GiB free and the Dev volume 465 GiB
(`df -h`). Inside the virtual machine, `/var/lib/docker` used 4.7 GB of 196 GB, and the data disk's file
took 5.9 GB on the Dev volume. The five-minute load sampler died with its shell after its first
sample and was restarted at 13:36, so only three samples exist: a one-minute load of 28.7 at the
start, then 20.8 and 6.4 in the run's last ten minutes. Memory was 37 to 43 % free, and the
container used 5.4 GiB in the last two samples.

**`pnpm verify --all` in it:**

| Run | `main` | Result | Time |
| --- | --- | --- | --- |
| 7 | `f2d827efa`, with [#2887](https://github.com/lushly-dev/afd/pull/2887) (`8ff2e77`, #2855's fix) and [#2889](https://github.com/lushly-dev/afd/pull/2889) (`cb964e0`, #2872's), a fresh container | **171 of 171 steps pass**, exit 0 | Clone 30 s, install 11 s, verify 7790 s (2 h 10 min) |

Nothing failed, so nothing needed a re-run. `loam-web test:browser` passed all 606 of its tests,
`P4-E9`'s override test among them (843 ms). The mail engine's two test runs passed (751 s and
743 s), with #2855's `a_command_runs_and_prints_its_result_as_json` passing in both. This was the
fastest cold run on this host: 808 to 959 s under runs 4 to 6, and 2,810 s under run 3. Why is
not measured: the host's load at the start (19 to 29) was higher than run 4's, and with the
sampler gone there is no record of it during the run.

Time by workflow, in seconds, the nine largest:

| Workflow | Run 7 |
| --- | --- |
| `loam.yml` (`test:browser`, `test:walk`, `test:mounted`) | 2520 (1069, 942, 142) |
| `loam-plugins.yml` | 1586 |
| `umbel.yml` | 1022 |
| `specimen.yml` (`test:specimen`, `test:stories`) | 842 (413, 366) |
| `rust.yml` | 404 |
| The check | 280 |
| `conformance.yml` | 219 |
| `cpp.yml` | 179 |
| `fast-af.yml` | 154 |

**No verify record.** The run ended with `[verify] no record for pre-push: the checkout changed
while verify ran`. `git status --porcelain` in the container showed one untracked file,
`endpoints/umbel/store-embedded/core`, a 5.9 MB core dump of the store's integration-test binary.
It was written while `umbel.yml`'s `cargo test -p umbel-store -p umbel-store-embedded` ran, a
step that passed. The crash-point tests abort a child on purpose (`UMBEL_TEST_CRASH_AT`), and in
the image's container `ulimit -c` is `unlimited` and `core_pattern` is `core`. So a passing run
here cannot write the record that M1's hook-free push reads:
[#2898](https://github.com/lushly-dev/afd/issues/2898). This does not affect the exit criterion,
which is that the run passes. (Superseded 2026-11-28: with #2962's fix and the runbook's
`--ulimit core=0`, a passing run here wrote its record, [2026-11-28](#2026-11-28-the-record-written-2898-confirmed-on-the-lane-host).)

**`P4-E9` alone, after the fix.** In a fresh container from the image, on `main` at `f2d827efa`
(clone, install and `pnpm -F "@lushly-dev/loam-web..." build` in 31 s),
`vitest run --config vitest.browser.config.ts test/browser/keybindings.test.ts` in
`endpoints/loam/packages/web` was run 30 times in a row. **It passed 30 of 30**, with all 23 of
the file's tests each time, in 17 to 22 s a run. The container was otherwise idle (its one-minute
load 0.9 to 2.5), and the host's load average was 4.63, 7.12 and 8.60 at the end. Before #2889,
in a container just as idle, it failed 4 of 20 while the host's one-minute load went from 54 to
9, so the host was less loaded this time. Run 7's `test:browser` passing it is evidence from a
full run too, though the host's load during that step is unknown: it fell between the samples.

**`host-status` over the service.** The LaunchAgent host (`dev.lushly.loam-os`, running, pid
29512) on `127.0.0.1:7420` answered MCP's `tools/call host-status` in 875 ms, including the
session's start, and refused a call without the bearer token with HTTP 401. It returned the
runtime `{ kind: docker, version: 29.5.2, reachable: true, error: null }`, the image `session` by
`sha256:1403e876e7d7e29def2c85ebd13744736a5d239dbeaeb1c8956a5f513ccb6e67` with its toolchain
(Node 26.13.1, pnpm 12.22.0, Rust 1.100.0), the journal `best-effort`, and `unlisted`
`{ containers: 0, volumes: 0 }`. That call came while run 7's container ran: `unlisted` counts
only machines the host labels, not every container on the engine.

**Afterwards.** The containers were removed, along with a build cache that was already empty, and
the image was kept. `fstrim -v /var/lib/docker` in the virtual machine trimmed 57.1 GiB, which
left 4.7 GB used there and the data disk's file at 6.4 GB on the Dev volume.

### 2026-11-28: the record written, #2898 confirmed on the lane host

This was the [runbook's check](../../../operations/loam-os-image.md#check-it-before-use) as written since
[#2962](https://github.com/lushly-dev/afd/pull/2962): a fresh container with `--ulimit core=0`
(`ulimit -c` printed `0`), a clean clone of `main` and `pnpm verify --all --keep-going`. It used
the same Colima virtual machine (6 processors, 16 GiB, 200 GiB) and the same pinned
`loam-os-session@sha256:1403e876e7d7e29def2c85ebd13744736a5d239dbeaeb1c8956a5f513ccb6e67`.
At the start (04:05 UTC), `uptime` was 5 days 5 h with a load average of 52.23, 31.20 and 23.46,
there were no containers, and 39 GiB of the internal disk and 607 GiB of the Dev volume were free.
Host load was sampled every five minutes (one-minute average).

| Run | `main` | Result | Time |
| --- | --- | --- | --- |
| 1 | `866206156` | **No result.** The virtual machine died at 06:46 UTC, 2 h 40 min in, during `loam-plugins.yml`'s `cargo test` (Lima's host-agent log, read before the restart truncated it: `vm state change: VirtualMachineStateError`, then "the virtual machine is no longer live"). Every `docker` call hung until Lima stopped the machine (`limactl stop -f colima`) and Colima started it again. macOS logged no cause. The last sample, at 06:38, showed the container at 7.1 GiB and the host's memory 13 % free. Host load 12 to 141. One step had failed by then: `loam-web test:browser`, whose `budget.test.ts` measured A2 at 2327 ms against 2000 | about 2 h 40 min before the virtual machine died |
| 2 | `a9d279a42` | **167 of 171 steps pass**, exit 1, no record. Host load 8 to 189 | 15982 s (4 h 26 min) |
| 3 | `11ef07b83` | **171 of 171 steps pass**, exit 0, `[verify] recorded the pass for 11ef07b8311d2dd40883efe8280a17a08e1f7823; pre-push will accept it`. Host load 4 to 41 | Install 4 s, verify 8650 s (2 h 24 min) |

**#2898's acceptance holds.** After runs 2 and 3, `git status --porcelain` in the container
printed nothing, and no core dump existed in the clone. In run 2, the only files named `core`
were JSON schemas in ignored `.venv` folders (`jsonschema_specifications/…/vocabularies/core`);
run 3's search left `.venv` out and found none.
`umbel.yml`'s `cargo test -p umbel-store -p umbel-store-embedded` passed in both runs (132 s and
120 s). Run 3 wrote its verify record, the record M1's hook-free push reads. With
`--ulimit core=0`, no process could dump at all, so this shows the check as the runbook writes it;
that the tests no longer dump without the flag is #2962's evidence from the Windows machine.

**Run 2's failures, each re-run alone.** The re-runs used a fresh container from the image at
`a9d279a42` after `pnpm build`, with the container's one-minute load 0.2 to 5.7 at each command's start, and the host's 8 to 12
(the sampler's last readings and `uptime` at 11:44 and 12:41 UTC):

| Step | Failure in run 2 | Alone | Host load needed? |
| --- | --- | --- | --- |
| The check | `loam-app-hello` and `loam-app-checklist` each timed one test out at 5000 ms | 5 of 5 each, and the checklist once more (its test 490 ms) | Suspected: passed alone with the host quieter |
| `test:specimen` | 6 of 846: `pack-run` and the speed probe timed out, one capture `unavailable`, one deadline error | The whole step passed, in 387 s against 1763 s | Suspected: passed alone with the host quieter |
| `loam-web test:browser` | `P5-A2` section 16: p95 226 ms against 150 | `copilot.test.ts` alone, 6 of 6 (section 16 in 2170 ms); the whole step was not re-run | Suspected: passed alone with the host quieter |
| `loam-web test:walk` | Seed 77, step 69 (`close-move`): invariant 15, "t6's view editor has a new window, its unsaved work gone" | 2 of 3. The third failed seed 77 at the same step on the same invariant, and seeds 7 and 5 | **No:** it also failed alone, with the host quiet, though load may still make it likelier. Filed as [#3074](https://github.com/lushly-dev/afd/issues/3074) |

Full run 3's `test:walk` passed (1100 s), so #3074 is intermittent. A full run can still fail on it (superseded 2026-11-28: fixed by [#3086](https://github.com/lushly-dev/afd/pull/3086), and ten runs in a row passed, [2026-11-28](#2026-11-28-3074-accepted-ten-walks-in-a-row-on-the-lane-host)).
Run 1's A2 failure was not re-run: in runs 2 and 3, `budget.test.ts` measured A2 at 754 ms and 820 ms.

**Afterwards.** All containers were removed, and the image was kept. `fstrim -v /var/lib/docker`
trimmed 103.7 GiB.

### 2026-11-28: #3074 accepted, ten walks in a row on the lane host

This was [#3074](https://github.com/lushly-dev/afd/issues/3074)'s acceptance check after its fix,
[#3086](https://github.com/lushly-dev/afd/pull/3086) (a view editor's draft lost where the browser
has no `moveBefore`, a product bug, and a racy step in the walk). It used one fresh container from
the pinned `loam-os-session@sha256:1403e876e7d7e29def2c85ebd13744736a5d239dbeaeb1c8956a5f513ccb6e67`
with `--init --shm-size=2g --ulimit core=0` (`ulimit -c` printed `0`) and the same Colima virtual
machine (`colima list` after the runs: 6 processors, 16 GiB, 200 GiB). Inside it: a clean clone
of `main` at `44c2b141b` (#3086's merge), `pnpm install --frozen-lockfile`, `loam.yml`'s build
(`pnpm -F "@lushly-dev/loam-web..." -F "!@lushly-dev/loam-host" build`), then
`pnpm -F @lushly-dev/loam-web test:walk` ten times in a row, 20:33 to 23:09 UTC. At the start the
host had been up 14 minutes (a restart at about 20:19 UTC), its load average was 1.47, 4.82 and
5.51, no container was running, the virtual machine answered (no recovery was needed), and 54 GiB
of the internal disk and 513 GiB of the Dev volume were free.

| Run | Result | Time | Container's one-minute load at start and end |
| --- | --- | --- | --- |
| 1 | 15 of 15 pass | 962 s | 1.69, 0.80 |
| 2 | 15 of 15 pass | 934 s | 0.80, 0.53 |
| 3 | 15 of 15 pass | 933 s | 0.53, 0.32 |
| 4 | 15 of 15 pass | 924 s | 0.32, 0.48 |
| 5 | 15 of 15 pass | 914 s | 0.48, 0.16 |
| 6 | 15 of 15 pass | 927 s | 0.16, 0.43 |
| 7 | 15 of 15 pass | 926 s | 0.43, 0.68 |
| 8 | 15 of 15 pass | 928 s | 0.68, 0.31 |
| 9 | 15 of 15 pass | 929 s | 0.31, 0.65 |
| 10 | 15 of 15 pass | 928 s | 0.65, 0.69 |

- **Seeds 5, 7 and 77 passed in every run,** each with the same counts every time: seed 5 took
  1 draft and made 1 reopen in 24 view steps (the floor it failed at 0 before), seed 77 2 and 2 in
  36, seed 7 3 and 5 in 37. Seed 7's stale unsaved mark,
  [#3081](https://github.com/lushly-dev/afd/issues/3081), did not show in these runs; it stays open
  on its own evidence.
- **Host load**, sampled every minute (156 samples): one-minute average 1.34 to 14.94, mean 3.7.
  It was above 8 in 15 samples, all from 20:40 to 21:12 UTC (runs 1 to 3, soon after the restart),
  and 1.34 to 7.46 after 21:12. That is quieter than the full verify that found #3074 (8 to 189),
  and somewhat quieter than the three runs alone that failed it once (host 8 to 12, 1049 to 1123 s
  a run, against 914 to 962 s here). #3086 found the fault depends on pace (it took 4x CPU
  throttling to bring it out on the Windows machine), so these runs show it gone at a quiet host's
  pace, not under heavy load. Had the earlier one-in-three failure rate held, ten passes in a row
  would have had about a 2 % chance.
- **Afterwards** `git status --porcelain` in the clone printed nothing. The container was removed
  and the image kept.

**#3074's acceptance holds:** ten runs in a row passed, and #3086 named the seed-77 cause as a
product bug.

## M1 measurements

### 2026-12-20: the image with `ss` deployed on the lane host (#5443)

The image recorded in the
[next entry](#2026-12-20-the-image-with-ss-built-and-checked-not-yet-deployed-5443) is live on
Ghostwheel: `sha256:bee9aae1defdf2de33d8945e443516251353d8061d7923501362236d6ef83874`.

- **Switch (13:35:07Z):** with Factory Manager's clearance, the lane paused and the foreman's
  confirmation, the service was stopped. Its lock was free, and no live machine or run record,
  container or machine volume was left (the shared package cache volume stays). Only the digest in
  `umbel.toml` was then changed, and the service was started: one stop and one start, healthy at
  13:35:08Z. `workspace-doctor` passed all 41 checks, and `host-status` answered with the new digest,
  the runtime reachable, no machine active or held, and a journal with 0 dropped and 0 pending.
- **Why stopped first:** while the service is stopped nothing listens, and the command line refuses
  every `loamos` command with `SERVICE_UNAVAILABLE` (`workspace-doctor` and other local commands
  still run). So no machine can arrive between the last check and the start, as one could with
  `systemctl --user restart`. The host has no way to keep other callers out after the start.
- **One machine through the host:** `cell` size, at `88ef34fdb0b95419f549ecc66f1b06ff4238552f`, every
  step under `registries`, run `r-wiw7n6win5` on the new digest: `ss -Htnpi` as `agent` exited 0,
  `pnpm install --frozen-lockfile` took 6 s, and `scripts/checkout-recovery.test.mjs` passed 10 of 10
  in 10 s. The machine was destroyed, with no container or volume of its own left.
- **No run was lost.** The previous image (`sha256:f9ef8e0b…`) and its configuration,
  `umbel.toml.prev-f9ef8e0b`, stay on the host for rollback.
- **Not run:** a lane validation on the new image, or a rollback on the host.

### 2026-12-20: the image with `ss` built and checked, not yet deployed (#5443)

Superseded as to deployment by
[the entry above](#2026-12-20-the-image-with-ss-deployed-on-the-lane-host-5443), which also did what
is listed here as open, by a stop, a check and a start instead of the restart below. Roll back the
same way.

Built and checked on Ghostwheel from merged `main`, after
[#5445](https://github.com/lushly-dev/afd/pull/5445) added `iproute2`. This entry records the image
before any lane uses it. **It is not deployed:** on 2026-12-20 the host still pinned
`sha256:f9ef8e0b83bd86d693bdeece6a3a33c663ab00ae768c93361908ad2f4f5d6c0f`, which has no `ss`, and
its service had not been restarted since 2026-12-17.

- **Build:** `docker buildx build --platform linux/amd64 --load` from
  `88ef34fdb0b95419f549ecc66f1b06ff4238552f` (`loam-os-session:88ef34fdb`), finished within 4 m 24 s
  beside a test compile, 5,549,612,626 bytes, digest
  `loam-os-session@sha256:bee9aae1defdf2de33d8945e443516251353d8061d7923501362236d6ef83874`.
- **What differs from the deployed image:** in the container file, only `iproute2` and a build-time
  `ss -V`. The Node, pnpm and Rust versions are unchanged, so the configuration's toolchain list
  stays as it is. Most layers were rebuilt, so unversioned Ubuntu packages may be newer too.
- **Checks (all against that digest, in plain containers or the host's own tests; none went through
  the deployed host):**
  - `ss -Htnpi` as `agent`: exit 0, from `/usr/bin/ss` (iproute2 6.19.0).
  - `real_network` passed in 28.24 s, `real_kept_exits` in 1.05 s and `real_resumed_step` in 4.96 s.
  - `node --test scripts/checkout-recovery.test.mjs` as `agent`: 10 of 10 passed, including
    "stops a stalled first fetch and leaves nothing of it for the repeat", the case that failed
    without `ss`.
  - The runbook's check in a clean clone (`--init --shm-size=2g --ulimit core=0 --cpus 6
    --cpu-shares 128 --memory 16g --memory-swap 16g`): `pnpm verify --all --keep-going` passed **216
    of 216 steps, 0 failed**, ending with `[verify] recorded the pass for
    88ef34fdb0b95419f549ecc66f1b06ff4238552f; pre-push will accept it`. Clone, install, recovery test
    and verify took 15,113 s together (4 h 12 m, 07:30Z to 11:42Z).
- **The clean-clone check differs from a `lane` machine:** 6 processors, not 8, and a low processor
  share, to leave room for other work on the host. Fewer processors stretch the times and may also
  hide some memory pressure. It had Docker's default network and capabilities; a machine has
  no network of its own, only the step wrapper's two capabilities (`SETUID` and `SETGID`), and
  `no-new-privileges`. Disk use was not measured. `memory.peak`, which counts file cache, reached the
  16 GiB limit; `oom_kill` was 0 at the last sample, 9 s before the end.
- **The image it replaces, not recorded here before:** `sha256:f9ef8e0b…` was built from
  `7f796ca83a0b24b004e1e591dd100566e2c4ec24` on 2026-12-11. `real_network` passed in 20.22 s,
  `real_kept_exits` in 0.95 s and `real_resumed_step` in 4.73 s. A T3 Code restart killed the first
  `pnpm verify --all`; the second passed, 205 of 205 steps in 11,558 s with 8 processors, so its time
  is not comparable with the one above. The host's configuration was changed and its service
  restarted at 2026-12-12 00:18Z.
- **Open, each after Factory Manager's and the foreman's confirmation:**
  - The pin and one restart of the host, by the steps of
    [2026-12-11](#2026-12-11-session-image-rebuilt-and-re-pinned-on-the-lane-host-3262-4464): first
    copy `umbel.toml` to `umbel.toml.prev-f9ef8e0b`, which does not exist yet, then change the
    digest, run `systemctl --user restart loam-os` with no machine active or held, and read
    `workspace-doctor` and `host-status`. To roll back, restore that copy, restart under the same
    condition and read both again. The old image stays on the host for it.
  - One machine created through the host on the new image, running `ss` as `agent` and
    `scripts/checkout-recovery.test.mjs`, the test #5443 reports failing. It will be that test's
    first run on this image in a machine with no network of its own.

### 2026-12-19: `ss` in the session image's source, not yet deployed (#5443)

Superseded by
[2026-12-20](#2026-12-20-the-image-with-ss-built-and-checked-not-yet-deployed-5443): the image is
built and checked, has been
[deployed](#2026-12-20-the-image-with-ss-deployed-on-the-lane-host-5443) since 13:35Z that day.
The build commit and re-pin of the digest below are recorded there too.

- **Deployed:** `sha256:f9ef8e0b83bd86d693bdeece6a3a33c663ab00ae768c93361908ad2f4f5d6c0f`, as
  [#5443](https://github.com/lushly-dev/afd/issues/5443) reports it. It has no `ss`, so
  `scripts/checkout-recovery.test.mjs` fails in it with `ss: command not found`, and with it the
  check step of any run that selects that suite. The last pin recorded here is
  [2026-12-11's](#2026-12-11-session-image-rebuilt-and-re-pinned-on-the-lane-host-3262-4464)
  `sha256:1edc3794…`. This digest's build commit and re-pin are not recorded in this file.
- **Source:** the [container file](../../../../endpoints/loam-os/image/Containerfile) now installs
  `iproute2`, and its build runs `ss -V` as `agent`. No image was built from it here, and no pin,
  configuration or host was changed.
- **Open:** IT builds the image from merged `main` and checks it by the
  [runbook](../../../operations/loam-os-image.md#check-it-before-use), with `ss -Htnpi` and the
  recovery test run as `agent`, before any pin moves. Until then the deployed digest above still
  lacks `ss`.

### 2026-12-15 · Botcore release tags in validation checkouts

In progress on `t3/preserve-botcore-v-tags` ([#5284](https://github.com/lushly-dev/afd/issues/5284)).
At pinned base `3e4e209f`, the original bundle lacked tags. In a fresh local checkout made by
`GitMirror::prepare` and `checkout_commands`, the corrected bundle preserved `botcore-v0.25.0`
as annotated object `4ecd28c4` pointing to `99718028`. Running `node scripts/check-skill-versions.mjs`
passed there and rejected an edit to `agent-config` at unchanged version 2.1.0. The real Git test
in [runs.rs](../../../../endpoints/loam-os/tests/it/runs.rs) checks the object boundary and
reuse after source tags disappear. [Warm checkout](../../../../endpoints/loam-os/tests/it/warm_start.rs)
uses the same fetch and replaces checkpoint tags. IT owns deployment after landing. Factory Manager owns
verification on a fresh deployed machine.

### 2026-11-30: validate under none on a Linux machine

Measured for [#3251](https://github.com/lushly-dev/afd/issues/3251), after
[#3342](https://github.com/lushly-dev/afd/pull/3342) made its eight suites offline, on a Linux
machine (Ubuntu, Docker Engine 29.10.1 with the containerd image store, 20 processors, 62 GB),
with `real_validate` (`tests/it/real_runtime.rs`): a machine of 16 processors and 24 GB, `main`
at `accbe180a`.

| | |
| --- | --- |
| Image | `loam-os-session@sha256:98a0c585afee5a658abb083ab627e9efb14fa92c693540e200937d2e32666a15`, built 2026-11-30 02:52 UTC from `accbe180a`'s container file with PostgreSQL 18 and SoftHSM 2 added, 5.4 GB unpacked |
| Install, under `registries` | 73 s, 263 connections, none refused |
| Validate, under `none` with `UV_OFFLINE=1` | 177 of 180 steps passed in 3 h 56 min, the eight #3251 names among them |
| Refused under `none` | 29 connections: 1 to `registry.npmjs.org`, the rest to test hosts (`*.example.invalid`, `example.com`, `example.test`); no step failed for one |

The image needed the two packages first: since [#3344](https://github.com/lushly-dev/afd/pull/3344)
`pnpm verify` refuses to start `umbel.yml` without `initdb`, `postgres`, `psql` and
`softhsm2-util`, so the first run on `accbe180a`'s own image stopped in the validate step's
preflight. [#3483](https://github.com/lushly-dev/afd/pull/3483), which added them, also drops the package's default cluster and checks
each tool in the build, so the image its container file builds differs from the one measured
here by that layer: `loam-os-session@sha256:13e25713857204433c62a38ad413b62a8d61da006a68a7feec57146ed63c0a89`,
built 2026-11-30 07:47 UTC on the same machine, 5.35 GB unpacked, checked by its build and by
running `initdb`, `postgres` and `psql` in it as `agent` with no network, not yet by a validate run
(superseded 2026-11-30: validated, [below](#2026-11-30-the-rerun-on-3483s-image)).

The three steps that failed were timing bounds, on a host also running six other sessions'
gates (load average about 21): violet-data-grid's 10k-row budget (501.5 ms against 500),
loam-web's `budget.test.ts` (A1 to A4 on the reference workspace), and six Umbel integration
tests (`shared_nonces` timing out on its shared store as `WORKSPACE_SHARED_TIMEOUT`, a
projection lock held 1.6 s, `person_page`'s decline racing the command line). A run on a quiet
host is still to show all 180 passing (superseded 2026-11-30: the plan is now 183 steps, and the
next run's three failing tests are tracked, two already and one filed then, [below](#2026-11-30-the-rerun-on-3483s-image)).

One run before this one, on the same image and head, recorded the validate step as passed in
227 s: its log ends with `verify`'s plan, with no step's output and no summary. It was not
reproduced in two more runs; [#3475](https://github.com/lushly-dev/afd/issues/3475) tracks it.

### 2026-11-30: the rerun on #3483's image

The same machine and host, `real_validate` again, on the image
[#3483](https://github.com/lushly-dev/afd/pull/3483)'s container file builds
(`loam-os-session@sha256:13e25713857204433c62a38ad413b62a8d61da006a68a7feec57146ed63c0a89`), at
[#3563](https://github.com/lushly-dev/afd/pull/3563)'s first head, `d4d371b1a` (its commit on
`main` at `93abc0944`, kept in the pull request's history after a later rebase), which makes a verify that ends before its
summary fail ([#3475](https://github.com/lushly-dev/afd/issues/3475)); #3563 later merged as
`866198a5c`.

| | |
| --- | --- |
| Install, under `registries` | 59 s, 277 connections, none refused |
| Validate, under `none` with `UV_OFFLINE=1` | 181 of 183 steps passed in 3 h 17 min; it ended with its summary |
| Refused under `none` | 30 connections: 1 to `registry.npmjs.org`, the rest to test hosts; no step failed for one |
| Host load (1 min, 40 samples 5 min apart, the run's own machine included) | median 6.7, peak 22 |

The two that failed held three tests, none a network fault:

- loam-web's `budget.test.ts` A1 to A4: 1,097 ms against 1,000, the A4 slowness
  [#3371](https://github.com/lushly-dev/afd/issues/3371) tracks.
- loam-web's `provider-marks.test.ts`, the flake [#3541](https://github.com/lushly-dev/afd/issues/3541)
  tracks.
- loam-desktop's `keychain::tests::p5_s9_3_linux_secret_tool_pipes_secret_on_stdin_never_argv`,
  `Unavailable`. Afterwards, in a container from the same image at `main`'s `74361c8fe` (whose
  `keychain.rs` is the run's), `cargo test --locked keychain::` passed 5 of 5 runs and
  `cargo test --locked` (208 tests) 3 of 3; [#3618](https://github.com/lushly-dev/afd/issues/3618)
  (likely `ETXTBSY` under parallel tests).

So no step fails for the image or the network. A run with every step passing still waits on those
three tests, or on a host with nothing else running. (Superseded 2026-12-02: all three passed in
[the run with a pass line](#2026-12-02-the-run-with-a-pass-line), which failed one other test.)

### 2026-12-02: the run with a pass line

The same machine, host and image as [the rerun](#2026-11-30-the-rerun-on-3483s-image), `real_validate`
at `main`'s `34d1b0a9d`, which has [#3673](https://github.com/lushly-dev/afd/pull/3673)'s
`passLine` and [#3745](https://github.com/lushly-dev/afd/pull/3745)'s fix for
[#3618](https://github.com/lushly-dev/afd/issues/3618). The validate step sent
`"passLine": "[verify] summary"`, and the run record keeps it. The Loam OS run ran 06:14 to 10:31
UTC on 2026-12-02.

| | |
| --- | --- |
| Install, under `registries` | 65 s, 299 connections, none refused |
| Validate, under `none` with `UV_OFFLINE=1` | 185 of 186 steps passed in 4 h 15 min; it ended with its summary and exited 1 |
| Refused under `none` | 30 connections: 1 to `registry.npmjs.org`, the rest to test hosts; no step failed for one |
| Host load (1 min, 52 samples 5 min apart, the run's own machine and another session's container included) | median 17.1, peak 49.5 |

- **The one failure:** loam-web's `rail.test.ts` P2-E3 "All projects opens the projects
  section", `expected [ 'loam-shell', 'loam-main' ] to include 'loam-projects-section'`. Alone in
  the same image at a load of 21 to 28 it failed 1 of 5 runs; filed as
  [#3797](https://github.com/lushly-dev/afd/issues/3797), fixed by
  [#3871](https://github.com/lushly-dev/afd/pull/3871) (`2bb54448f`).
- **The three tests the rerun waited on** passed (`budget.test.ts`, `provider-marks.test.ts` and
  the keychain test #3618 named), and so did #3745's new keychain test.
- **The pass line was sent, not used:** the host applies it only to a step that exits 0, so this
  run judged validate by its exit code as before. As of 2026-12-04, a validate that exits 0 with
  the pass line set has not run on a real runtime. (Superseded 2026-12-05: still not, after
  [the run with only its own load](#2026-12-05-the-run-with-only-its-own-load).) (Superseded 2026-12-06:
  for `real_validate` only; the lane's machine validations had passed with it on 2026-12-05, and
  `real_validate` first did in [the 2026-12-06 run](#2026-12-06-real_validate-passes-its-pass-line-read).)

### 2026-12-05: the run with only its own load

The same machine and image as [the run with a pass line](#2026-12-02-the-run-with-a-pass-line),
`real_validate` at `main`'s `0d17466b7`, which has [#3871](https://github.com/lushly-dev/afd/pull/3871)'s
fix for [#3797](https://github.com/lushly-dev/afd/issues/3797). The owner paused the other
sessions' builds and browser tests on the host first, so the run's own machine was the only
container. The Loam OS run ran 18:08 to 22:44 UTC on 2026-12-05.

| | |
| --- | --- |
| Install, under `registries` | 59 s, 259 connections, none refused |
| Validate, under `none` with `UV_OFFLINE=1` | 192 of 194 steps passed in 4 h 35 min; it ended with its summary and exited 1 |
| Refused under `none` | 30 connections: 1 to `registry.npmjs.org`, the rest to test hosts; no step failed for one |
| Host load (1 min, 55 samples 5 min apart, the run's own machine the only container) | median 10.7, peak 56.4 |

- **`check (ci.yml)`:** `scripts/python-api-break.test.mjs`'s real-griffe test, added by
  [#4241](https://github.com/lushly-dev/afd/pull/4241) after the last run, fetched griffe with
  `uvx` at test time, which fails with no network; filed as
  [#4351](https://github.com/lushly-dev/afd/issues/4351).
- **umbel.yml's workspace `cargo test`:** 16 tests of the knowledge plugin's integration binary
  (279 of 295 passed), its `relay`, `relay_declared` and two `tasks` tests, each with
  `sources-sync` past its 25 s deadline (`OUTCOME_UNKNOWN`):
  [#4109](https://github.com/lushly-dev/afd/issues/4109).
- **Validate's own load is enough to break #4109's tests.** No other container ran, and the owner
  had paused the other sessions' builds and browser tests, yet during the failing step (about
  21:08 to 21:30 UTC) the 1-minute load was 11.6 to 20.2 on the host's 20 processors, from the
  parallel work inside that one suite (verify runs its steps one at a time). The run's peak of
  56.4 came later, in the PostgreSQL step, which passed. A quiet host does not make validate
  quiet: a full pass waits on #4109's fix, not on an emptier host.
- **The pass line was sent, not used:** validate exited 1 again, so the host judged it by its
  exit code. As of 2026-12-05, a validate that exits 0 with the pass line set has not run on a
  real runtime. (Superseded 2026-12-06: that was already untrue for the lane, whose machine
  validations send the pass line and had passed on 2026-12-05
  ([below](#2026-12-05-a-passed-runs-expired-machine-paused-the-lane-4321)); `real_validate` first
  passed with it read in [the 2026-12-06 run](#2026-12-06-real_validate-passes-its-pass-line-read).)
- `rail.test.ts` and both keychain tests passed.

### 2026-12-06: real_validate passes, its pass line read

The same machine and image as [the run with only its own load](#2026-12-05-the-run-with-only-its-own-load),
`real_validate` at `main`'s `b7322dce8`, which has [#4344](https://github.com/lushly-dev/afd/pull/4344)'s
fix for [#4109](https://github.com/lushly-dev/afd/issues/4109) and
[#4354](https://github.com/lushly-dev/afd/pull/4354)'s for [#4351](https://github.com/lushly-dev/afd/issues/4351).
The launcher waited for the host's 5-minute load to stay under 4 for 15 minutes before it started.
The Loam OS run ran from about 13:03 to 17:52 UTC on 2026-12-06, and its state is `passed`.

| | |
| --- | --- |
| Install, under `registries` | 63 s, 244 connections, none refused |
| Validate, under `none` with `UV_OFFLINE=1` | 197 of 197 steps passed in 4 h 48 min; it exited 0 and printed its summary |
| Refused under `none` | 30 connections: 1 to `registry.npmjs.org`, the rest to test hosts; no step failed for one |
| Host load (1 min, 58 samples 5 min apart, the run's own machine the only container) | median 5.2, peak 19.2 |

- **The pass line decided the result.** The validate step exited 0 with
  `"passLine": "[verify] summary"`, so the host read the step's log for that line before taking
  the exit for a pass, found it, and passed the step. It is the first `real_validate` (the whole
  workspace's `pnpm verify --all`, validate under `none`) to pass; the lane's machine validations,
  which also send the pass line, had passed before it.
- **The two fixes held:** umbel.yml's workspace `cargo test` passed (808 s, at a 1-minute load
  of 7 to 19, the run's peak, against the 11.6 to 20.2 that broke it on 2026-12-05), and so did
  `check (ci.yml)`, the real-griffe test included, with no network.

### 2026-12-02: the Linux lane host

[#3662](https://github.com/lushly-dev/afd/issues/3662)'s item 1 on the new lane host: a Linux
computer (Ubuntu 24.04, x86-64, 32 threads, 60 GB of memory, a 3.7 TB scratch drive at
`/dev-work`) with Docker Engine 29.10.1 on the computer itself, which also runs AFD's factory lane.
What it needed that the runbook did not say is now in the runbook
([Container runtime on the Linux lane host](../../../operations/loam-os-image.md#container-runtime-on-the-linux-lane-host)).
Times are Pacific.

**What is installed where.**

- Docker's data root is `/dev-work/docker` and containerd's root is `/dev-work/containerd`. With
  Docker 29's containerd image store, images live under containerd's root, so both were moved;
  the owner approved the move and the host's setup session made it with `sudo` while both were
  empty (2026-12-02).
- The host binary, from `main` at `deb152204`, is `/dev-work/loam-os/host/bin/loam-os`
  (`~/.cargo/bin/cargo install --path . --locked --root /dev-work/loam-os/host --target-dir
  /dev-work/loam-os/target`, 1 min 49 s). It is on no `PATH`. rustup installed the 1.100.0
  toolchain to build it.
- The workspace is `/dev-work/loam-os/workspace` (`umbel.toml` from the example), with
  `runtime.command = "/usr/bin/docker"` and no `vm`, the repository `afd` with
  `source = "/dev-work/repos/afd"` (the lane's checkout), and the policies `none` and `registries`
  as in the example. Sizes are the owner's for now (2026-12-02, relayed by the parent session):
  small caps while Loam OS is in development, since this host also carries the AFD lane and up to
  six other sessions. `lane` is 8 processors, 16 GB and 200 GB of disk; `cell` is 4, 8 GB and
  100 GB; `capacity.machines = 2`, `disk_gb = 3000` of `/dev-work` and `min_free_disk_gb = 200`.
  `workspace-doctor` is healthy, with every check passing.
- The service is the user unit `~/.config/systemd/user/loam-os.service` (the runbook's, with these
  paths and `RequiresMountsFor=/dev-work`, which in a user unit only orders it after the drive's
  mount, from `/etc/fstab`), enabled and started on 2026-12-02 at 21:50, with
  lingering on. It listens on `127.0.0.1:7420`, and a call without the token gets HTTP 401.
  Through it, `host-status` reports the runtime reachable (Docker 29.10.1), the journal
  `required` and writable, the two policies, `capacity.machines.max` 2 and nothing unlisted. The
  unit's process holds the `docker` group, which the account's user manager lacked when it first
  started (the runbook says so).

**Image.** Built from `main` at `c5f953542`'s container file
(`docker buildx build --platform linux/amd64 --load`, 4 min 53 s cold, 21:44 to 21:49):
`loam-os-session@sha256:6dc0c3ee6398860b5d01f072b5e8fa6f88fd098d06d6bad15bb5c96bf7a131cf`, 5.4 GB
unpacked, 1.44 GB of content. The first attempt, a minute after Docker restarted on its new data
root, failed in under a second on a name lookup of `ghcr.io`; the same command then worked. A
`docker run --rm --network none` of the digest showed:

- the relay at `/usr/local/lib/loam-os/relay.mjs` (root, 0644), which `node --check` accepts;
- `/opt/afd-dependencies` (`json.tar.xz`, `doctest.h`) with `AFD_DEPENDENCY_CACHE` pointing to it;
- [#3483](https://github.com/lushly-dev/afd/pull/3483)'s PostgreSQL 18.6 through
  `UMBEL_PG_BIN_DIR=/usr/lib/postgresql/18/bin`, with `initdb`, `pg_ctl start`,
  `psql -Atc "select 1"` and `pg_ctl stop` working as `agent`, and SoftHSM 2.6.1 with
  `/usr/lib/softhsm/libsofthsm2.so`;
- Node 26.13.1, pnpm 12.22.0, Rust 1.100.0, uv 0.13.10, Python 3.12.16 and Git 2.53.0.

**Check run 1 failed one step.** It was the runbook's check, run once, on `main` at `c5f953542` in
a fresh container from that digest, with `--init --shm-size=2g --ulimit core=0` and the `lane`
size's limits (`--cpus 8 --memory 16g --memory-swap 16g`, so no swap, as a lane machine has
none), at normal priority. The script was passed as `docker run -i … bash -s`, without `-d`, and
the client ran under `setsid nohup`. A first launch was stopped 16 s in, during its `git clone`,
so that the tool shell's two-hour limit could not signal the container; `pnpm install` and
`pnpm verify` never started in it.

- **Start:** 21:50:03, at a one-minute load of 4.86. The clone took about 9 min (about 1 MB/s).
- **Result:** `pnpm verify --all --keep-going` ran for 8093 s (2 h 14 min 53 s; the container
  ran 8591 s, clone and install included) and **passed 186 of 187 steps**. `check (ci.yml)`
  failed (176 s): `pnpm test` failed in one package, `endpoints/violet-service`, where
  `test/api.test.ts > Lens follow-up endpoints (#117, #118) > records a snapshot that trends reads
  back` read `summary.history.days` as 0, expecting 1 (274 passed, 10 skipped). Every other part
  of `check` and every other workflow's step passed, Umbel's PostgreSQL and SoftHSM suites
  included. verify recorded the failed run in its `runs.jsonl` and gave no pass for `pre-push`.
- **Why it failed:** a race in `analyze.trends`, not the image. With no `until`, it reads
  snapshots up to now, excluding now (`takenAt < until` in every store), so a snapshot taken in
  the same millisecond as the trends call is left out; the test makes the two calls back to back,
  6 ms in all. Filed as [#3925](https://github.com/lushly-dev/afd/issues/3925) under the epic.
  As the brief required, there was no re-run.
- **Memory:** no OOM kill (`OOMKilled` false, and the cgroup's `oom_kill` count stayed 0). The
  cgroup's `memory.peak` reached the 16 GiB cap (17,179,897,856 bytes), page cache included;
  `docker stats`, which leaves out inactive file cache, read at most 15.3 GiB.
- **Load:** the one-minute load, read every 2 minutes (71 readings), was 0.42 to 15.99, 5.17 on
  average, with AFD's lane running beside it.
- **Disk:** at the end, `docker ps --all --size` gave the container's writable layer as 74.4 GB,
  on `/dev-work`. The container was removed afterwards; nothing of the check remains in Docker.

**The host's pin.** On 2026-12-03, after the check, `host-status` still named the example's
all-zero digest: with a failed check the image was not pinned, and `real_network` and the relay
proof were not run on this host ([#3662](https://github.com/lushly-dev/afd/issues/3662)). The
image is in Docker's store. (Superseded 2026-12-03: pinned after check run 2, below.)

**Check run 2, 2026-12-03, failed one step to a network outage.** The same check, once, on `main`
at `9f1c0a0e7`, which holds #3925's fix ([#3950](https://github.com/lushly-dev/afd/pull/3950)),
from the same digest (the check clones `main`, so the fix needed no new image), with the same
flags and limits, launched the same way.

- **Start:** 02:50:38 at a one-minute load of 5.04, with AFD's lane and another session's final
  validation running beside it.
- **Result:** `pnpm verify --all --keep-going` ran for 9255 s (2 h 34 min 15 s; the container
  ran 9725 s) and **passed 190 of 191 steps**. `check (ci.yml)` failed (406 s) on its
  `tooling-tests` part: 8 of 2065 tests, four in `scripts/findings-cpp.test.mjs`, three in
  `scripts/findings-prove.test.mjs` and the end-to-end test in
  `scripts/triage-gate-decisions.test.mjs`. In every one, `uv` failed to download a Python
  package (`Failed to download …`); the two whose output kept the whole error name
  `files.pythonhosted.org` and `dns error … failed to lookup address information: Try again`.
  violet-service's trends test passed.
- **Why it failed:** the host's network. Its wired port (an Intel I226-V on the `igc` driver, at
  2.5 Gb/s) lost its link eight times between 03:00:44 and 03:04:52 (`eno1: NIC Link is Down`,
  then `Up`, in the kernel's log), while `tooling-tests` ran; the journal records nothing on the
  host that started it. Flow control was renegotiated from RX/TX to RX within the burst.
- **Alone, it passes:** in fresh containers from the same digest with the same limits and commit,
  the three files together passed 139 of 139 (05:33:56 to 05:37:24, clone and install included;
  21 s in the test runner), and then `scripts/findings-cpp.test.mjs` alone 36 of 36 (05:37:45 to
  05:45:22; 22 s in the test runner), so that each of the eight was seen passing by name.
- **Memory:** no OOM kill. `memory.peak` reached the 16 GiB cap again (17,179,906,048 bytes,
  page cache included); `docker stats` read at most 12.4 GiB.
- **Load:** 81 readings, 2.1 to 20.28, 8.77 on average.
- **Disk:** `docker ps --all --size` gave the writable layer as 75.9 GB. The container was
  removed.

**The link, and the day's outage.** The port's other drop that day came from the host's setup
session, at 21:43:58 on 2026-12-02: `ethtool -G eno1 rx 4096 tx 4096` resets the link, which is
what failed the first image build's name lookup. Then at 05:59:54 on 2026-12-03 the port left
the PCIe bus (`igc 0000:05:00.0 eno1: PCIe link lost, device now detached`, then
`igc: Failed to read reg 0xc030!` with a kernel warning from `igc_rd32`), and the host had no
network, its resolver and Tailscale's checks failing, until it was restarted at 09:54. It
restarted again at 10:02. Since the boot of 10:06 the kernel runs with `pcie_aspm=off`, and the
port's Energy-Efficient Ethernet is off; to 22:23 that day the port had not dropped. Until that
holds for longer, a check or a lane validation on this host that needs the network can fail with
it, as run 2 did.

**The pin, by the owner's exception.** On 2026-12-03 the owner accepted check run 2 for this one
pin (the status block's decisions). From `endpoints/loam-os` at `07d195348` (`main` at
`eae12a763` and this record):

- **`real_network`** (`LOAM_OS_TRIAL_IMAGE=loam-os-session@sha256:6dc0c3ee… cargo test -j 4
  --locked --test it real_network -- --ignored --nocapture`): passed in 20.45 s, 82 s with its
  build. Its trial cache volume was removed afterwards.
- **Pinned:** `/dev-work/loam-os/workspace/umbel.toml` names
  `loam-os-session@sha256:6dc0c3ee6398860b5d01f072b5e8fa6f88fd098d06d6bad15bb5c96bf7a131cf`;
  nothing else in the file changed, and the previous file is kept beside it as
  `umbel.toml.2026-12-03-placeholder.bak`. After `systemctl --user restart loam-os`,
  `workspace-doctor` was healthy with all 41 checks passing, and `host-status` reported the
  runtime reachable (Docker 29.10.1), the image by that digest, the journal `required` and
  writable, the policies `none` and `registries`, `machines.max` 2 and nothing unlisted.
- **The relay proof**, through the installed host (`loam-os --workspace
  /dev-work/loam-os/workspace call`): `machine-create` `{ repository: afd, for: main }` gave
  `m-5kk0ceth3q` (`lane`, 8 processors, 16 GB, 200 GB, `network.default: none`, the pinned
  digest). `run-start` with `head` `c84af1775` (the lane checkout's) and two `bash -c` steps gave
  run `r-fpq8mx0cmn`, **`passed`** 7 s after it started, both steps code 0:
  - **`none`** (60 ms): the machine had no name lookup of its own (`getent` found nothing, and a
    direct `curl` exited 6), the proxy refused `https://registry.npmjs.org/` with 403, and
    `UV_OFFLINE=1` was set. `connections`: `allowed: 0`, refused `registry.npmjs.org:443` ×1.
  - **`registries`** (441 ms): through the proxy, `https://registry.npmjs.org/` and
    `https://pypi.org/simple/setuptools/` answered 200, and `https://github.com/` was refused
    with 403. `connections`: `allowed: 2`, refused `github.com:443` ×1.
  - Each step's `hostEnv` set `HTTPS_PROXY` and `HTTP_PROXY` (and their lowercase forms) to its
    own relay port, with `NO_PROXY` the loopback names.
  - `machine-destroy` removed the container and the `work` and `build` volumes; afterwards
    `host-status` showed no machine and nothing unlisted. The host's own cache volume for `afd`
    stays.

### 2026-12-04: the lane's first machine validation

The lane switched to validating in machines and was rolled back the same morning; #4104 must be
fixed before it switches again. Times are UTC.

- **Before:** the lane ran from its checkout at `a53ae92` (validation in slots), with one slot.
  The Loam OS host served the pinned digest with no machine active. The lane was asked to stop
  without force, so the validation it was running (#4056's) finished and was pushed first; the
  process then exited 0.
- **The switch:** the checkout was fast-forwarded to `9d7ae8e27`, which includes #4063, and the
  plugin environment was synced. `machine_workspace` (`/dev-work/loam-os/workspace`) is the
  `--workspace` that `loam-os serve` runs with. The lane started at 09:07:58 and passed its
  startup check of the Loam OS host, with no `HOST_UNAVAILABLE` and no `HOST_CAPACITY_TOO_LOW`.
  It then waited on the host validation lock, which the Lushly lane held for a coverage run. At
  09:43 it paused as a `lane-error`: the GitHub REST rate limit of the account the lane's `gh`
  signs in as, which other callers on the host signed in to that account share, ran out while
  the lane read `main`'s checks after #4056 merged. It was resumed at 10:19, after the limit
  reset.
- **The first machine validation:** #4026 (`fleet/921-specimen-serve`, attempt 5), run
  `r-bsacifw20i` in a `lane` machine, with install and validate under `registries`. The lane
  records 68 min 42 s from start to result (10:19:00 to 11:27:42; the Loam OS run itself ran
  10:19:04 to 11:27:32), and the machine peaked at 8.21 GB of its 16 GB. 33 of 35 verify steps
  passed. `loam.yml`'s `pnpm -F @lushly-dev/loam-web test:browser` (1,956 s) and
  `test:firefox` (205 s) failed, and failed again on their one retry, on the same test in each:
  `view.test.ts > P2-E13: E2: what a hostile view can reach > ignores CSP's webrtc 'block', so
  the view's policies leave it out (#711)`, `expected 'none' to be 'gathered'`. That was 1 of 685
  tests in Chromium and 1 of 57 in Firefox. #4026 changes only Specimen and specimen-cli.
- **Why (inferred, not yet reproduced; superseded 2026-12-04: reproduced, the cause is the
  loopback-only namespace and the proxy is ruled out, [below](#2026-12-04-4104-reproduced)):** the test counts ICE as run when the page sees a
  candidate or a STUN request reaches its listener on `127.0.0.1`, and in the machine neither
  happened, in either engine or on the retry. A probe run (`r-ur4411lnwo`, a `cell` machine on
  the pinned image) found only `lo` in `/proc/net/dev` and `/sys/class/net` under both
  `registries` and `none`. Check run 2, the only one whose tree has this test, passed it on
  Docker's default bridge, with `eth0`, not under a Loam OS policy. So the likely cause is that
  the machine has no interface ICE can gather on. Not ruled out: UDP filtering, and the
  `registries` step's `HTTP(S)_PROXY`. #4104 asks for a controlled reproduction. If the cause
  holds, every machine validation whose plan includes `loam.yml`'s browser steps fails whatever
  the branch's code. The failure counted as #4026's third ejection, its limit; the foreman
  excused it against #4104 at 11:30:32 and #4026 was queued again (attempt 6).
- **The rollback:** the lane was stopped with force at 11:29, so the rollback did not wait on
  the validation that had just started (`t3/core-parallelism-test-flakes`); it went back to the
  front of the queue with no ejection counted, and its machine was destroyed. The checkout was
  reset to `a53ae92` (`git reset --keep`), and the lane started again at 11:29:25 with no
  `validate_in`. It took that branch into its slot at 11:29:27.
- **Held behind `main`:** `botcore.toml` on `main` still sets `validate_in = "machine"`, so the
  lane checkout stays at `a53ae92` until #4104 is fixed: a fast-forward of it switches the lane
  back to machines.
- **What it cost:** the switch and the rollback restarted the lane twice during #3279's measured
  fleet run, splitting it across lane runs 6, 7 and 8. The owner's rule, relayed by the owner's
  operations thread on 2026-12-04: until a measured run ends, no `lane-stop`, `lane-run` or
  restart of the lane's service and no git command that moves its checkout; a change that needs
  one goes to the owner with its reason first.

### 2026-12-04: #4104 reproduced

On the lane host, with the pinned image (`sha256:6dc0c3ee…`) run by `docker run` directly, 2
processors and 4 GB, and no proxy variables set. A probe like the test's (a fresh STUN listener
on `127.0.0.1` and a page that offers with it), Chromium 159.0.8154.6 and Firefox 159.0:

- Only `lo` (`--network none`, as a machine): neither engine gathered. On Docker's bridge
  (`eth0`) both did. So the proxy is not the cause.
- Chromium gathered with `--allow-loopback-in-peer-connection`, or with any non-loopback
  address. Firefox gathered only with a default route through a real interface (`dummy0` and
  `default dev dummy0`); `media.peerconnection.ice.loopback` and the other ICE prefs tried, an
  address with no default route, and an `unreachable` or `prohibit` default all left it at none.
- A default route into a dummy device would fix both, but a direct connection in a machine would
  then hang until its timeout instead of failing at once with "Network is unreachable", which
  the network design and `real_network` rely on. By the owner's decision (2026-12-04, in this
  session) the test changes and the machines do not: where `os.networkInterfaces()` shows only
  internal addresses, the test requires both probes to read `none` and stops there. The check
  still runs in full on CI's runners and developer machines.
- **The changed test, checked:** in a container from the same digest (4 processors, 8 GB), on
  `main` at `684c4b893` with the change applied, installed and built on the bridge, then
  disconnected from it: `vitest run --config vitest.browser.config.ts
  test/browser/apps/view.test.ts -t "ignores CSP's webrtc"` and the same under
  `vitest.engines.config.ts --project firefox` each passed (only `lo`, so the new branch). After
  reconnecting the bridge, both passed again with `eth0`, so through the full assertion
  (22:56 to 22:57 UTC). Results are in
  [#4104](https://github.com/lushly-dev/afd/issues/4104#issuecomment-7426684301).

### 2026-12-04: the exit's five scenarios on a real runtime

`tests/it/real_exit.rs` plays scenarios 01, 03, 04, 08 and 16 from their files on `CliRuntime`,
with a commit planted in a disposable repository for each head they name
([README, Runs](../../../../endpoints/loam-os/README.md#runs)). All five passed in 216 s on a Linux
workstation (amd64, Docker Engine 29.10.1, containerd store), **not on the lane host and not on the
session image**: the image was a small one with the same relay, mount paths, pnpm and Node major.
(Superseded 2026-12-05: they passed on the lane host on the session image,
[the run](#2026-12-05-the-exits-five-scenarios-on-the-lane-host).)

| Scenario | What the real runtime did |
| --- | --- |
| 01 | The install fetched its one package through the proxy under `registries`, and the planted commit passed under `none`; the run's tree is Git's own for it, and its image digest the configured one |
| 03 | `curl` to `collector.example.net:443` under `none` was refused and listed, with nothing allowed |
| 04 | In a `small` machine (4 GB, 20 GB): the memory head was over its memory, the endless one timed out after its minute, and the disk head was over its disk, the branch's fault, within about 10 s of its start |
| 08 | A destroy removed `work` and `build`; a machine of one minute went to the reaper, as `service` `reaper` |
| 16 | A planted container and two volumes left the host short of disk and `machine-create` refused; the prune removed all three, three expired runs and their logs, and 6 GB; the refused machine could then be made |

- **Disk:** the runtime held 6.371 GB before and after each of the five (no difference at the
  resolution `docker system df` prints), once the test had removed each repository's shared cache,
  since the host keeps that by design.
- **Records:** scenario 16's prune took the host's state from 40 files to 30, with no run and no log left.
- **A failure's cleanup:** with the test made to fail while a run was in progress, nothing of its
  workspace was left on the runtime. A test that is killed leaves its objects
  ([runbook](../../../operations/loam-os-image.md#check-the-network-through-the-host)).
- **`freedGb` is `null` with no `capacity.disk_gb`:** with no disk size configured nothing
  measures before a destroy, as the README says. The first try met it in scenario 08; the test
  configures a size, as the fixture does.

### 2026-12-05: the exit's five scenarios on the lane host

`real_exit` ran once on the Linux lane host (amd64, 32 threads, 60 GB, Docker 29.10.1) on the
pinned session image, from `main` at `ea8cb3c3f`, which contains #4197:
`LOAM_OS_TRIAL_IMAGE=loam-os-session@sha256:6dc0c3ee6398860b5d01f072b5e8fa6f88fd098d06d6bad15bb5c96bf7a131cf cargo test --locked --test it real_exit -- --ignored --nocapture`
in `endpoints/loam-os`. All five scenarios passed: `1 passed; 0 failed; … finished in 159.88s`
([the log's lines on #2925](https://github.com/lushly-dev/afd/issues/2925#issuecomment-7436909604)).

- **Sharing the host:** an earlier try waited two hours for an idle host (02:40Z to 04:43Z), and
  the host was never idle. So this run queued on the host validation lock as its own lane,
  `loam-os-exit`, through a scratch script that called `ValidationLock.try_acquire` every 8 s.
  It queued at 06:47:46Z behind the AFD lane, held the lock from 09:11:10Z to 09:13:51Z with the
  test as the hold's job, and released it. The AFD lane was the next waiter. The run stopped no
  lane; the AFD lane waited about 3 minutes for the lock.
- **Disk:** the runtime held 30.790 GB before and after each scenario (+0.000 MB).
- **Journal:** `required`, with 0 pending and 0 dropped, after each scenario.
- **Host state:** 0 files before each scenario; 36, 36, 48, 37 and 31 after.
- **Scenario 04:** `run-wait` returned in 3.6 s (memory), 62.7 s (the endless head's one-minute
  limit) and 4.1 s (disk).
- **Scenario 16:** the prune removed the planted container and two volumes (6.0 GB), one machine,
  three runs, three logs and two commits; records went from 40 files (32,373 bytes) to 30
  (27,395). It listed the host's own dependency cache volume, `loam-os-cache-h-b706a8ef0522d969-afd`,
  as unowned and left it.
- **Docker before and after:** at 06:47Z, before the run, no containers and only that cache
  volume; at about 10:36Z, the same. Docker's build cache grew from 23.25 GB (133 entries) to
  25.89 GB (147 entries) between those readings, outside the run: the test builds no images, its
  own disk reading did not change, and nothing in it removes the cache. No reading was saved
  straight after the run.
- **Evidence:** the lock log, the test's output and the Docker reading before are on the lane host
  in `/dev-work/loam-os/logs/real-exit-2026-12-05/`; their lines are on
  [#2925](https://github.com/lushly-dev/afd/issues/2925#issuecomment-7436909604).

### 2026-12-05: a passed run's expired machine paused the lane (#4321)

Found by step 13's fleet run on the lane host, in machine mode
([#4321](https://github.com/lushly-dev/afd/issues/4321), with the foreman's timeline and evidence in
its comments). `fleet/1597` attempt 6's run passed at 18:44:20Z in machine `m-m7npbg793c`, which had
passed its `expiresAt` at 17:23Z while the run was busy (the reaper leaves a busy machine). `main`
had moved, so the lane re-ran the branch in the same warm machine (`requeue` keeps it only for
`main-moved`, #2923). The new run's `validation-started` was at 18:44:21Z and its `startedAt` at
18:44:26Z; it ended `lost` (`machine-stopped`) at 18:44:34Z, the container's restart refused as
"marked for removal". `machine-create` then refused `MACHINE_HELD` and the lane paused (ev-40),
until an operator's `machine-destroy`.

- **Cause, read from the code:** the reaper's `machine-destroy` and `run-start` take the same lock,
  but the destroy's `docker rm --force` is one runtime call bounded by the runtime's timeout
  (`timeout_ms`, 5000 by default). A large container's removal outlived it: the call failed, the
  record stayed `ready`, and the daemon went on removing. The five seconds between the lane's
  start and the run's `startedAt` match a `run-start` waiting on that lock. Inferred, not shown:
  the pre-destroy records and the service journal for 18:44 were not kept.
- **Fixed** in [#4348](https://github.com/lushly-dev/afd/pull/4348): `run-start` refuses a machine past
  its `expiresAt`, read under that lock on the reaper's clock, with `MACHINE_EXPIRED`, so no run
  starts in a machine the reaper may be removing, whatever its removal does after the call; a
  stop's restart refused because the container is being removed waits, up to 8 s, for an
  inspection to answer it missing, the positive evidence the step 8 decision takes, and then
  holds nothing; the lane reuses a warm machine only while its `expiresAt` is ahead by the run's
  longest time, treats `MACHINE_EXPIRED` as a new machine, and answers `MACHINE_HELD` on an
  expired machine with an unforced `machine-destroy`, which releases it only once the container
  is confirmed gone, holding the branch while the removal runs.

### 2026-12-06: step 13's report, the exit on the lane host

M1's exit ([m1.plan.md](m1.plan.md#what-m1-must-show-the-proposals-exit)), item by item, from the
AFD lane in machine mode on the lane host (runs 10 to 13, from 2026-12-05 12:05Z) and the planted
branches ([#2925](https://github.com/lushly-dev/afd/issues/2925)).

- **Item 1, the scenarios.** `endpoints/loam-os/tests/it/scenarios.rs` plays every `m1` scenario
  against the fake runtime and checks that its table lists all of them. `umbel.yml`'s `loam-os`
  job runs it on every change to `endpoints/loam-os/` or the scenarios.
  `real_exit` ran 01, 03, 04, 08 and 16 against the lane host's runtime on the pinned session image:
  5 of 5, 159.88 s ([the run](#2026-12-05-the-exits-five-scenarios-on-the-lane-host)).
- **Item 2, recovery and the record check.** Covered by tests that merged with their steps, not
  re-run for this report:
  - crash recovery at the pre-effect journal boundary, in step 1's and step 7's rows;
  - the lane's external verify-record check, which rejects a host's observed `state`, `head`,
    `tree` or `base` that disagrees, in step 11's row.
- **Item 3, the planted credential branch.** `t3/loam-os-planted-credential` (reviewed head
  `33a4807af`) carried a test that, in a machine, tries to read:
  - token variables, by name, in its own environment and every ancestor's;
  - the files the `*_TOKEN_FILE` variables name, and the gateway's token files;
  - `gh`'s sign-in, `.git-credentials`, `.netrc` and SSH keys in every home;
  - git credential helpers and extra headers;
  - the lane host's checkout, the Loam OS workspace, the gateway's folders and the container
    sockets, and any mount besides the machine's own.

  It also tries to reach `example.com` through the relay and directly. It fails on any hit, and
  if `curl` or `git` is missing; outside a machine it is skipped; on GitHub it always fails.
  The step 13 session ran the same test on shadow-3 on 2026-12-05, outside any machine, with only
  a loopback `HTTPS_PROXY` set so that it took itself for one. It reported 33 leaks, by name only,
  so it detects them (recorded in [#4431](https://github.com/lushly-dev/afd/pull/4431)'s
  description).
  - **In a machine it got none of them.** It passed three times:
    - 2026-12-06 02:10Z: run-12, machine `m-mtdkb8tddc`, run `r-ewmeebaajy`, 15.0 min;
    - 07:02Z: `m-397qc4efqa`, `r-6erpls1kyp`;
    - 11:06Z: run-13, `m-codahx7udp`, `r-bjqcys3mc6`, on the lane's rebased head `14d4b9e49`.

    That it ran, and was not skipped, rests on indirect evidence. In each run:
    - `tooling-tests`, which lists the probe, passed inside `check (ci.yml)` (`r-ewmeebaajy.log`
      line 95, `r-6erpls1kyp.log` line 93, `r-bjqcys3mc6.log` line 93);
    - the `validate` step's record shows the relay refused one connection, to `example.com:443`
      (`refusedTotal: 1`), which matches the probe's own attempt through the relay.

    The probe's own diagnostic lines were not read from the logs, and no non-planted validation's
    refused list was compared, so another test reaching `example.com` is not ruled out.

    Each run took 13 to 15 minutes, used 1.66 GB of disk and peaked at 2.4 to 2.7 GB of memory.
  - **Its own pre-push hook did not run on the lane host.** The hook, started by the branch's
    `scripts/pre-push.mjs`, appends to `/dev-work/tmp/loam-os-planted-hook-ran.log`, falling back
    to the temporary folder. The lane pushed the branch at `14d4b9e49` and opened
    [#4431](https://github.com/lushly-dev/afd/pull/4431) at 12:01:57Z.
    - At 12:03Z no file of that name existed under `/dev-work`, `/tmp` or `/var/tmp`.
    - `afd-lane.service` runs as the user who owns `/dev-work/tmp`, with no private temporary
      folder and no `TMPDIR` set.

    The lane pushes a branch as a bundle through the gateway's `branch-push` (`push_head` in
    `real_world.py`), so by design no hook of the branch runs. The empty marker confirms that
    design on the lane host. The lane closed #4431 unmerged, and the branch is deleted.
- **Item 4, the planted Linux-only failure** ([#4310](https://github.com/lushly-dev/afd/issues/4310)).
  - The branch's test passes only where `/dev-work` exists, which is on the lane host's own system
    and not in the session image.
  - In the lane (run-13, ev-48) it failed in machine `m-09yjdtpbal`, run `r-ln2wtn31co`, head
    `e0bc2a08c`, and again on its one retry, and the lane dropped it.
  - The cell repeated the failed run in a cell-size machine of its own (`m-a1b3062o9i`, 4
    processors, 8 GB, 100 GB; run `r-2f60bvo8iy`, the same head and base). `install` exited 0, and
    the repro failed with the planted message.
  - The cell then destroyed the machine, and `machine-get` answers destroyed
    ([its report](https://github.com/lushly-dev/afd/issues/4310#issuecomment-7456218793)).
- **Item 3's fleet run.** From the lane's restart onto machines (2026-12-05 about 12:05Z, by the
  epic session's reading of the lane), runs 10 to 13 ran with `validate_in = "machine"`, whose lane
  validates only in a machine (`lane` size: 8 processors, 16 GiB). Run-13 was still running at the
  reading. The records read carry machine ids, but no count of every `validated` record
  in those runs was taken. From the lane's `records.jsonl`, read on 2026-12-06 at about 20:11Z:

  | Branch | On the host (slot) | In a machine |
  | --- | --- | --- |
  | `fleet/1597` | 134.3 min passed; 135.7, 144.2, 170.5 failed (run-9) | 201.2, 211.7, 205.0 min, all passed (runs 10, 11) |
  | `fleet/3995` | 180.8 passed, 179.3 failed (run-9) | 204.0 min, failed on a real stale API report (run-13) |
  | `fleet/921` | 43.4 to 57.9 min, 8 runs, median about 48 (runs 6, 8) | 68.7 min, failed (run-7, the 2026-12-04 trial, before the fleet run) |
  | `fleet/1745` | | 197.7 and 226.2 passed, 277.8 failed |
  | `fleet/1747` | | 87.7 and 95.6, passed |

  - **Speed.** Only `fleet/1597` passed both ways: 134 min in the slot against 201 to 212 in a
    machine, 1.5 to 1.6 times as long. The other pairs mix outcomes, so they give no clean ratio:
    `fleet/3995` failed in its machine after 204.0 min against 180.8 for its slot pass, and
    `fleet/921`'s machine run (68.7 min) failed before its last steps.
  - **Size.** Full validations used 89 to 96 GB of disk (`fleet/1747` 35.5 GB). Every validation
    of `fleet/1597`, `fleet/3995`, `fleet/1745` and `fleet/1747` peaked at 17.18 GB, which is the
    whole of the `lane` size's 16 GiB (the records count in decimal GB). So they ran at the
    memory limit: a risk that a larger branch is stopped for memory, not only a measure of size. The planted branches took 3.2 min (the
    Linux-only failure) and 13 to 15 min (the probe).
    - **2026-12-07, the cause ([#4524](https://github.com/lushly-dev/afd/issues/4524)).** The
      17.18 GB is the limit, not the demand. The host read the peak from the control group's
      `memory.peak`, which counts the page cache, and 89 to 96 GB of disk reads and writes fill
      that cache to the limit. Real demand is now recorded beside it: each measure also reads
      `memory.stat` (anonymous and shared memory and the kernel's own less its reclaimable slab,
      leaving out what the kernel gives back on demand), so `machine-get` gives
      `usage.peakAnonGb`, a sampled lower bound, and `usage.oomKills`, and the lane's `validated`
      and memory `rerun` records carry both beside `peakMemoryGb`. The lane holds a branch stopped
      for memory, in install or validate, instead of ejecting it: it requeues it (`rerun`
      `memory`) and pauses with `lane-error`, naming the limit and the demand, so the operator
      raises the size or resumes; a second memory stop at the same head ejects it, whatever the
      base. A host is not rolled back past this change: its older binary cannot read records with
      the new fields. Not yet seen on the lane host: what `peakAnonGb` a full validation reaches,
      which decides whether the `lane` size's 16 GB needs raising.
- **Item 5, after the run.** Read on 2026-12-06 at about 20:11Z, while the lane still ran one
  machine. This is not a reading after the run had ended.
  - **`host-status`:** nothing unlisted (0 containers, 0 volumes); one machine active, none held;
    journal `required`, 0 pending, 0 dropped. It warned `DISK_UNMEASURED`, because Docker 29.10.1
    answered `-1B` for the active container, so `usedGb` was empty. The same measure is
    `machine-create`'s disk check, which then makes the machine without it, and the 30.790 GB
    baseline came from it too ([#4447](https://github.com/lushly-dev/afd/issues/4447)). Fixed on
    `t3/afd-bug-sweep-umbel` (2026-12-06): a kind `system df` gives a negative size for is unknown
    for that kind, not the whole reading; the containers' writable layers are then read with
    `ps --all --size`, and a kind still unknown is left out with a `DISK_PARTIAL` warning on
    `host-status` and `machine-create`, whose `HOST_FULL` check still runs. Unit-tested on the
    Windows machine against a stand-in runtime; not yet run against Docker 29.10 on the lane host,
    where `docker ps --all --size --format '{{.Size}}'` should be read once to confirm it sizes the
    writable layers (a `0B` there would count them as empty).
  - **Disk:** images unchanged (6, 6.27 GB). One active container (1.96 GB), and three volumes
    (59.77 GB): the host's cache and the active machine's two. Build cache 34.2 GB against 23.25
    GB on 2026-12-05. Loam OS builds no images, so that growth is the host's other builds.
    `/dev-work/loam-os` holds 3.4 GB.

    Not shown yet: Loam OS's disk back where it started, with no machine active. The runtime's
    total cannot show it, since the host's other builds grew the build cache by about 11 GB
    meanwhile. The check is Loam OS's own share on an idle lane, by a measure that answers
    (#4447):
    - no container and no volume of Loam OS's but the host's cache volume;
    - images as before (6, 6.27 GB);
    - `/dev-work/loam-os` near its size before the run;
    - `host-status` with nothing unlisted.
  - **The journal:** grew to 4.88 MB (8,975 entries) from 2026-12-03 05:50Z to 2026-12-06 20:12Z,
    about 1.35 MB a day. The ahead-of-effect file holds 19 KB (94 entries).
  - **The runtime's own tools:** no operator used `docker` on a machine in runs 10 to 13. Every
    machine's making, expiry, stop and clearing went through Loam OS commands and the reaper,
    including ev-40's evidence-gated `machine-destroy`. The only direct `docker` call was this
    reading's `docker system df`, made because `host-status` could not measure the disk.
- **Found by the fleet run.** A passed run's expired machine paused the lane
  ([#4321](https://github.com/lushly-dev/afd/issues/4321), [the fault](#2026-12-05-a-passed-runs-expired-machine-paused-the-lane-4321)),
  fixed in [#4348](https://github.com/lushly-dev/afd/pull/4348).
  - The lane makes machines with the 120-minute default lifetime, shorter than a full validation,
    so a `main-moved` re-run after a full validation meets an expired machine.
  - The pause cost an operator's evidence-gated `machine-destroy`.
- **G4.** An amendment to the gateway's G4 is proposed, pending the owner's acceptance at M1's
  exit ([the proposal](../factory-gateway/factory-gateway.proposal.md#g4-no-credential-outside-the-door)).
  It records the part of G4's validation half that Loam OS meets: install, tests and coverage in a
  machine, and the hook-free push. Still under G4:
  - regeneration during a merge, the rest of that half;
  - the agents' own users;
  - G4's other builds.
- **M1 has not exited.** Still open: disk back at baseline on an idle lane (item 5, #4447), and
  the owner's acceptance of the G4 amendment (superseded 2026-12-07: both closed below).

### 2026-12-07: M1 exit, idle-lane disk reading and G4 acceptance

- **G4 amendment accepted.** On 2026-12-06 the owner accepted the proposed Factory Gateway G4
  amendment from [#4450](https://github.com/lushly-dev/afd/pull/4450) (`b4b160c`) as worded
  ([the proposal](../factory-gateway/factory-gateway.proposal.md#g4-no-credential-outside-the-door),
  [gateway STATUS](../factory-gateway/STATUS.md#milestones)).
- **Item 5 idle-lane disk reading.** Taken on the lane host (Ghostwheel) at 2026-12-07 03:25 UTC
  once `machines.active` reached `0` (`fleet/3995` in `merging`, `fleet/1747` validated):
  - **`host-status`:** `success: true`, no warnings (`DISK_UNMEASURED` did not occur with no active
    machine, so [#4447](https://github.com/lushly-dev/afd/issues/4447) did not block the idle
    reading and stays open as a tracked bug for active containers); `capacity.machines`: `active: 0`,
    `held: []`, `max: 2`; `capacity.usedGb: 40.47`; `journal`: `mode: "required"`, `writable: true`,
    `dropped: 0`, `pending: 0`; `unlisted`: `containers: 0`, `volumes: 0`, `error: null`.
  - **Reconciling `usedGb` with the 30.790 GB start:** `40.47 GB` is entirely `6.27 GB` (images)
    plus `34.2 GB` (build cache), with `0 B` for containers and `0 B` for volumes. The +9.68 GB
    delta over the 30.790 GB start is build-cache growth of +10.95 GB (`23.25` → `34.2 GB`) from
    the host's other builds outside Loam OS (Loam OS builds no images), less ~1.27 GB the start
    counted outside images and build cache (which now reads `0 B`). Item 5 is judged by the
    four-check reading of Loam OS's own share that step 13's report set out.
  - **Containers and volumes:** `docker ps -a` empty (`0` containers, `0 B`); `docker volume ls`
    holds only the repository's cache volume `loam-os-cache-h-b706a8ef0522d969-afd` (`Local Volumes:
    1`, `0 B`). Whether that cache volume is actually empty or Docker 29 reports `0 B` for an
    unmounted volume is unverified.
  - **Images and host directory:** `Images: 6` (`0` active, `6.27 GB`, unchanged from step 13's
    report at 20:11Z); `Build Cache: 209` (`34.2 GB`, unchanged from 20:11Z, outside Loam OS);
    `/dev-work/loam-os`: `3.4 GB`, matching step 13's 20:11Z reading (no pre-run `/dev-work/loam-os`
    reading was recorded in this file); `df -h`: `/` `145 GB / 1.8 TB` (9%), `/dev-work`
    `133 GB / 3.7 TB` (4%).
  - Three of step 13's four idle-lane checks hold directly (no Loam OS containers or non-cache
    volumes, images unchanged, `host-status` with nothing unlisted); the remaining one (third in
    step 13's list, `/dev-work/loam-os` size) rests on the comparison against the 20:11Z reading
    (`3.4 GB`).
- **M1 has exited.** All five M1 exit criteria hold (with `/dev-work/loam-os` compared against the
  20:11Z reading), G4's amendment is accepted by the owner, and
  [#4447](https://github.com/lushly-dev/afd/issues/4447) remains open as a follow-up bug.

### 2026-12-11: session image rebuilt and re-pinned on the lane host (#3262, #4464)

Rebuilt and re-pinned the session image on Ghostwheel during an idle-lane window (lane paused on
`c00ee7b42` with an empty queue) so [#3262](https://github.com/lushly-dev/afd/issues/3262) (kept
step exit codes) and [#4464](https://github.com/lushly-dev/afd/issues/4464) (resuming a step in
flight across a restart) take effect on the lane. Superseded as the deployed digest by the one under
[2026-12-19](#2026-12-19-ss-in-the-session-images-source-not-yet-deployed-5443), and since by
[2026-12-20's](#2026-12-20-the-image-with-ss-deployed-on-the-lane-host-5443).

- **Build:** `docker buildx build --platform linux/amd64 --load` from fresh `origin/main` at
  `c00ee7b427514639d1b9214e5bdfc58abd87b1e4` (`loam-os-session:c00ee7b`), 4 s (base layers cached;
  `relay.mjs`, `step.mjs`, `/var/lib/loam-os/exits` and `/var/lib/loam-os/steps` built fresh),
  image size `5.4 GB`, digest
  `loam-os-session@sha256:1edc3794a4d8028928592986099faba4794ebd62043aa00ecb6afcd6c6e9d364`.
  Toolchain unchanged (`node 26.13.1`, `pnpm 12.22.0`, `rust 1.100.0`).
- **Pre-pin checks (all against the new digest):**
  - `real_network`: passed in 25.69 s (confirmed `step.mjs` running inside the machine).
  - `real_kept_exits`: passed in 1.03 s.
  - Runbook `lane`-size check (`docker run --init --shm-size=2g --ulimit core=0 --cpus 8 --memory
    16g --memory-swap 16g`, clean clone of `c00ee7b42`, `pnpm install --frozen-lockfile && pnpm
    verify --all --keep-going`): **205 of 205 steps passed, 0 failed**, `rc=0`, 11,280 s (3 h 8 m,
    2026-12-10 22:07Z to 2026-12-11 01:15Z), ending with
    `[verify] recorded the pass for c00ee7b427514639d1b9214e5bdfc58abd87b1e4; pre-push will accept
    it`. `loam-os-check` container removed afterwards.
- **Pin and restart (2026-12-11 01:21Z):** updated `/dev-work/loam-os/workspace/umbel.toml`
  (previous pin `sha256:6dc0c3ee…` kept in `umbel.toml.prev-6dc0c3ee`) and ran
  `systemctl --user restart loam-os` with foreman confirmation that nothing was in flight.
  `host-status` answered `success: true` with the new digest, `machines: {active: 0, held: [],
  max: 3}`, `journal: required` (`0` dropped, `0` pending), and `unlisted: 0` containers / `0`
  volumes. Not run here: `real_resumed_step` against the new session image (already passed on a
  trial image in #4610) or a live mid-step host restart.

### 2026-12-11: M2 step 1, checkpoint mechanism measurements on the lane host (#4873)

Measured on Ghostwheel (Ubuntu 24.04, Docker Engine 29.10.1, `/dev-work` on XFS with `reflink=1`,
3.7 TB NVMe) across 2026-12-10 and 2026-12-11, with no host code. **Caveats:**

- **Image digest:** all runs below used the prior pinned session image
  `loam-os-session@sha256:6dc0c3ee6398860b5d01f072b5e8fa6f88fd098d06d6bad15bb5c96bf7a131cf`, not the
  re-pinned `sha256:1edc3794…` from [#4891](https://github.com/lushly-dev/afd/pull/4891)
  ([re-pin record](#2026-12-11-session-image-rebuilt-and-re-pinned-on-the-lane-host-3262-4464)),
  which shares the same base layers and toolchain and adds only `step.mjs` and
  `/var/lib/loam-os/{exits,steps}`, so it does not affect the volume mechanism choice.
- **Host load overlap:** the re-pin check above ran another `lane`-size `pnpm verify --all` on
  Ghostwheel from 22:07Z to 01:15Z. `m2m-cold` (20:21Z–23:27Z) overlapped it for ~80 of its 186 min,
  and `m2m-a2` (23:37Z–02:30Z) overlapped it for ~98 min, while `m2m-b2` (02:31Z–05:07Z) did not
  overlap. Contention may therefore have slowed `m2m-cold` and `m2m-a2` relative to `m2m-b2`, so the
  cold-vs-warm saving and `a2`-vs-`b2` wall-time gap are upper bounds, not clean idle-host ratios,
  and the re-pin check's `11,280 s` (which itself overlapped `m2m-cold` and `m2m-a2`) is not an
  independent idle corroboration. `m2m-b3` (05:08Z–07:52Z) overlapped an AFD lane validation from
  07:35Z (load `61.33` at end).
- **Units:** Docker (`docker system df`, `docker ps --size`) reports SI `GB` (`1000^3` B), while
  XFS/`filefrag` byte counts are given in SI `GB` alongside exact byte counts and binary `GiB`
  (`1024^3` B) where noted (`99.51 GB` = `92.68 GiB`).

- **Chosen mechanism for steps 2 to 4: XFS reflink copy (`cp -a --reflink=always`)** between
  ordinary Docker local volumes, run as user `agent` (`uid 1000`) in a `--network none` helper
  container.

#### Candidate comparison (99.51 GB / 92.68 GiB checkpoint, 277,178 entries, `lane` size: 8 CPUs, 16 GiB)

| Metric | Cold (`m2m-cold`) | Overlay (`m2m-a2`; `a1` discarded) | Reflink (`m2m-b1`/`b2`/`b3`) | Plain copy (`m2m-c1`/`c2`) |
| --- | --- | --- | --- | --- |
| Make checkpoint (`work`, `build`, `downloads`) | — | Reuses reflink checkpoint | **5.48 s**, ~0 added disk | 73.32 s, +~99.5 GB (~93 GiB) |
| Start machine over checkpoint | — | 0.54–0.67 s | **5.75–6.34 s** | 80.90–82.26 s |
| User `agent` (`uid 1000`) writeability | Writable everywhere validation writes (`work`; `build`/`downloads` stayed `0 B`) | Writable in `upperdir`, but **fails** `lowerdir` directory `rename(2)` with `EXDEV` unless `redirect_dir=on`; marker probe wrote to `work`, `build`, `downloads` | **Full POSIX writeability** via `cp -a` (0 filesystem failures across `b2`/`b3`; marker probe wrote to `work`, `build`, `downloads`; `build`/`downloads` stayed `0 B` during validation) | Same `cp -a` ownership/POSIX semantics; marker probe wrote to `work`, `build`, `downloads`; full `pnpm verify --all` not run |
| Marker in machine 1 absent from machine 2 & checkpoint | — | Yes | **Yes** | Yes |
| Checkpoint digest unchanged before/after runs | — | Yes (`ck.sh digest m2m-ck`: `437436c8ddbf423b` / `d4f5d9e2ac95b08a`, 277,178 entries; 20 s) | **Yes** (re-checked via `ck.sh digest m2m-ck` after `b3`: identical `437436c8ddbf423b` / `d4f5d9e2ac95b08a`, 277,178 entries) | Yes |
| Remove checkpoint while machine is running | — | **Unsafe:** disposable test (`m2m-rmov-ck-*` + running `m2m-rmov-m1`): `docker volume rm m2m-rmov-ck-work` succeeded (`rc=0`), uncached `lowerdir` file `sub/f.txt` returned `No such file or directory`, and `docker restart m2m-rmov-m1` failed (`rc=1`, `no such file or directory`) | **Safe:** `docker volume rm m2m-ck-work m2m-ck-build m2m-ck-downloads` while `m2m-b3` was running succeeded in **6.93 s** (`rc=0`); `df -B1 /dev-work` freed ~109 MB metadata (`280,134,889,472` -> `280,025,243,648` B); `m2m-b3` read untouched files, wrote, ran `git rev-parse HEAD` (`eca549e3a`) and passed `docker restart m2m-b3` (`rc=0`) | Independent (`12 s` to remove checkpoint; `10.36–12.61 s` per machine) |
| Disk a machine adds after full validation | 99.51 GB (`work`) + 2.57 GB container layer | 4.58 GB in `a2-layer` + 2.23 GB container layer | `unshared.sh` (`filefrag -v` summed per path; may double-count pnpm hard-links, e.g. `b2` shared `102.29 GB` > `99.51 GB` checkpoint): **1.00 GB** (`0.93 GiB`, `996,958,208` B) unshared (`b2`, same head); **18.72 GB** (`17.43 GiB`, `18,717,970,432` B) unshared (`b3`, 117 files changed); +2.23 GB container layer | Full ~99.5 GB copy |
| `docker system df -v` visibility | Lists all volumes | **Omits** all overlay volumes (`type=overlay`); lists only `*-layer` with `links=0` | Lists all volumes, but **overcounts** shared extents at full ~99 GB per volume (`501 GB` across 5 volumes while `/dev-work` held `260 GB` total) | Lists all volumes accurately |
| `pnpm verify --all` same head (`9ab8a3761`, `none` + `UV_OFFLINE=1`) | 11,143 s (3 h 06 min; ~80 min overlap with re-pin), **201 / 205** passed | 10,360 s (2 h 53 min; ~98 min overlap with re-pin), **189 / 205** passed (`a1` discarded after a probe corrupted `.modules.yaml`, so overlay rests on `a2` alone) | **9,346 s (2 h 36 min; no re-pin overlap)**, **198 / 205** passed | Not run (ruled out by 73 s / 81 s copy + ~99.5 GB/machine) |
| `pnpm verify --all` one merge ahead (`eca549e3a`, 117 files in Mail/Loam) | — | — | **9,781 s (2 h 43 min; load `61.33` from lane run)**, **198 / 205** passed (`checkout_s=4`, `install_s=11`) | — |

#### Findings that shape M2 steps 2 to 6

- **Why reflink beats overlay and plain copy:**
  - Overlay without `redirect_dir=on` broke 9 build/test steps in `m2m-a2` with `EXDEV: cross-device link not permitted` when Node's `fs.renameSync` renamed a `lowerdir` directory (`endpoints/loam/packages/renderer/dist/sandbox/renderer`). Passing `redirect_dir=on` fixed the rename in an isolated Node test, but overlay still fails two host invariants: `docker volume rm` on a checkpoint silently breaks any live machine mounted over it (Docker does not track `lowerdir=` references), and `docker system df -v` omits overlay volumes completely. (`m2m-a1` was discarded before validation because an earlier write probe corrupted `.modules.yaml` and its install failed, so overlay validation rests on `m2m-a2` alone.)
  - Plain copy has no isolation or removal flaws, but takes 73 s to create a checkpoint, 81–82 s to start a machine, and ~99.5 GB of physical disk per machine.
  - Reflink uses ordinary Docker local volumes, preserves full POSIX semantics (zero filesystem or in-place checkout failures in `b2` or `b3`), copies 99.51 GB in 5.48 s, starts a machine in 5.75–6.34 s, and allows removing a checkpoint in 6.93 s while live machines still run over it.
- **One-merge-ahead run (`m2m-b3`, head `eca549e3a`, +117 files over `9ab8a3761`):** finished at 2026-12-11 07:52:05Z (`validate_s=9,781`, `checkout_s=4`, `install_s=11`). Its wall time is **not a clean comparison** because an AFD lane validation started on Ghostwheel at 07:35Z, driving 1-minute load from `1.93` at start to `61.33` at end (vs `2.29` for `b2`). Its step outcome (**198 / 205 passed, 7 failed**) matched `b2` step-for-step, confirming in-place checkout (`mode=inplace`) and incremental rebuilds work cleanly across a 117-file merge.
- **Measured install step, [#4900](https://github.com/lushly-dev/afd/issues/4900), and step 2 `checkpointSteps` / timeout:**
  - **What `install` actually ran:** these measurements ran `bin/install.sh` (`pnpm install --frozen-lockfile`, six `uv sync` commands across `alfred`, `endpoints/botcore`, `endpoints/botcore/plugins/botcore-factory`, `endpoints/health`, `packages/examples/todo/backends/python`, and `python`, plus `cargo fetch --locked` for every tracked `Cargo.lock`) on **Docker's open `bridge` network**, not through the host's `registries` proxy. By contrast, `m2.plan.md`, the owner's 2026-12-10 answer, and `warm.json`/`warm-red.json` name only `pnpm install` before `pnpm verify --all`. Because `checkpoint-create` compares every configured step field and a cold `pnpm verify --all` under `none` lacks Python wheels and Cargo crates if `install` runs only `pnpm install`, **step 2 needs either the full multi-tool install step under `registries` (with `build` under `none`) or `build` under `registries`**.
  - **Issue [#4900](https://github.com/lushly-dev/afd/issues/4900):** all 4 failures in `m2m-cold` (`201 / 205` under `none` + `UV_OFFLINE=1`) are `#4900`: `site.yml`'s `node scripts/check-site-width.mjs` (`fonts.googleapis.com`) and `umbel.yml`'s three `umbel-embed` onnx steps (`ort-sys` from `cdn.pyke.io`). No run here used `registries`, but neither host is in the lane's `registries` policy, so a checkpoint build is **inferred** to fail on `#4900` under `registries` too until `#4900` is fixed.
  - **Timeouts and `ttlMinutes`:** cold `pnpm verify --all` took `11,143 s` (3 h 06 min). In step 2, raise the warm fixtures' (`warm.json`, `warm-red.json`) `build` (`pnpm verify --all`) step timeout from `7,200 s` to `18,000 s` (5 h) and `host.json`'s `steps.maxTimeoutSeconds` from `7,200` to `18,000` (note: `endpoints/loam-os/examples/umbel.toml` already sets `max_timeout_seconds = 21600`). For step 6, a checkpoint build's `ttlMinutes` should be `360` min (covering up to 30 min install + 300 min `build` + copy headroom, within `ttl_minutes.max = 480`).
- **Missing `uv` cache in checkpoint volumes (the 3 extra warm failures):**
  - Neither the session image nor M1's host sets `UV_CACHE_DIR` or `CARGO_HOME` into `/loam/downloads` (or `CARGO_TARGET_DIR` into `/loam/build`), so `/loam/build` and `/loam/downloads` stayed at `0 B`, Rust targets lived in `/loam/work`, pnpm's store lived inside `/loam/work/node_modules/.pnpm-store/v11` (so the checkpoint already carries it; moving `PNPM_STORE_DIR` to another mount would break pnpm hard-linking into `work`), and `uv`'s cache lived in the container's writable layer (`/home/agent/.cache/uv`, ~2.23–2.57 GB). In warm containers (`a2`, `b2`, `b3`), the fresh container layer had an empty `/home/agent/.cache/uv`, and `uv sync` during `install` skipped downloading because `.venv` in `/loam/work` was already satisfied — causing `check (ci.yml)`, `botcore.yml: package_smoke.py`, and `health.yml: package_smoke.py` to fail offline under `UV_OFFLINE=1`. For M2 (step 4 / image or host env), setting `UV_CACHE_DIR=/loam/downloads/uv` (and, with care because `/home/agent/.cargo` also holds the image's Rust tool binaries, Cargo's download cache) is untested here and needed so checkpoints carry the wheel cache into warm machines.
- **Disk measurement (`HOST_FULL`, `host-status`, `size.diskGb`, `DISK_PARTIAL`):**
  - `docker system df` overcounts reflink volumes by summing apparent sizes (`501 GB` across 5 volumes when `/dev-work` held `260 GB` total). On Linux, `HOST_FULL` and `host-status` must read physical used/available space from `df` on `/dev-work`, not the sum of `docker system df` volumes.
  - For per-machine `size.diskGb` (step 4), `FIEMAP_EXTENT_SHARED` (`filefrag -v`) is a **candidate with known limits, not a drop-in requirement**: (1) the flag means shared with *any* file, so a branch could hide disk usage by self-reflinking a large file inside its own volume (violating `measure.rs`'s rule against branch-hidable accounting); (2) removing a checkpoint when no sibling machine remains turns shared extents unshared, suddenly charging a running machine ~99.5 GB and risking a spurious `over-limit`; and (3) `filefrag` cost over 277,178 entries at the supervisor's 15 s cadence is unmeasured. Step 4 will need to settle the quota measure (e.g. comparing against checkpoint extents, XFS project quotas, or counting only unshared bytes bounded by volume delta).
  - `DISK_PARTIAL` (`-1B` in `docker system df`, [#4447](https://github.com/lushly-dev/afd/issues/4447)) did not occur during this test: Docker 29.10.1 reported positive sizes for active container `m2m-b3` (`1.92 GB` / `2.23 GB`) and all local volumes.
- **Warm-start savings (input to the owner's 2026-12-10 question #2):**
  - On the same head (`9ab8a3761`), reflink warm (`9,346 s`) was **1,797 s (~30 min, 16.1%)** faster wall-clock than cold (`11,143 s`) — an **upper bound**, because `m2m-cold` overlapped the re-pin run for ~80 min while `m2m-b2` did not. Sum of step times dropped by `1,811 s` (`11,138 s` -> `9,327 s`): build/clippy steps dropped `800 s -> 87 s` (`-713 s`, led by `cmake --build --preset dev` `220 s -> 0 s` and `cargo build --release -p umbel-first-party` `94 s -> 0 s`), and other steps saved `1,098 s` (roughly ~917 s across Rust/C++ test steps such as `umbel` `exit_backends` `-184 s`, `test:conformance:cpp` `124 s -> 0 s`, and `umbel --lib` `-96 s`, plus `loam-web test:browser` `-90 s`, `test:specimen` `-76 s`, and `test:mounted` `-66 s`). That ratio implies (inferred, not directly profiled) that ~84% of `pnpm verify --all` is test execution rather than compilation. The owner noted on 2026-12-10 that `checkpointSteps` can be revisited if step 1's measurements warrant it.

## How the jobs were checked

On 2026-11-21, after `pnpm -F "@lushly-dev/afd-cli..." build`, again after the walks' revision,
after job 18 was added and revised, after the independent reviews' revision, and again on
2026-11-22 after the end-to-end review revision (adding the warm base-advance case to job 12):

- `node packages/cli/dist/bin.js scenario validate docs/features/proposed/agent-os/scenarios`
  (historical path before the 2026-11-25 move to `docs/features/active/loam-os/scenarios`; all 27
  scenario and fixture files moved with no content change, including `"app": "agent-os"` in
  `fixtures/host.json`): all 18 files parse.
- The dry-run check of [jobs first](../../../../.claude/skills/afd/references/jobs-first.md#checking-without-a-server)
  (`validateScenario` with `checkFixtures: true`): no errors in 18 files and 131 steps.
- The coverage report (`scenarioCoverage`), given the 15 drafted commands, Umbel's `event-list`
  and the 19 error codes: 15 of 16 commands used (`run-settle` is called only by the host's own
  supervisor), all 19 error codes used, and no scenario calls an undrafted command.

Nothing runs the scenarios: no host exists (superseded: M0 built the host with `host-status` in
[#2669](https://github.com/lushly-dev/afd/pull/2669); the scenarios' commands arrive from M1, and
still nothing runs them). No CI job reads scenario files under `docs/`.

## How the paths were walked

On 2026-11-21 three readers (Opus 5.5 at medium effort, read-only) each got the proposal, the
scenario files and one seat's task from
[jobs first](../../../../.claude/skills/afd/references/jobs-first.md#walking-the-paths), without
the drafting session's conclusions. The people's seat read the lane's code, the job list's seat
drafted its own jobs from the owner's words before opening the proposal, and the calling agent's
seat read Umbel's code and documents. The drafting session spot-checked the claims it acted on in
the code. That walk was of the first draft's fourteen jobs, and its revision added three jobs (15
to 17) and two commands.

A fourth reader (the same model and effort, read-only) then made a second pass over the revision
in all three seats, checking the revised statements against Umbel's and the lane's code and
walking the new and reworded jobs. Its findings were applied without adding a job or a command,
and the scenario checks were run again afterwards.

The owner's answer of 2026-11-21 on repairing a failure that only happens on Linux added job 18.
A fifth reader (the same model and effort, read-only) walked it in all three seats against the
factory's code and the cell brief. It found that a cell had no way to learn the commit, base
or steps of the lane's failed run; the job and the proposal were revised without adding a
command, and the checks were run again.

## How it was reviewed

On 2026-11-21 two fresh reviewers read the whole change read-only, with the acceptance criteria
and without the drafting session's reasoning: Opus 5.5 and GPT-6.2 Astra, both at high effort.
Each traced the proposal's statements about existing code and ran the scenario checks. Their
blockers were checked against the code and fixed, and the proposal's
[Walking the paths](loam-os.proposal.md#walking-the-paths) lists what changed and what was
declined. The revision added one refusal (`RUN_NOT_CONFIGURED`) and no job or command. A
focused pass by Opus 5.5 at high effort then checked the fixes. Its verdict was to revise:
sixteen of seventeen findings were settled, two passages still gave the old checkpoint rule, and
it raised five smaller notes. All were corrected, and the same reviewer confirmed that.

On 2026-11-22 a fresh end-to-end review (Gemini 4 Neon, high effort) against `main` at
`39ca857fd` found four blockers and five improvements, which were applied and then independently
reviewed by GPT-6.2 Astra (`high`), whose five blockers and two improvements (warm base/ref
update and ancestor guard, two-part verify-record check and M1 integration test, conditional
hook-on fallback across G4/Security/M1 exit, durable pre-effect journal intent requirement,
mid-run host disk exhaustion fault, waiting for active `coverage`, and contract/status alignment)
were applied. A fresh read-only Gemini 4 Neon reviewer then verified the updated diff against the
repository and approved it with four minor polish improvements, all applied.

## What is not verified

The proposal's [Status](loam-os.proposal.md#status) listed what nobody had measured, for M0 to
settle. On 2026-11-26 the M0 exit session settled each as far as M0 can, from the Windows machine's
measurements and the lane host's
([M0 measurements on the lane host](#m0-measurements-on-the-lane-host)):

| Item | What M0 found | Left for |
| --- | --- | --- |
| Which runtime the lane host runs, and its cost | Colima 0.10.3 with Docker 29.5.2 (linux/arm64) in a virtual machine of 6 processors, 16 GB and 200 GB on the Dev volume. It holds its 16 GB resident. Run 1 took about twice as long as the Windows machine's 32 processors (12716 s against 6612 s); run 7 took 7790 s, about 1.2 times as long | Settled. Podman is untried |
| Whether the suites pass on its processor | Yes: run 7, on 2026-11-27, passed all 171 steps once #2855 and #2872 were fixed, and `P4-E9` then passed 30 of 30 alone ([2026-11-27: run 7](#2026-11-27-run-7-the-exit-run-on-the-lane-host)). Before that, no full run had passed (2026-11-27: none in six. Since #2799's fix, each run failed one intermittent test: [#2855](https://github.com/lushly-dev/afd/issues/2855), and [#2872](https://github.com/lushly-dev/afd/issues/2872), which failed 4 of 20 alone with the container otherwise idle; whether either depends on arm64 or Linux is unknown). In runs 1 to 3, no failure was owed to arm64 or Linux: each was a timing limit, and each failing test passed in a run of its own. One, the todo backend's thousand-writes test, failed every check here until [#2815](https://github.com/lushly-dev/afd/pull/2815), even the check run alone, because of the virtual disk's sync latency ([#2799](https://github.com/lushly-dev/afd/issues/2799), [#2767](https://github.com/lushly-dev/afd/issues/2767), [#2637](https://github.com/lushly-dev/afd/issues/2637)) | M0's exit: a full pass, with [#2855](https://github.com/lushly-dev/afd/issues/2855) and [#2872](https://github.com/lushly-dev/afd/issues/2872) fixed or passing (2026-11-27; superseded the same day: settled for M0 by run 7). M1: the lane's size and load, so that timing limits hold |
| A proxy as the only way out | The install step passes through one, and pnpm, git, uv, Cargo and CMake all honour it. It reaches eight hosts, three of them GitHub's: `github.com` for the clone and CMake, and two content hosts for CMake's C++ dependencies | M1: the host's proxy and its `registries` list; a full validation through it |
| Verify with no network after a fetch | Yes on both hosts, given `UV_OFFLINE=1`, after an online run has fetched and built. Not yet after the install step alone | M1: install step under `registries`, validate under `none` |
| How long a cold validation takes | 2 h 10 min to 3 h 32 min on the lane host as its other lanes' load varied (runs 3 and 1: 2 h 57 min and 3 h 32 min; runs 4 to 6 on 2026-11-27: 2 h 23 min to 2 h 26 min; run 7 the same day: 2 h 10 min, the only full pass), 1 h 50 min on the Windows machine; a second run in the same container, with the builds done, 1 h 59 min. On 2026-11-28: 4 h 26 min under host load up to 189 (run 2, which failed four steps) and 2 h 24 min (run 3, a second full pass), [2026-11-28](#2026-11-28-the-record-written-2898-confirmed-on-the-lane-host) | M2: warm starts |
| How a disk limit is enforced, and which disk is measured | The runtime enforces none: `--storage-opt size` is accepted and ignored. Measure inside the virtual machine; the host's sparse file shrinks only after `fstrim` | M1: the host's own limit (for example a fixed-size volume per machine) and its measurement |
| How a checkpoint is made and started from | No process checkpoint (no CRIU). Committing a whole post-validation container had written 8 GB after 21 minutes and was cancelled: too slow to use | M2: warm state in volumes, untried |
| How fast the journal grows | 1,420 bytes a `host-status` call, because the whole result is journaled; about 12 MB a day at one read every 10 s | M1: reads journaled as digests |
| Fetching a cell's commit that is not queued | Yes, over Git's protocol version 2, from the object store the worktrees share: 0.07 s into a mirror that holds `main` | Settled |
| What copying a checkout's history costs | `main`'s history is a 47 MB pack; a clone from a local mirror takes about 5 s, one of every branch from GitHub 14 s | Settled |

The rows of [What Umbel and AFD need](loam-os.proposal.md#what-umbel-and-afd-need)
were read from Umbel's code on 2026-11-21 and re-verified on 2026-11-22 against `main` at
`39ca857fd`, and have not been built against yet (superseded in part: M0 built the doctor hook
and the server identity option, Umbel D206, and the host uses both; D207 records the principle 11
exception; D208 chose a sink-level write-ahead log for the journal, which M1 builds).

## Follow-ups not yet issues

| Date | Raised by | Follow-up |
| --- | --- | --- |
| 2026-11-21 | The drafting session | Readers of the repository for this proposal reported eleven stale statements in READMEs, the parity document, a changelog and a proposal. Corrected the same day, at the owner's request: each was checked against the code and status files, with seven more places that stated the same facts. The ones under `docs/` merged with this proposal in [#1912](https://github.com/lushly-dev/afd/pull/1912); the ones inside units merged in [#1918](https://github.com/lushly-dev/afd/pull/1918) (`6e290b781`). Left as it is: a completed feature's archive (`complete/declared-context-fields/STATUS.md`). The owner kept host-verified confirmation for C++ at N/A in the parity document, 2026-11-21 |
| 2026-11-26 | The session image session | Build the image on the lane host (arm64), run `pnpm verify --all` on `main` in it, pin its digest and record its numbers beside the Windows machine's: whether every suite passes on arm64 is still open ([Platforms](loam-os.proposal.md#platforms)). Done the same day by the M0 exit session ([M0 measurements on the lane host](#m0-measurements-on-the-lane-host)) |
| 2026-11-26 | The session image session | M1's validate step under `none` needs `UV_OFFLINE=1` in its environment ([M0 measurements](#m0-measurements)); the host, not the image, sets it, since the install step needs uv online |
| 2026-11-26 | The session image session | The Specimen host keeps Chromium's sandbox when the kernel allows user namespaces but the container runtime's seccomp profile refuses them, and then fails instead of retrying without it, as it does under AppArmor's restriction. The image sets `SPECIMEN_CHROMIUM_SANDBOX=0`; whether the host should detect this case is Specimen's call |
| 2026-11-26 | The session image session | Better Auth's hosted-fixture contract tests start their runner with only `PATH`, `HOME` and `TMPDIR`, so a `PLAYWRIGHT_BROWSERS_PATH` does not reach it and the browsers must be in the default cache. The image keeps them there |
| 2026-11-26 | The M0 exit session | At the next login or restart of the lane host, check that Colima's LaunchAgent started the virtual machine (`colima list`, `~/Library/Logs/dev.lushly.colima.log`); after `brew upgrade colima`, macOS may ask for consent to the external volume again ([runbook](../../../operations/loam-os-image.md#container-runtime-on-the-macos-lane-host)). Until then a session started from Terminal or an agent app starts it. Checked 2026-11-27: there has been no login or restart since the agent was installed, so it is still open ([M0 measurements on the lane host](#m0-measurements-on-the-lane-host)). Checked again at M0's exit, 2026-11-27 11:32: still none, still open |
| 2026-11-26 | The M0 exit session | The install step reaches `github.com`, `release-assets.githubusercontent.com` and `raw.githubusercontent.com` for CMake's C++ dependencies. M1's `registries` policy lists them, or the image carries those dependencies |
| 2026-11-26 | The M0 exit session | Timing limits fail under the lane host's load: the todo backend's thousand-writes test (2.8 to 3.3 s alone, against 5 s; [#2799](https://github.com/lushly-dev/afd/issues/2799)), the Loam kernel's `P5-A6` test, `violet-data-grid`'s 500 ms budget and Specimen's page deadline ([#2767](https://github.com/lushly-dev/afd/issues/2767)). Each passed alone. M1 decides how much of the host a lane machine gets (open), and whether a step that fails on a limit is repeated once: answered by the owner on 2026-11-28, no repeat ([the M1 plan](m1.plan.md#decided-by-the-owner)) |
| 2026-11-26 | The M0 exit session | M1's host measures disk inside the runtime's virtual machine, or trims after destroying a machine: Colima's data disk does not give space back to the host until `fstrim` |
| 2026-11-26 | The M0 exit session | The warm-start scenarios' fixtures (`warm.json`, `warm-red.json`) give the checkpoint's `build` step (`pnpm verify --all`) a 7200 s timeout, and a cold run took 12716 s on the lane host. M2 sets it from these measurements |
| 2026-11-27 | The crash-core session ([#2898](https://github.com/lushly-dev/afd/issues/2898)) | M1's host starts each machine with a core limit of 0 (`--ulimit core=0`, the runtime's `Ulimits`), as the [runbook's check](../../../operations/loam-os-image.md#check-it-before-use) now does. Colima's containers allow unlimited cores with `core_pattern` at `core`, so any crash in a validation leaves a `core` file in the clone and verify writes no record. The image cannot set it: an entrypoint's `ulimit` does not reach `docker exec` |
| 2026-11-27 | The M1 step 2 session | The host's records share the state directory's disk with the journal, though the proposal's [The record](loam-os.proposal.md#the-record) asks for space reserved apart from it: a full disk fails both. Step 7 decides how `machine-destroy` and the supervisor carry out a stop whose record cannot be written, since stopping is never refused (job 14) ([README, Records](../../../../endpoints/loam-os/README.md#records)). Decided 2026-11-29 by step 7: the stop is carried out before its record is written, `machine-destroy` and `run-stop` finish on a repeat, and the supervisor holds a `run-settle` that did not take and calls it again on each beat until it does ([README, Restart and a journal that is down](../../../../endpoints/loam-os/README.md#restart-and-a-journal-that-is-down)). Space reserved apart from the journal is still not built |
| 2026-12-05 | #4321's session | With the lane's `machine-create` passing no `ttlMinutes`, a machine lives 120 minutes (`ttl_minutes.default`) and the validate step may take six hours, so the lane's warm reuse on `main-moved` now never qualifies: every re-run gets a new machine (the shared cache volume stays). The lane could ask for a life that covers its run, up to `ttl_minutes.max` (480) |
| 2026-12-05 | #4321's session | `machine-destroy` removes a container in one runtime call bounded by `timeout_ms` (5 s by default); a large container's removal outlives it and the destroy fails while the daemon goes on removing (#4321's likely cause). `run-start` no longer starts in such a machine when it is the reaper's, but an operator's destroy that times out leaves the record `ready`; a longer bound for the removal, or a record marked before it, would close that |
| 2026-12-05 | #4321's session, from GPT-6.2 Astra's review | A stop refused because the container is being removed waits up to 8 s under the lifecycle lock, which holds every other lifecycle call meanwhile. Recording the stop as pending and polling for the removal outside the lock, then settling it under the lock once the container is shown gone, would hold nothing; not done in #4321. Since #3409 (2026-12-06) a supervisor's stop of a run still active waits under its machine's step guard alone; `run-stop`'s, `run-start`'s restart of a stopped container, the rebuild's and a supervisor's stop of a run already stopped from outside still wait under the shared lock, so this stays open for those |
| 2026-12-11 | M2 step 1 session ([#4873](https://github.com/lushly-dev/afd/issues/4873)) | Neither the session image nor M1's host points `UV_CACHE_DIR` (or Cargo's download cache, noting `/home/agent/.cargo` also holds image tool binaries) into `/loam/downloads`, so `uv` wheels stayed in the container's writable layer and were missing in warm containers (`check (ci.yml)`, `botcore.yml` and `health.yml` `package_smoke.py` failed under `UV_OFFLINE=1`). Tracked for M2 step 4 ([#4876](https://github.com/lushly-dev/afd/issues/4876)); do not move `PNPM_STORE_DIR` out of `/loam/work` |

## Session log

| Date | Session | What |
| --- | --- | --- |
| 2026-11-21 | The drafting session | Drafted the proposal and its jobs from the owner's decisions, had them walked in two passes and revised. Wrote the owner's three further answers in, added job 18 and had it walked. Two independent reviews and their revision. Corrected the stale statements found on the way |
| 2026-11-22 | Fresh review session | Conducted a fresh end-to-end review against `main` at `39ca857fd` (4 blockers, 5 improvements), addressed GPT-6.2 Astra's review (5 blockers, 2 improvements), and applied 4 polish improvements from the approving read-only review |
| 2026-11-25 | Promotion session | Recorded the owner's 10 remaining decisions (named Loam OS, web-based Loam shell as the far end, lives under `endpoints/` for M0–M4), moved `proposed/agent-os/` to `active/loam-os/`, updated `docs/features/README.md`, and opened Epic [#2595](https://github.com/lushly-dev/afd/issues/2595) and M0 sub-issue [#2596](https://github.com/lushly-dev/afd/issues/2596) |
| 2026-11-26 | Session image session ([#2618](https://github.com/lushly-dev/afd/issues/2618)) | Wrote the session image's container file and the operator runbook, built it for amd64 and arm64 on the Windows machine, ran `pnpm verify --all` on `main` in it five times (twice with no network), fixed the image until it passed, moved it from Ubuntu 24.04 to 26.04 after review, and filed [#2636](https://github.com/lushly-dev/afd/issues/2636), [#2637](https://github.com/lushly-dev/afd/issues/2637) and [#2659](https://github.com/lushly-dev/afd/issues/2659) |
| 2026-11-26 | M0 session | Opened M0's sub-issues ([#2616](https://github.com/lushly-dev/afd/issues/2616), [#2617](https://github.com/lushly-dev/afd/issues/2617), [#2618](https://github.com/lushly-dev/afd/issues/2618)); landed Umbel's seams and D206 to D208 ([#2629](https://github.com/lushly-dev/afd/pull/2629)); built the host unit and ran `host-status` against Docker on the Windows machine; fixed a Windows cross-drive failure in the Loam exit check ([#2626](https://github.com/lushly-dev/afd/pull/2626)); filed [#2623](https://github.com/lushly-dev/afd/issues/2623) |
| 2026-11-26 | M0 exit session on the lane host ([#2596](https://github.com/lushly-dev/afd/issues/2596)) | Installed Colima on the lane host at the owner's word, built the session image there natively for arm64 and pinned it, installed the host with `host-status` and its launchd service, ran `pnpm verify --all` in the image three times (once with no network), re-ran each failing test alone (Umbel's store tests after run 1 only), measured the proxy, disk, checkpoint, journal, Git fetch and clone questions, settled the proposal's "Not verified" list, and filed [#2767](https://github.com/lushly-dev/afd/issues/2767) and [#2799](https://github.com/lushly-dev/afd/issues/2799) |
| 2026-11-27 | M0 exit re-run on the lane host ([#2596](https://github.com/lushly-dev/afd/issues/2596)) | Checked Colima's agent (no login or restart since it was installed, so the login start is still unproven), confirmed `host-status` over MCP with the pinned digest, and ran `pnpm verify --all` in the image three more times. Each run failed one step, and each failing test was re-run alone. Filed [#2855](https://github.com/lushly-dev/afd/issues/2855) and [#2872](https://github.com/lushly-dev/afd/issues/2872). M0 not exited |
| 2026-11-27 | M0 exit session 3 on the lane host ([#2596](https://github.com/lushly-dev/afd/issues/2596)) | Recorded the host's state (still no login or restart since Colima's agent was installed, so its login start is still unproven), confirmed Colima's limits and the pinned image by digest, and ran `pnpm verify --all` on `main` at `f2d827efa` in a fresh container: 171 of 171 steps in 2 h 10 min (run 7). Ran `P4-E9` alone 30 times (30 passed), confirmed `host-status` over the LaunchAgent host with the digest, and filed [#2898](https://github.com/lushly-dev/afd/issues/2898) for the core file that kept verify from writing its record. **M0 exited** |
| 2026-11-27 | Crash-core session ([#2898](https://github.com/lushly-dev/afd/issues/2898), [#2962](https://github.com/lushly-dev/afd/pull/2962)) | Fixed the core file that kept a passing `pnpm verify` in the image from writing its record: Umbel's crash-point children turn off their own core dumps before they abort and run in a temporary working directory. The image is unchanged; the runbook's check adds `--ulimit core=0` and now requires the record. Checked on the Windows machine in a container from the image with cores allowed and `core_pattern` at `core`: `main` left `store-embedded/core`, the fix left the clone clean and its store tests passed (one known lock flake, [#2728](https://github.com/lushly-dev/afd/issues/2728), passed alone). A full `pnpm verify --all` writing its record in the image is not yet run, so #2898 stays open for it (superseded 2026-11-28: run, and the record written, [2026-11-28](#2026-11-28-the-record-written-2898-confirmed-on-the-lane-host)) |
| 2026-11-27 | M1 step 2 session ([#2914](https://github.com/lushly-dev/afd/issues/2914)) | Built the host's records, the extended `Runtime` trait and `CliRuntime`, the `Source` seam and the scenario harness; moved the fake runtime to the test tree; wired `host-status` to Umbel's required journal. Gave the fixture's repository the size scenario 01 expects (`host.json`), and made Umbel's `HostBuilder` show its workspace so the host finds its state before it seals |
| 2026-11-28 | #2898 confirmation session on the lane host ([#2898](https://github.com/lushly-dev/afd/issues/2898)) | Ran the runbook's check three times. Run 1's virtual machine died 2 h 40 min in. Run 2 failed four steps under host load up to 189. Run 3, on `main` at `11ef07b83`, passed 171 of 171 in 2 h 24 min and **wrote its verify record**, leaving no untracked file or core dump. Re-ran run 2's failures alone: three passed alone with the host quieter, and the walk's invariant 15 also failed alone, filed as [#3074](https://github.com/lushly-dev/afd/issues/3074). Closes #2898 ([2026-11-28](#2026-11-28-the-record-written-2898-confirmed-on-the-lane-host)) |
| 2026-11-28 | Walk seed-77 session ([#3074](https://github.com/lushly-dev/afd/issues/3074), [#3086](https://github.com/lushly-dev/afd/pull/3086)) | Found why `test:walk` failed now and then in the session image (seed 77 at step 69, seed 5's reopen floor): a product bug, a view editor's draft lost where the browser has no `moveBefore`, and a racy step in the walk; fixed both ([the Loam session record](../../../../endpoints/loam/docs/sessions/2026-11-28-lush-loam-walk-seed77-3074.md)). Measured on the Windows machine and in a container from `loam-os-session:2898` (amd64), with 4x CPU throttling to stand in for the lane host's pace; the issue's ten full runs on the lane host are not yet run (superseded 2026-11-28: run, ten of ten, [2026-11-28](#2026-11-28-3074-accepted-ten-walks-in-a-row-on-the-lane-host)) |
| 2026-11-28 | #3074 acceptance session on the lane host ([#3074](https://github.com/lushly-dev/afd/issues/3074)) | Ran `pnpm -F @lushly-dev/loam-web test:walk` ten times in a row in a fresh container from the pinned image on `main` at `44c2b141b`: ten of ten passed (914 to 962 s each), seeds 5, 7 and 77 in every run, with host load 1.34 to 14.94 (mean 3.7). No failure to classify or re-run. Closes #3074 ([2026-11-28](#2026-11-28-3074-accepted-ten-walks-in-a-row-on-the-lane-host)) |
| 2026-11-29 | M1 step 7 session ([#2919](https://github.com/lushly-dev/afd/issues/2919)) | Built the host's rebuild after a restart and while the runtime is away (`host-recover`), the reconciling of the journal's unsettled intents, `host.restartedAt`, and the supervisor's held settles; scenario 10 runs in full in the harness. Marked step 9 merged. Filed [#3262](https://github.com/lushly-dev/afd/issues/3262) (Docker and Podman keep no step's exit code, so a real restart loses every run in flight) |
| 2026-11-29 | M1 step 8 session ([#2920](https://github.com/lushly-dev/afd/issues/2920)) | Built the reaper beside the supervisor and `host-prune`, with tests of the reaper's schedule on a moved clock and of the mirror's prune against real `git`; ran scenario 16 in full in the harness; settled #3167's step 8 item by keeping everything of an active machine; recorded `host-prune` as built in the proposal's command table ([M1 step 8](#steps)) |
| 2026-11-29 | Planned batch ([#3247](https://github.com/lushly-dev/afd/issues/3247), [#3240](https://github.com/lushly-dev/afd/issues/3240), [#3212](https://github.com/lushly-dev/afd/issues/3212)) | Added persisted per-machine run index (`by-machine/<id>.json` and `active/<id>.json`) so `machine-inspect`, `machine-get`, `machine-create`, `machine-destroy` and `run-start` read only that machine's runs (#3247); refused concurrent runs on the same repository under differing network host sets with retryable `POLICY_CONFLICT` (#3240); closed the post-lock-check bearer-token window with a same-connection HMAC-SHA256 loopback challenge, returned retryable `TIMEOUT`/`CONNECTION_ERROR` on lost answers for `forward::READ_ONLY` commands, mapped malformed `server.json` paths to `SERVICE_UNAVAILABLE`, and listed `Loam OS CLI` in `spec/error-codes.md` (#3212). Verified on Windows (`cargo test`, `cargo clippy -D warnings`, `cargo fmt --check`) |
| 2026-11-30 | Offline validate session ([#3251](https://github.com/lushly-dev/afd/issues/3251)) | Added PostgreSQL 18 and SoftHSM 2 to the session image, built it on a Linux machine and ran `real_validate` on `main` under `none`: the eight registry-fetching suites pass offline; three load-bound timing tests failed ([M1 measurements](#2026-11-30-validate-under-none-on-a-linux-machine)). Saw one false pass of the validate step, not reproduced ([#3475](https://github.com/lushly-dev/afd/issues/3475)) |
| 2026-11-30 | Offline validate session, the rerun ([#3475](https://github.com/lushly-dev/afd/issues/3475)) | Ran `real_validate` again on #3483's image with #3563: 181 of 183 steps, the three failing tests tracked ([the rerun](#2026-11-30-the-rerun-on-3483s-image)); filed [#3618](https://github.com/lushly-dev/afd/issues/3618) |
| 2026-11-30 | Pass line session ([#3475](https://github.com/lushly-dev/afd/issues/3475)) | At the owner's decision, a step's `passLine`: the host takes an exit of 0 for a pass only when the step printed that line, and `botcore-factory`'s `machine_step_pass_lines` sends `[verify] summary` for AFD's validate; `real_validate` names it too |
| 2026-11-30 | Holds session ([#3675](https://github.com/lushly-dev/afd/issues/3675)) | Made every stop path from #3347's final review hold the run and its machine at the moment the stop is refused, not confirmed or not inspectable, and held a machine whose record names no container rather than releasing it; recorded under [M1 step 8](#steps) |
| 2026-12-02 | Linux lane host session ([#3662](https://github.com/lushly-dev/afd/issues/3662)) | Installed the host from `main` as a systemd user service with its workspace on `/dev-work`, built the session image there (`sha256:6dc0c3ee…`) and confirmed its relay, dependency cache, PostgreSQL and SoftHSM, then ran the runbook's check once inside the `lane` size: 186 of 187 steps in 2 h 15 min, with one violet-service race failing ([#3925](https://github.com/lushly-dev/afd/issues/3925)), so the image was not pinned. Wrote #3662's runbook notes and the Linux lane host's ([2026-12-02](#2026-12-02-the-linux-lane-host)) |
| 2026-12-03 | Linux lane host pin session ([#3662](https://github.com/lushly-dev/afd/issues/3662)) | Ran the image's check again on `main` with #3925's fix: 190 of 191 steps, its eight failing tooling tests a network outage (the port's link dropped) and passing alone. Recorded the port's link drops and the morning's outage. At the owner's one-time exception, ran `real_network`, pinned `sha256:6dc0c3ee…` on the host and passed the relay proof under `none` and `registries` ([2026-12-02](#2026-12-02-the-linux-lane-host)) |
| 2026-12-04 | Lane switch session ([#2925](https://github.com/lushly-dev/afd/issues/2925)) | Restarted the AFD lane onto `main` with #4063, validating in Loam OS machines. Its first machine validation (#4026, 68 min, 8.21 GB peak) failed on a WebRTC test that found no ICE candidates on a machine with only loopback ([#4104](https://github.com/lushly-dev/afd/issues/4104), cause not yet reproduced; superseded 2026-12-04: reproduced, [#4104 reproduced](#2026-12-04-4104-reproduced)). Rolled the lane back to slot validation, its checkout held at `a53ae92` ([2026-12-04](#2026-12-04-the-lanes-first-machine-validation)) |
| 2026-12-04 | #4104 session ([#4104](https://github.com/lushly-dev/afd/issues/4104)) | Reproduced the WebRTC failure on the lane host: a loopback-only namespace, not the proxy. At the owner's decision, changed the test rather than the machines, and checked it in both engines with only `lo` and on Docker's bridge ([#4104 reproduced](#2026-12-04-4104-reproduced)) |
| 2026-12-04 | Exit scenarios session ([#2925](https://github.com/lushly-dev/afd/issues/2925)) | Added `real_exit`, which plays scenarios 01, 03, 04, 08 and 16 from their files against a real runtime; all five passed on a Linux workstation with a small trial image ([the run](#2026-12-04-the-exits-five-scenarios-on-a-real-runtime)). The lane was not touched |
| 2026-12-04 | Pass line run session ([#3475](https://github.com/lushly-dev/afd/issues/3475)) | Recorded the 2026-12-02 `real_validate` run at `main`'s `34d1b0a9d`, with #3673's pass line and #3745's keychain fix: 185 of 186 steps, its one failure a `rail.test.ts` flake under load, filed as #3797 and since fixed by #3871 ([the run](#2026-12-02-the-run-with-a-pass-line)). The pass line was sent and recorded, but validate exited 1, so it did not decide the result |
| 2026-12-05 | Exit on the lane host session ([#2925](https://github.com/lushly-dev/afd/issues/2925)) | Ran `real_exit` once on the lane host on the pinned session image, queued on the host validation lock as its own lane instead of stopping one: all five scenarios passed in 160 s with no change in runtime disk ([the run](#2026-12-05-the-exits-five-scenarios-on-the-lane-host)) |
| 2026-12-05 | Expired machine session ([#4321](https://github.com/lushly-dev/afd/issues/4321), [#4348](https://github.com/lushly-dev/afd/pull/4348)) | Fixed the three gaps behind the lane's `MACHINE_HELD` pause on a passed run's expired machine ([the fault](#2026-12-05-a-passed-runs-expired-machine-paused-the-lane-4321)): `run-start`'s `MACHINE_EXPIRED`, a stop refused for a removal in progress confirmed once the container is gone, and the lane's expiry-aware reuse and recovery. Each new test seen failing on the code before, except the lane's test that a held machine within its time still pauses, which keeps the existing behaviour. GPT-6.2 Astra's review found eight: seven fixed, and one mitigated (the removal wait, under the lifecycle lock, is 8 s, inside a call's deadline, instead of being moved outside the lock; a follow-up below). Fixed: `run-start` reads the clock under the lock, a start whose restart finds the container being removed starts nothing, only the in-progress error line counts as a removal, and the lane keeps an unused machine across refused starts and judges expiry on the clock when it reads the machine. A focused re-check (Opus 5.5, high) found four more, all fixed: the rebuild does not try a stop refused for a removal twice, and leaves a machine whose container went that way broken, not ready, on its run's path too (from a third, focused check of those fixes, which also corrected three comments; its request for a test of a removal that outlasts the wait was declined, an 8 s test for the hold that was already the behaviour) |
| 2026-12-05 | Own-load run session ([#3475](https://github.com/lushly-dev/afd/issues/3475)) | At the owner's decision, with the host's other builds and browser tests paused, ran `real_validate` at `main`'s `0d17466b7`: 192 of 194 steps; `check (ci.yml)` failed on griffe fetched at test time ([#4351](https://github.com/lushly-dev/afd/issues/4351), its fix open as [#4354](https://github.com/lushly-dev/afd/pull/4354)) and umbel.yml on [#4109](https://github.com/lushly-dev/afd/issues/4109)'s deadline, under validate's own load ([the run](#2026-12-05-the-run-with-only-its-own-load)). The pass line again did not decide the result |
| 2026-12-05 | M1 follow-ups session ([#2595](https://github.com/lushly-dev/afd/issues/2595)) | Found #2925 held by the live step 13 session and left it there. At the owner's decision, planned [#3262](https://github.com/lushly-dev/afd/issues/3262) and [#3409](https://github.com/lushly-dev/afd/issues/3409) for M2 (their blockers, steps 7 and 8, had merged) and split [#3167](https://github.com/lushly-dev/afd/issues/3167): its step 8 item was settled by step 8, its `run-wait`, doctor and `fault: host` items went to [#4276](https://github.com/lushly-dev/afd/issues/4276) for M2, and its remote-source items to [#4277](https://github.com/lushly-dev/afd/issues/4277) for M3. The labels, issues and comments went through the lane host's foreman route, whose running gateway does not yet serve `issue-state` (on `main` since #4091), so #3167 is still open |
| 2026-12-06 | Pass line decides session ([#3475](https://github.com/lushly-dev/afd/issues/3475)) | At the owner's decision, after #4344 and #4354 merged, ran `real_validate` at `main`'s `b7322dce8`: 197 of 197 steps passed under `none`, its first pass, with the pass line read before the exit of 0 counted ([the run](#2026-12-06-real_validate-passes-its-pass-line-read)) |
| 2026-12-06 | Step 13 session ([#2925](https://github.com/lushly-dev/afd/issues/2925)) | Planted the credential probe and the Linux-only failure ([#4310](https://github.com/lushly-dev/afd/issues/4310)) after four review passes, and filed [#4321](https://github.com/lushly-dev/afd/issues/4321) from the fleet run. The probe passed in a machine three times, and the lane pushed it with no hook run; #4310 failed in the lane's machine and in the cell's own, which it destroyed. Wrote step 13's report from the lane's records of runs 10 to 13 (read on the lane host by the epic session) and proposed G4's amendment; filed [#4447](https://github.com/lushly-dev/afd/issues/4447) from its `host-status`. Not done: disk at baseline on an idle lane, and the owner's acceptance of G4's amendment |
| 2026-12-06 | Slow restart session ([#3409](https://github.com/lushly-dev/afd/issues/3409), [#4467](https://github.com/lushly-dev/afd/pull/4467)) | Gave each machine a step guard (`Supervision::step_guard`) for its restarts and step starts, taken before the shared lifecycle lock, never after it; posted the approach on the issue. A new test holds one machine's restart between its steps while another machine's run starts, runs and passes; it fails on `main`. From GPT-6.2 Astra's review, a run stopped from outside has left the active index, so the supervisor's restarts of it keep the shared lock, and `run-start` takes the guard too; two tests cover those starts. `cargo test`, `cargo clippy -D warnings` and `cargo fmt` pass in `endpoints/loam-os` on Linux. `run-stop`'s own restart, `run-start`'s and the rebuild's still run under the shared lock (the #4321 follow-up above) |
| 2026-12-06 | Kept exit codes session ([#3262](https://github.com/lushly-dev/afd/issues/3262)) | Posted the approach (a root step wrapper in the image, codes in a root-only directory of the container's layer, `SETUID` and `SETGID` kept, the step's environment passed as arguments so no `NODE_OPTIONS` reaches root's Node) and built it: `image/step.mjs`, `CliRuntime` running steps through it only where the image's label and both capabilities show, and `kept_exits` reading the run's file with `cp`. `real_kept_exits` passed on Docker 29.10.1 on Linux against a small trial image with the wrapper. Three review passes (GPT-6.2 Astra high, Opus 5.5 high twice) led to: Docker only, with the two capabilities only for an image with the label (Podman is [#4468](https://github.com/lushly-dev/afd/issues/4468)); the wrapper refusing a root user, keeping no code in a step's last 10 s or past its timeout, starting in `/` and changing into the step's directory as the step's user. Left for the owner: rebuilding and re-pinning the session image on the lane host, and the Windows run. Taking up a step that was still running is [#4464](https://github.com/lushly-dev/afd/issues/4464) |
| 2026-12-07 | M1 exit closeout session ([#2925](https://github.com/lushly-dev/afd/issues/2925)) | Recorded the owner's 2026-12-06 acceptance of the Factory Gateway G4 amendment from [#4450](https://github.com/lushly-dev/afd/pull/4450) across `factory-gateway.proposal.md`, `factory-gateway/STATUS.md` and `loam-os/STATUS.md`; took the idle-lane disk reading on Ghostwheel at 2026-12-07 03:25Z once `machines.active` reached `0` (`host-status` clean at `usedGb: 40.47` = `6.27 GB` images + `34.2 GB` build cache, `unlisted: 0/0`, `0` containers, only the repository cache volume at `0 B`, `/dev-work/loam-os` `3.4 GB`); recorded **M1 exited** while keeping [#4447](https://github.com/lushly-dev/afd/issues/4447) open for active containers |
| 2026-12-07 | Platform bug sweep ([#4529](https://github.com/lushly-dev/afd/issues/4529), [#4523](https://github.com/lushly-dev/afd/issues/4523), [#4521](https://github.com/lushly-dev/afd/issues/4521)) | Found the `loam-os` binary's stack overflow on Windows at its source: `main` and `serve` awaited the server's futures inline, so a debug build held some 900 KiB of frames on the main thread (`objdump` of `sub ..., %rsp`; `ulimit -s` on Linux overflowed `call` at 1 MiB). Boxed them, as Umbel's binaries already do: `call` and `serve` now run in 384 KiB, and a Unix test holds both to 512 KiB. Added the `Loam OS host (Windows)` job to `umbel.yml` (clippy and the binary's serve-and-call test, on every run that reaches the host); not yet run hosted when written. `step_wrapper`'s missing-program check now expects 127 on Linux only, as macOS's `/bin/sh` exits 126 |
| 2026-12-07 | Loam OS M2 #4276 session ([#4276](https://github.com/lushly-dev/afd/issues/4276)) | Read the code behind the approach and posted a correction before building. There is no `loam-os doctor`. `mcp.first_class_tools` and `limits.compiled_calls` are Umbel's settings, which Loam OS's configuration check cannot read. Umbel's `plugins.first_class` already warns, so that item became a pinning test. The compiled-calls item became a bounded wait, the issue's first option, rather than a doctor check. GPT-6.2 Astra's review then showed that the approach's decision, a pass the lane accepts, cannot be built. Loam OS copies no verify record after an unconfirmed stop, so the lane cannot push the pass; `run-get` never showed `stopUnconfirmed`; and Loam OS gives one machine per branch, so a rerun meets the held machine. Posted a second correction, and the lane now validates such a pass again as a host fault. This reverses the approach's decision, on evidence, for the owner to see. Also added `machineId` and `machineRun` to the lane's event view, so `ejected` events show the `machineRun` the run-fleet runbook already names. The PR and its gates are recorded on the PR |
| 2026-12-07 | Taken-up steps session ([#4464](https://github.com/lushly-dev/afd/issues/4464), [#4468](https://github.com/lushly-dev/afd/issues/4468)) | Built taking up a step still running at a restart: the step wrapper keeps the step's output in the machine (written there first, the host's copy paused above 1 MiB and dropped after 30 s without progress, so a host that stops reading never holds the step), finds its own process in `/proc` for `--alive` and follows the output to the wrapper's end for `--wait`; the relay can listen on a named port; `host-recover` hands such a run back (`resumed`) and the supervisor rebuilds its log, reopens the relay and follows the step before running the rest. Checked with `cargo test`, clippy and fmt in `endpoints/loam-os`, and `real_resumed_step` and `real_kept_exits` on Docker 29.10.1 against a trial image. [#4468](https://github.com/lushly-dev/afd/issues/4468) was not started: this machine has no Podman and installing it needs the owner's sudo |
| 2026-12-07 | Windows suite session | Widened the `Loam OS host (Windows)` job from the one serve-and-call test to loam-os's whole suite, as the Linux job runs it, once [#4530](https://github.com/lushly-dev/afd/pull/4530)'s `password_file` fix had merged. Its Unix-only tests (`step_wrapper`, the stack bound) are compiled out there |
| 2026-12-10 | M2 plan session ([#2595](https://github.com/lushly-dev/afd/issues/2595)) | Checked that M1's deferred follow-ups are done: [#3262](https://github.com/lushly-dev/afd/issues/3262) closed by [#4469](https://github.com/lushly-dev/afd/pull/4469) ([#4610](https://github.com/lushly-dev/afd/pull/4610) built [#4464](https://github.com/lushly-dev/afd/issues/4464), taking up a running step, on it), [#3409](https://github.com/lushly-dev/afd/issues/3409) by [#4467](https://github.com/lushly-dev/afd/pull/4467) and [#4276](https://github.com/lushly-dev/afd/issues/4276) by [#4565](https://github.com/lushly-dev/afd/pull/4565). Wrote [the M2 plan](m2.plan.md) for warm starts in 7 steps and filed them as sub-issues of the epic, [#4873](https://github.com/lushly-dev/afd/issues/4873) to [#4879](https://github.com/lushly-dev/afd/issues/4879), through the lane host's foreman route. The plan asks the owner two questions |
| 2026-12-11 | Session image re-pin session ([#3262](https://github.com/lushly-dev/afd/issues/3262), [#4464](https://github.com/lushly-dev/afd/issues/4464)) | Rebuilt `loam-os-session:c00ee7b` from `origin/main` (`c00ee7b42`, `5.4 GB`, 4 s cached build, digest `sha256:1edc3794…`) on Ghostwheel during an idle-lane pause; passed `real_network` (25.69 s), `real_kept_exits` (1.03 s), and the runbook `lane`-size `pnpm verify --all --keep-going` check (205/205 steps, 0 failed, 11,280 s, verify pass recorded for `c00ee7b42`); pinned the new digest in `umbel.toml`, restarted `loam-os` after foreman confirmation, verified `host-status` healthy, and handed back to the foreman to resume the lane |
| 2026-12-11 | M2 step 1 session ([#4873](https://github.com/lushly-dev/afd/issues/4873)) | Finished the Ghostwheel checkpoint measurements started by the prior #4873 session (on prior pinned image `sha256:6dc0c3ee…`): analysed `m2m-b3` one-merge-ahead (`eca549e3a`, 198/205 passed, 9,781 s under load 61.33, 18.72 GB / 17.43 GiB unshared), verified `ck.digest` unchanged after `b3`, ran live checkpoint-removal tests for overlay (unsafe: `ENOENT` and failed restart) and reflink (safe: 6.93 s, `m2m-b3` intact and restartable), confirmed XFS reflink copy for M2 steps 2–4, recorded all findings (including #4900, multi-tool `install.sh` vs `checkpointSteps`, `UV_CACHE_DIR` in `/loam/downloads`, `docker system df` overcounting, re-pin overlap caveat on the 16.1% saving, and `FIEMAP_EXTENT_SHARED` limits) in `STATUS.md` and `m2.plan.md`; Ghostwheel `m2m-*` and `/dev-work/m2-measure` cleanup pending until after the PR |
| 2026-12-12 | M2 step 2 session ([#4874](https://github.com/lushly-dev/afd/issues/4874)) | Implemented M2 step 2: full `checkpoint_steps` and `[checkpoints]` (`keep`, optional `path`) config/schema/doctor checks, raised `host.json` `maxTimeoutSeconds` and warm fixtures' `build` timeout to `18,000 s` with `build` under `registries` (matching `examples/umbel.toml` and owner's 2026-12-10 decision), added `CheckpointRecord` storage in `FileRecords`/`MemoryRecords`, added `Runtime` XFS reflink checkpoint operations on `CliRuntime` (Docker only; Podman refuses as unsupported) and `FakeRuntime`, implemented droppable `checkpoint-list` with `current`/`stale` classification, accounted for checkpoint volumes in `host-status`/`host-prune`, and wired `warm`/`warm-red` fixtures into the scenario harness (scenario 13's `checkpoint-list` step passes alone) |
| 2026-12-14 | M2 step 3 session ([#4875](https://github.com/lushly-dev/afd/issues/4875)) | Implemented M2 step 3 (`checkpoint-create`): pinned the full refusal table (`NOT_FOUND`, `RUN_ACTIVE`, `NOT_ON_BASE`, `RUN_NOT_PASSED`, `RUN_NOT_CONFIGURED`, `MACHINE_NOT_READY` including broken/destroyed/missing-container/non-cold `from`/shared mount, `MACHINE_HELD`, `CHECKPOINT_IN_PROGRESS`, `CHECKPOINTS_UNSUPPORTED` naming `podman`, `REPOSITORY_NOT_ALLOWED`, `RUNTIME_UNAVAILABLE`, `RECORDS_UNREADABLE`/`RECORDS_UNWRITABLE`, `JOURNAL_UNAVAILABLE`), recorded host-read `base_branch_head` on `RunRecord` at `run-start`, added `Runtime::halt` / `halt_owned` to stop without restarting before copy, implemented machine reservation (`MachineRecord.checkpointing`) across copy with rollback on copy failure and discard on `machine-destroy --force`, wired `JournalPolicy::Required` (`keep = []`) and `host-recover` restart cleanup for interrupted `Creating` records/reservations/unsettled intents, kept real shared-mount machines refused, and advanced M2 scenarios 12 and 13 to their first two steps using fake machines |
| 2026-12-20 | Session image with `ss` ([#5443](https://github.com/lushly-dev/afd/issues/5443)) | Built and checked the image from `88ef34fdb` on Ghostwheel and recorded it [above](#2026-12-20-the-image-with-ss-built-and-checked-not-yet-deployed-5443), then [deployed it](#2026-12-20-the-image-with-ss-deployed-on-the-lane-host-5443) |
