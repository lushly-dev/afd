# Loam OS session image

The container file for the image a Loam OS machine runs: the toolchains `main` pins, so that
`pnpm verify` can run in a Linux machine with no credentials in reach. It is M0's image
([#2618](https://github.com/lushly-dev/afd/issues/2618)); the
[proposal's Images section](../../../docs/features/active/loam-os/loam-os.proposal.md#images) says
how the host uses it.

The operator builds, pins and moves to a new image with the
[runbook](../../../docs/operations/loam-os-image.md). Measurements are in the
[Loam OS STATUS](../../../docs/features/active/loam-os/STATUS.md#m0-measurements).

## What it carries

Each version comes from the repository or its CI workflows, and the [`Containerfile`](Containerfile)
says where.

| Tool | Version | Source |
| --- | --- | --- |
| Base | Ubuntu 26.04 LTS, by index digest | The owner's decision of 2026-11-25; the release CI's `ubuntu-latest` runs |
| Node | 26.13.1 | `.nvmrc` (`26`), the newest 26.x when the image was written |
| pnpm | 12.22.0 | `packageManager` in `package.json` |
| Rust | 1.100.0, `clippy`, `rustfmt`, `wasm32-wasip2` | Every `rust-toolchain.toml`; the target from Umbel's |
| Python | 3.12.16, uv's managed build, first on `PATH` | CI's single-version Python jobs (3.12); Ubuntu's own `python3` is 3.14 |
| uv | 0.13.10, by index digest | CI does not pin uv; the newest release when the image was written |
| Git | 2.53 | Ubuntu 26.04's archive; prints `%aI` in UTC as `Z`, as CI's Git does |
| `ss` | iproute2 6.19 | Ubuntu 26.04's archive; for `queue.yml`'s checkout recovery step, which `scripts/checkout-recovery.test.mjs` runs |
| C and C++ | GCC 15, CMake 4.2, OpenSSL 3.5 headers | `packages/cpp` needs CMake 3.25 and C++20 |
| Playwright | 1.65.1 Chromium and Firefox in `~/.cache/ms-playwright`, with their system libraries | `pnpm-lock.yaml`; Firefox for loam-web's `test:firefox` |
| WebKitGTK | 2.52.6 (4.1 API), with WebKitWebDriver, xvfb and dbus-x11 | `loam-desktop.yml`'s Linux packages |
| PostgreSQL and SoftHSM | PostgreSQL 18 (`UMBEL_PG_BIN_DIR` points at its `bin`), SoftHSM 2.6 | `umbel.yml`'s `backends` job, which takes 16, 18 and 19 from PGDG (and 17 on its daily and manual runs); the image takes 18 from Ubuntu's archive |

It does not carry NASM (only `aws-lc-sys`'s Windows build needs it), Rust MSRV 1.97 or nightly,
`tauri-driver`, Playwright's WebKit or PostgreSQL 16, 17 and 19, which are remote-only legs of
`pnpm verify`. Botcore's CDP commands use the Python `playwright` its own `uv.lock` resolves,
whose Chromium build may differ from the npm one above; install it from `endpoints/botcore` with
`uv run --frozen --extra cdp python -m playwright install chromium`.

## What the host adds to it

Four things, in the container file's last section, owned by root:

- **The relay** (M1 step 6, [#2918](https://github.com/lushly-dev/afd/issues/2918)), [`relay.mjs`](relay.mjs) at `/usr/local/lib/loam-os/relay.mjs`. A machine has no
  network of its own; for each step the host starts this script through the runtime's `exec`, as
  `nobody`, and it carries the step's connections to the host's proxy over its standard input and
  output. It uses only Node's own modules. How it works and why a step cannot get around it is in
  the [unit's README](../README.md#network). The build checks its syntax with the image's Node.
- **The step wrapper**, [`step.mjs`](step.mjs) at `/usr/local/lib/loam-os/step.mjs`, with
  `/var/lib/loam-os/exits` (root's, mode 0700) and the label `dev.lushly.loam-os.step-exits="1"`
  ([#3262](https://github.com/lushly-dev/afd/issues/3262)). On Docker the host starts each step
  through it as root; it runs the step as the machine's user and keeps the step's exit code where
  the step cannot write, so a host that restarted can settle a run from it. The host uses it, and
  gives the machine the `SETUID` and `SETGID` it needs, only for an image with the label. It also
  keeps each step's output in `/var/lib/loam-os/steps` (root's, mode 0700), and with the label
  `dev.lushly.loam-os.step-wait="1"` the host may ask it whether a step a restart left running is
  still alive and follow that step to its end
  ([#4464](https://github.com/lushly-dev/afd/issues/4464)); for that the relay can also listen on
  the port its first argument names. The [unit's README](../README.md#restart-and-a-journal-that-is-down) says
  how, and the build checks its syntax with the image's Node.
- **The C++ build's dependencies**, the two files `packages/cpp/cmake/AfdDependencies.cmake` pins
  (`json.tar.xz` and `doctest.h`), in `/opt/afd-dependencies` with `AFD_DEPENDENCY_CACHE` pointing
  there, as CI's `.github/actions/cpp-dependencies` does. CMake's `FetchContent` then reads them
  from there and reaches no GitHub host, so the `registries` policy stays the package registries.
  A test in the unit (`tests/it/network.rs`) fails when the pins here and in that file differ;
  change both in one pull request and rebuild the image.
- **The ONNX Runtime static library** for `umbel-embed --features onnx` (`#4900`), the prebuilt
  archive `ort-sys` (`endpoints/umbel/Cargo.lock`) downloads from `cdn.pyke.io`, extracted into
  `/opt/ort-cache/dfbin/<target>/<sha256>/libonnxruntime.a` alongside ONNX Runtime's `LICENSE` and
  `ThirdPartyNotices.txt` under `/opt/ort-cache/licenses/`, with `ORT_CACHE_DIR=/opt/ort-cache`.
  `ort-sys`'s build script finds the matching hash directory there and links without reaching
  `cdn.pyke.io`, so the `registries` policy stays the package registries and offline validation
  passes. A test in the unit (`tests/it/network.rs`) fails when `ORT_SYS_VERSION` and
  `endpoints/umbel/Cargo.lock` differ; update the URLs, hashes and license pins from `ort-sys`'s
  `build/download/dist.tsv` and rebuild the image when `ort-sys` moves.

## What it does not hold

No AFD client, no credentials and no repository checkout (the relay is a file of this folder,
not of the repository's code). It runs as `agent` (uid 1000) and its
`CMD` is a shell. uv is set to use the image's Python 3.12 and never download one (`UV_PYTHON=3.12`,
`UV_PYTHON_PREFERENCE=only-managed`, `UV_PYTHON_DOWNLOADS=never`).

`SPECIMEN_CHROMIUM_SANDBOX=0` is set: the runtime's default seccomp profile refuses the user
namespace Chromium's sandbox needs, which the Specimen host cannot detect, so Specimen's Chromium
runs without its own sandbox inside the machine, as Playwright's launches already do.

## Paths the image owns

A machine gets its checkout, build output and package caches from volumes the host makes. A
volume mounted over one of the image's own paths hides what it holds:

- `~/.cargo/bin` and `~/.rustup` (Rust). Cargo's caches, `~/.cargo/registry` and `~/.cargo/git`,
  may be a volume.
- `~/.local/bin` and `~/.local/share/uv/python` (Python). uv's cache, `~/.cache/uv`, may be a
  volume.
- `~/.cache/ms-playwright` (the browsers).
- `/usr/local` (Node and pnpm, and the relay in `/usr/local/lib/loam-os`). pnpm's store, under
  `~/.local/share/pnpm`, may be a volume.
- `/opt/afd-dependencies` (the C++ build's dependencies).
- `/opt/ort-cache` (the prebuilt ONNX Runtime static library for `ort-sys`).

The host mounts a machine's volumes at `/loam/work`, `/loam/build` and `/loam/downloads` (its
`machine.mounts` defaults). The image makes those three directories, owned by `agent`: a new
volume takes the ownership of the directory it is mounted on, so the host's checkout in `work`
and a step's writes to the other two run as the user. A host whose `machine.mounts` names other
paths needs an image that makes them the same way. Every run's commits arrive as a bundle in
`/tmp`, in the container's own layer, and the host checks them out with the image's `git`.

## How the downloads are checked

The base and uv images are pinned by index digest, and Node and rustup by per-architecture
SHA-256 sums. Debian packages come from Ubuntu's signed archive. pnpm and Playwright come from npm
at exact versions, Rust's components from rustup's channel for 1.100.0, Python from uv's managed
builds at 3.12.16, and the browsers from Playwright's own download, each over HTTPS without a
sum pinned here. The C++ build's two dependency files are checked against the SHA-256 sums
`AfdDependencies.cmake` pins, and the ONNX Runtime archive against the per-architecture SHA-256
sum from `ort-sys`'s `build/download/dist.tsv`. The built image is then pinned by digest and checked before use, so what the
lane runs does not change after that check.

## Platforms

It builds for `linux/amd64` and `linux/arm64`; the Node and rustup downloads are chosen by
Docker's `TARGETARCH`, and every other tool picks its own architecture.
