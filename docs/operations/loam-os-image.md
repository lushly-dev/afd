# Loam OS session image: operator runbook

The Loam OS host runs each validation in a machine started from a session image: a container
image with the toolchains `main` pins, built from
[`endpoints/loam-os/image/Containerfile`](../../endpoints/loam-os/image/Containerfile) and named
in the host's configuration by digest, never by tag. This runbook is the operator's: building the
image, pinning it, checking it before use, moving to a new one, and installing the host as a
service. For day-to-day host operation, factory lane configuration, cell reproduction runs and
incident recovery, see the [Loam OS host runbook](loam-os.md). The design is the proposal's [Images](../features/active/loam-os/loam-os.proposal.md#images)
and [M0](../features/active/loam-os/loam-os.proposal.md#m0-stand-it-up); progress and
measurements are in the [STATUS](../features/active/loam-os/STATUS.md).

In M0 and M1 images are built by hand and pinned by digest (the owner's decision of 2026-11-25).
Nothing builds or publishes one automatically.

## What you need

- A container runtime with BuildKit: Docker Desktop, Colima or Docker Engine with
  `docker buildx`. On macOS and Windows it runs the machines in a Linux virtual machine. The lane
  host's is Docker Engine on Linux, since 2026-12-02
  ([Container runtime on the Linux lane host](#container-runtime-on-the-linux-lane-host)); the
  macOS lane host before it ran Colima
  ([Container runtime on the macOS lane host](#container-runtime-on-the-macos-lane-host)).
- About 10 GB free for the build and its cache. The image is about 5.4 GB unpacked (1.4 GB of
  compressed layers).
- About 70 GB more for each check below: one `pnpm verify --all` leaves its dependencies, build
  output and caches in the container (53 to 67 GB on 2026-11-26).
- A checkout of `main`, fresh (`git fetch origin main`, then build from `origin/main`'s tree).

### Container runtime on the Linux lane host

The lane host since 2026-12-02 is a Linux computer (Ubuntu 24.04, x86-64, 32 threads, 60 GB of
memory) with Docker Engine on the computer itself, so no virtual machine sits between the host
and its machines. It also carries AFD's factory lane, so its Loam OS sizes are small for now
(the [STATUS](../features/active/loam-os/STATUS.md#2026-12-02-the-linux-lane-host)).

- **What:** Docker Engine 29.10.1 from Docker's packages, rootful, run by systemd's
  `docker.service`, with buildx 0.39.1 (BuildKit 0.35.1). Docker 29 uses the containerd image
  store on a new install (`docker info` lists `driver-type io.containerd.snapshotter.v1`), so
  `--load` keeps the image index and its digest resolves locally; there is nothing to turn on.
- **Where its disk is:** the scratch drive, `/dev-work` (XFS with `ftype=1`, which overlay
  needs), never the OS drive. Two settings, both needing `sudo` and a restart of `containerd`
  and `docker`: `"data-root": "/dev-work/docker"` in `/etc/docker/daemon.json`, and
  `root = "/dev-work/containerd"` in `/etc/containerd/config.toml`. Docker's `data-root` alone is
  not enough: with the containerd store, every image's content and snapshots are under
  containerd's root, `/var/lib/containerd` by default. Both were moved on 2026-12-02 while they
  held nothing; `docker info --format '{{.DockerRootDir}}'` prints `/dev-work/docker` since.
  The first build after that restart failed in under a second on a name lookup
  (`lookup ghcr.io on 127.0.0.53:53: server misbehaving`); it worked on retry, 13 s later. The
  setup session had just run `ethtool -G eno1`, which resets the port's link.
- **Who reaches it:** the operator's account is in the `docker` group, which is root's equal
  ([below](#install-the-host-as-a-service)). A process keeps the groups it started with, so a
  shell opened before the account joined the group is refused the socket
  (`permission denied while trying to connect to the docker API`); run Docker through
  `sg docker -c '…'` there. The same holds for the account's systemd user manager, and so for a
  `systemctl --user` service: until the manager restarts (a restart of the computer does it),
  the host's unit cannot reach the runtime. `grep Groups /proc/<pid>/status` of the unit's main
  process lists the group's id once it can.
- **Its network:** one wired port, an Intel I226-V (`igc`) at 2.5 Gb/s. On 2026-12-03 it lost
  its link eight times in four minutes, which failed check run 2's downloads, and later left the
  PCIe bus (`eno1: PCIe link lost, device now detached`) until the host was restarted
  ([STATUS](../features/active/loam-os/STATUS.md#2026-12-02-the-linux-lane-host)). Since then
  the kernel runs with `pcie_aspm=off` and the port's Energy-Efficient Ethernet is off. Before a
  check, and after one fails on a download, read the port's history:
  `journalctl -k -b all | grep -E 'eno1: (NIC Link is|PCIe link lost)'` (every boot, since an
  outage can end in a restart).
- **Tools on `PATH`:** `cargo`, `node` and `pnpm` come from the account's shell profile
  (`~/.cargo/bin`, and fnm's Node), so only a process that inherits that `PATH` finds them; a
  systemd service, or a shell started with a clean environment, does not. Name them by full
  path there (`~/.cargo/bin/cargo`), or run them through `bash -lc '…'`.

### Container runtime on the macOS lane host

The lane host until 2026-12-02 (the always-on Mac, a Mac mini M4 with 10 cores and 24 GB) runs
Colima, installed on 2026-11-26:

- **What:** `brew install colima docker docker-buildx` (Colima 0.10.3 on Lima 2.3.0, the Docker
  29.10.1 client, buildx 0.39.1). The engine in the virtual machine is Docker 29.5.2 (linux/arm64)
  with the containerd image store, so `--load` keeps the image index and its digest. `buildx` is
  registered with `"cliPluginsExtraDirs": ["/opt/homebrew/lib/docker/cli-plugins"]` in
  `~/.docker/config.json`.
- **Where its disk is:** `export COLIMA_HOME=/Volumes/Dev/colima` (in `~/.zprofile`; a shell that
  does not read it, such as an agent's tool shell, needs the same `export`), on the
  external Dev volume, never the internal disk, which has about 35 GB free. The virtual machine's
  20 GB boot disk is `$COLIMA_HOME/_lima/colima/disk` and its 200 GB data disk, which holds
  `/var/lib/docker` and every image, container and volume, is
  `$COLIMA_HOME/_lima/_disks/colima/datadisk`. Both are sparse: they take on the volume only what
  has been written. Only Colima's download cache of the base system image (about 320 MB) is on
  the internal disk, in `~/Library/Caches/colima`.
- **Limits:** 6 processors, 16 GB of memory and 200 GB of disk, which leaves the lanes four
  processors and 8 GB. It was started once with
  `colima start --vm-type vz --vz-rosetta --arch aarch64 --cpu 6 --memory 16 --disk 200 --mount-type virtiofs`,
  and Colima keeps those settings in `$COLIMA_HOME/default/colima.yaml`, so a plain
  `colima start` uses them again. Change them with `colima stop`, then
  `colima start --cpu <n> --memory <gb>` (the disk can grow but not shrink). Rosetta is not
  installed on that Mac, so `--vz-rosetta` does nothing: each `colima start` prints
  `Unable to enable Rosetta`, and amd64 binaries run under QEMU's `binfmt_misc` handler
  (`qemu-x86_64`). Nothing in the image needs them (checked 2026-11-29).
- **Start and stop:** in a shell with `COLIMA_HOME` set, `colima start`, `colima stop` and
  `colima status`. `colima start` on a running machine prints `already running, ignoring` and
  starts nothing. `docker context ls` shows the `colima` context as current.
- **At login:** the LaunchAgent `~/Library/LaunchAgents/dev.lushly.colima.plist` runs
  `/opt/homebrew/bin/colima start` with `COLIMA_HOME=/Volumes/Dev/colima` and a `PATH` with
  `/opt/homebrew/bin`, at load (`RunAtLoad`) and again whenever a volume mounts (`StartOnMount`),
  so a Dev volume that mounts after login still starts it. It is not `brew services`, which would
  not pass `COLIMA_HOME`. If the volume is not mounted, `colima start` should fail, since it cannot
  create `/Volumes/Dev` in the root-owned `/Volumes`, so no machine lands on the internal disk;
  that case has not been tried. Its log is
  `~/Library/Logs/dev.lushly.colima.log`; load it with
  `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.lushly.colima.plist`.
- **macOS privacy:** a process launchd starts needs macOS's consent to read the external volume.
  On 2026-11-26 a shell under launchd got `Operation not permitted` listing `/Volumes/Dev`, and the
  agent's first `colima start` waited with no output for about nine minutes, most likely for that
  consent, given at the screen (System Settings → Privacy & Security → Files & Folders lists what
  has it), and then found the machine already running. Every run after that worked, and with the
  virtual machine stopped, `launchctl kickstart gui/$(id -u)/dev.lushly.colima` started it within
  25 s. macOS ties the
  consent to the binary, so after `brew upgrade colima` it may ask again: check the agent's log,
  and answer the prompt or allow `colima` there.

## Build it

Build from `main`, from the image's folder as the context; the container file copies only the
relay (`relay.mjs`) from that folder, and nothing else from the repository.

```sh
git switch --detach origin/main
docker buildx build \
  --platform linux/amd64 \
  --load \
  --tag loam-os-session:$(git rev-parse --short HEAD) \
  --file endpoints/loam-os/image/Containerfile \
  endpoints/loam-os/image
```

Use `--platform linux/arm64` on an Apple silicon lane host. To build both and keep them as one
multi-architecture image, push to a registry instead of loading:
`--platform linux/amd64,linux/arm64 --push --tag <registry>/loam-os-session:<sha>`. An arm64 build
on an x86-64 machine runs under emulation and is much slower; build on the host that will run it.

The build fails, rather than drifting, when a pinned download no longer matches its sum. A pin
in the container file that no longer matches the repository (a `rust-toolchain.toml`,
`.nvmrc`, `packageManager` or Playwright change on `main`) does not fail the build; it fails the
check below, which is why the check is required.

## Pin it by digest

The host's configuration names the image by digest. Read it after the build:

```sh
docker images --digests loam-os-session
# or, for one tag:
docker image inspect loam-os-session:<sha> --format '{{.Id}}'
```

Each prints the digest with its prefix, `sha256:<hex>`, which is what goes after the `@` in
`loam-os-session@sha256:<hex>`. With Docker's containerd image store (Docker Desktop's
default), `--load` keeps the image index, and the `DIGEST` column and `.Id` are that index's
digest, which resolves locally. Docker Engine on Linux without the containerd store shows no
`DIGEST` after `--load`, and its `.Id` is the configuration's digest, which does not resolve as
`name@sha256:<hex>`: there, turn the containerd store on or push to a registry. With a registry,
read the pushed digest with `docker buildx imagetools inspect <registry>/loam-os-session:<sha>`
(`Digest:`), and refer to the image as `<registry>/loam-os-session@sha256:<hex>`.

Record the digest, the `main` commit it was built from, the build time and the image size in
the [STATUS](../features/active/loam-os/STATUS.md) before any lane uses it.

## Check it before use

An image is used only after `pnpm verify --all` on `main` passes in a container started from it.
Plain `pnpm verify` is not enough: on `main` nothing differs from `main`, so it selects no suite.

Run it from a clean clone inside the container, never with the host's checkout or
`node_modules` mounted (they hold the host system's native binaries):

```sh
sha=$(git rev-parse origin/main)
docker run --name loam-os-check --init --shm-size=2g --ulimit core=0 \
  loam-os-session@sha256:<hex> bash -c "
  git clone https://github.com/lushly-dev/afd.git ~/afd && cd ~/afd &&
  git checkout --detach $sha &&
  pnpm install --frozen-lockfile &&
  pnpm verify --all --keep-going"
```

- `--shm-size=2g`: Chromium needs more shared memory than Docker's 64 MB default.
- `--ulimit core=0`: no process in the container writes a core dump. Under Colima on the lane
  host a container's core limit is unlimited and the kernel's `core_pattern` is `core`, so a
  crash writes a `core` file into its working directory (Docker Desktop on the Windows machine
  sets the limit to 0 and pipes dumps away). A file left in the clone keeps `pnpm verify` from
  writing its record. The image cannot set this: the limit is the runtime's, and an entrypoint's
  `ulimit` would not reach `docker exec`. Umbel's crash-point tests turn off their own dumps since
  [#2898](https://github.com/lushly-dev/afd/issues/2898); the flag covers a crash nobody planned.
  M1's host is to start its machines with the same limit (a follow-up in the Loam OS STATUS).
- `--keep-going` runs every suite and prints a summary with each step's time, so one failure
  does not hide the rest.
- The container needs the network for the clone and the install, and for the first build of
  Rust and Python dependencies; the C++ build's are in the image (`AFD_DEPENDENCY_CACHE`). What a
  second run without it needs (`UV_OFFLINE=1`) is in the STATUS's M0 measurements.
- On the lane host, add the `lane` size's limits as the host sets them on a lane machine:
  `--cpus <cpus> --memory <memory_gb>g --memory-swap <memory_gb>g`, the swap equal to the memory
  so the check has none, as a machine has none. Without `--memory-swap`, Docker lets a container
  with `--memory` use as much swap again. The container's peak is `memory.peak` in its cgroup
  (`/sys/fs/cgroup/system.slice/docker-<id>.scope/` under systemd and cgroup v2), and
  `memory.events` counts `oom_kill`; read both while it runs, since the cgroup goes when it
  stops.
- Pass anything else on standard input (`docker run -i … bash -s < script.sh`), not with a bind
  mount: Colima shares only the home folder with its virtual machine, so a path on another
  volume, such as `/Volumes/Dev`, mounts as an empty folder. Leave out `-d`: a detached
  container's standard input is empty, and `bash -s` waits for it forever.
- `docker run` passes the signals its client can catch to the container (`--sig-proxy`, on by
  default), so a shell or tool that stops the client after a time limit with `SIGTERM` or
  `SIGINT` stops the check with it; a client killed with `SIGKILL` passes nothing on and leaves
  the container running. Where the check can outlast such a limit (an agent's tool shell allows
  two hours), start the client from a wrapper script under `setsid nohup … &`, with its output
  in a file. The file exists from the start, so have the wrapper write `docker run`'s exit status
  and then a marker file once the client returns, and wait for the marker, not the output.

The check passes when the summary has no `FAIL` and verify ends with
`[verify] recorded the pass for <sha>`; `no record for pre-push: the checkout changed while
verify ran` means a step left a file in the clone (`git status --porcelain` names it). Record
its duration and per-suite result. A suite that fails only in this image and not on CI's Linux
runners is the image's to fix; a suite that fails because of a real bug on Linux is filed as an
issue under the Loam OS epic ([#2595](https://github.com/lushly-dev/afd/issues/2595)), and the
image waits for its fix.

Remove the container afterwards: `docker rm loam-os-check`.

### Check the network through the host

The host gives a machine no network of its own and carries each step's connections through the
image's relay to its proxy (the unit's README, [Network](../../endpoints/loam-os/README.md#network)).
An image without the relay, older than M1 step 6, gives every step a host fault ("no network
through the host's proxy"). Check a new image with the unit's real-runtime tests, from
`endpoints/loam-os`, naming it by digest:

```sh
LOAM_OS_TRIAL_IMAGE=loam-os-session@sha256:<hex> \
  cargo test --test it real_network -- --ignored --nocapture
```

It passes in about a minute: every way around the proxy fails (an address, another port, IPv6,
a name lookup, stopping or changing the relay), the proxy refuses and counts an address, another
port and plain HTTP, reaches `registry.npmjs.org`, and refuses everything under `none`.

### Check the step wrapper

Since [#3262](https://github.com/lushly-dev/afd/issues/3262) the image carries the step wrapper
(`/usr/local/lib/loam-os/step.mjs`) and the label `dev.lushly.loam-os.step-exits`, and the host
keeps each step's exit code in the machine through it, so a run in flight when the host restarts
is settled (`recovered`) rather than `lost`. An image without the label runs its steps as before
and keeps no codes. A machine made before the move keeps the old container until its next run
replaces it. Check a new image the same way:

```sh
LOAM_OS_TRIAL_IMAGE=loam-os-session@sha256:<hex> \
  cargo test --test it real_kept_exits -- --ignored --nocapture
```

It passed in seconds on Docker 29.10.1 on Linux against a small trial image with the wrapper, a
0750 home and the image's `WORKDIR` (2026-12-06), and has not yet run against a rebuilt session
image: run it on the new image before pinning it. A step runs as the image's user with its own variables and no
effective capability, its attempts to write a code for itself and for a later step, to kill the
wrapper and to become root are refused, and the codes are read back after a stop from outside and
from a stopped container. Podman keeps no codes: the host gives a machine no capability there.

`real_exit`, run the same way, plays the five scenarios M1's exit names (01, 03, 04, 08 and 16) on
a disposable repository. It takes about four minutes and 60 GB of free disk. Run it while nothing
else uses the runtime: scenario 16 depends on the runtime's whole disk use holding still to within
3 GB. It makes its own workspaces, so it never touches the running host's machines. It
prints each workspace's id and removes what carries it, also when a scenario fails; after a run that
was killed, remove the containers, then the volumes, that
`docker ps --all --filter label=dev.lushly.loam-os.host=<id>` and
`docker volume ls --filter label=dev.lushly.loam-os.host=<id>` list for the ids it printed.

To measure whether the install step alone fetches what validation needs, run `real_validate`
beside it: a cold install under `registries`, then `pnpm verify --all --keep-going` under `none`
with `UV_OFFLINE=1`, of a commit from a checkout on this computer. It takes as long as a full
verify, so start it detached and keep its log:

```sh
LOAM_OS_TRIAL_IMAGE=loam-os-session@sha256:<hex> LOAM_OS_VALIDATE_SOURCE=<checkout> \
  LOAM_OS_VALIDATE_HEAD=<commit> LOAM_OS_VALIDATE_LOG=<file> \
  cargo test --test it real_validate -- --ignored --nocapture
```

## Move to a new image

A branch cannot bring its own toolchain: the image carries what `main` pins. When `main` is to
move a pin (a new Node major, a Rust channel, a Playwright version):

1. Change the container file so the image carries the old and the new version side by side:
   - Rust: a second `rustup toolchain install <new> --profile minimal -c clippy -c rustfmt -t
     wasm32-wasip2`; each `rust-toolchain.toml` then selects its own.
   - Playwright: install the new version's browsers into the same default cache,
     `~/.cache/ms-playwright`, with `PLAYWRIGHT_SKIP_BROWSER_GC=1` so the install does not
     delete the old version's. Never a custom `PLAYWRIGHT_BROWSERS_PATH`: the hosted-fixture
     runner does not inherit it.
   - Node: a second Node in its own prefix (`/opt/node-<major>`). Nothing in the image reads
     `.nvmrc`, so the step that validates a branch on the new major puts that prefix's `bin`
     first on `PATH`; until the host can choose by the branch's `.nvmrc`, the image's default
     stays `main`'s.
2. Build it, pin its digest, and run the check above on `main` as it is.
3. Point the host's configuration at the new digest. The old image stays pinned until no machine
   uses it.
4. Merge the pin change on `main`. The branch that changes it is validated in the image that
   carries both versions.
5. Once `main` no longer names the old version, drop it from the container file, build, check
   and pin again.

The lane checks a branch's pins against the versions `host-status` lists (`images[].toolchain`)
and ejects a branch the image cannot serve, as it does for `node-missing` today (M1).

## Install the host as a service

The host is the `loam-os` binary ([`endpoints/loam-os`](../../endpoints/loam-os/README.md)):
Umbel's command line with the `loamos` plugin compiled in. It serves MCP over HTTP on loopback, on
port 7420 here so it does not take Umbel's default 7410 from an Umbel server on the same computer.
Callers present the bearer token Umbel keeps in the workspace's state (`state/keys/http.token`,
mode 0600). Since M1 step 10 the command line sends each call to the running host, found through
`state/loamos/server.json`, which the host writes once it listens; with no host running, a call
is refused with `SERVICE_UNAVAILABLE`, and its suggestion names the commands below that start
one. `workspace-doctor`, `help` and
`docs` still run in the caller's own process ([One host, many callers](../../endpoints/loam-os/README.md#one-host-many-callers)).

Run it as an ordinary account that can reach the container runtime, never as root, and never with
the runtime's socket mounted into a machine. That account is only as unprivileged as the runtime
lets it be: on Linux, membership of the `docker` group for rootful Docker is equivalent to root, so
use rootless Podman or rootless Docker where the boundary matters. On macOS, Docker Desktop's
runtime, and Colima's, runs in its own virtual machine.

The macOS agent below ran on the lane host on 2026-11-26: launchd kept it up, it answered
`host-status` over MCP on `127.0.0.1:7420` with the runtime reachable, refused a call without the
token with HTTP 401, and `loam-os call` still worked beside it. The systemd unit below ran on the
Linux lane host on 2026-12-02, with the same results
([STATUS](../features/active/loam-os/STATUS.md#2026-12-02-the-linux-lane-host)). Record each first
install's result in the [Loam OS status](../features/active/loam-os/STATUS.md).

### Build and configure

Install from the unit's own folder, so rustup reads its `rust-toolchain.toml`. From the
repository's root, `cargo install --path endpoints/loam-os` takes the default toolchain, which
may be older than the 1.97 the crates require, and fails.

```sh
cd endpoints/loam-os
cargo install --path . --locked --root ~/.local   # installs ~/.local/bin/loam-os
mkdir -p ~/loam-os && cp examples/umbel.toml ~/loam-os/umbel.toml
```

In `~/loam-os/umbel.toml`, set the image's `reference` to the digest pinned above, each repository's
`source`, the sizes, the policies and `capacity`. Under `[plugins.loamos.config.runtime]`, set
`kind = "podman"` on a Podman host (the default is `docker`), and set `command` to the runtime's
absolute path so the service does not depend on its `PATH` (Docker Desktop's per-user install puts
it in `~/.docker/bin`; Homebrew's, which Colima uses, in `/opt/homebrew/bin`). Keep the workspace
on the internal disk, as `~/loam-os` is: a job launchd starts cannot read an external volume until
macOS has its consent for that binary (see [Container runtime on the macOS lane host](#container-runtime-on-the-macos-lane-host)). The Docker
client reaches Colima's socket on the Dev volume from launchd all the same. Then check the
configuration, which needs no running host:

```sh
loam-os --workspace ~/loam-os call workspace-doctor   # plugins.config_checks must pass
```

Once the service below is running, check the host through it:

```sh
loam-os --workspace ~/loam-os call host-status        # runtime.reachable: true, the image by digest
```

On the Linux lane host the binary, its build and the workspace are on the scratch drive, and the
binary is in a folder of its own, on no shared `PATH`:

```sh
cd endpoints/loam-os
~/.cargo/bin/cargo install --path . --locked --root /dev-work/loam-os/host \
  --target-dir /dev-work/loam-os/target          # installs /dev-work/loam-os/host/bin/loam-os
mkdir -p /dev-work/loam-os/workspace && cp examples/umbel.toml /dev-work/loam-os/workspace/umbel.toml
```

`--target-dir` keeps the build off the OS drive: with `--path`, `cargo install` builds in the
crate's own `target` folder, inside the checkout. rustup installs the `rust-toolchain.toml`
toolchain on first use if it is missing. In that `umbel.toml`, `runtime.command` is
`/usr/bin/docker`, with no `vm`; the repository's `source` is the lane's checkout,
`/dev-work/repos/afd`; and `capacity.disk_gb` is a share of `/dev-work`, which also holds Docker's
data and the lane's builds. The checks above are then:

```sh
/dev-work/loam-os/host/bin/loam-os --workspace /dev-work/loam-os/workspace call workspace-doctor
/dev-work/loam-os/host/bin/loam-os --workspace /dev-work/loam-os/workspace call host-status
```

### macOS (the lane host): a launchd agent

`~/Library/LaunchAgents/dev.lushly.loam-os.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.lushly.loam-os</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/OPERATOR/.local/bin/loam-os</string>
    <string>--workspace</string><string>/Users/OPERATOR/loam-os</string>
    <string>serve</string><string>--http</string>
    <string>--bind</string><string>127.0.0.1:7420</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>/Users/OPERATOR/loam-os/host.log</string>
</dict>
</plist>
```

Replace `OPERATOR`, and make sure `PATH` reaches the runtime's `docker` or `podman`. Then
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.lushly.loam-os.plist`. The runtime
(Docker Desktop, or Colima's own agent on the lane host) must start at login before the agent's
first call. Until it does, `host-status` answers `reachable: false`, and the doctor warns.

### Linux: a systemd user unit

`~/.config/systemd/user/loam-os.service`:

```ini
[Unit]
Description=Loam OS host
# The runtime may start after the host: host-status answers `reachable: false` until it does.
After=podman.socket
# With the binary or the workspace on another drive (/dev-work on the Linux lane host), order
# the unit after its mount. In a user unit this adds only After=: the user manager cannot start
# a system mount, so the drive must be mounted at boot (in /etc/fstab).
# RequiresMountsFor=/dev-work

[Service]
ExecStart=%h/.local/bin/loam-os --workspace %h/loam-os serve --http --bind 127.0.0.1:7420
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Run `systemctl --user daemon-reload && systemctl --user enable --now loam-os`, and
`loginctl enable-linger <account>` so the unit runs without a session. Change both paths in
`ExecStart` where the binary or the workspace is elsewhere. A user unit cannot wait for a system
service such as rootful Docker's `docker.service` (`After=podman.socket` orders it after the user's
own rootless Podman socket), so on a Docker host the unit may start first; that is harmless, as
the comment says. The account's user manager must hold the runtime's group
([Who reaches it](#container-runtime-on-the-linux-lane-host)). `journalctl --user -u loam-os`
shows its output, starting with `loam-os listening on http://127.0.0.1:7420/mcp`.

### Upgrade

Build and install the new binary as above, restart the service (`launchctl kickstart -k
gui/$(id -u)/dev.lushly.loam-os`, or `systemctl --user restart loam-os`), then run
`workspace-doctor` and `host-status` again (`host-status` is refused, retryable, until the
restarted host listens). M0 keeps no records of machines, so a restart loses
nothing. From M1 a restart rebuilds from the host's records and the runtime
([The record](../features/active/loam-os/loam-os.proposal.md#the-record)).
