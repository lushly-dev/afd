# Release specification: Umbel's first hosted preview

| Field | Value |
| --- | --- |
| Serves | A deployer with no repository checkout and no Rust toolchain installs `umbel-first-party` on one Linux `x86_64` machine from a pinned binary archive or container image, verifies what they downloaded, and updates cleanly to a later preview release |
| Issue | [#3625](https://github.com/lushly-dev/afd/issues/3625) (step R1 of the [first hosted install plan](first-hosted-install-plan.md#track-r-something-to-install), epic [#3622](https://github.com/lushly-dev/afd/issues/3622)) |
| Owner | Repository owner approves before step R2 implements the build route and before step R3 tags and publishes |
| Read first | [first-hosted-install-plan.md](first-hosted-install-plan.md) (Track R and decisions F1 to F3), [decisions.md](decisions.md) (D200, D213, D214, D234), [architecture.md](architecture.md#9-phases) (phase 7 row), [platform-releases.md](../../../docs/operations/platform-releases.md) (Native routes), `scripts/release/inventory.json` (`umbel-first-party`), `scripts/release/control.mjs`, `scripts/release-native.py` |
| Elevation | Exact artifact names, tags, versions, container contract, inventory and `release-approval` changes, verification commands, release-note requirements and security-fix path. Step R2 implements this document; where it finds an open choice, it stops and amends this document by pull request |

## Status

- **State:** R1 approved by the repository owner on 2026-12-01 (confirming R1-1 `0.1.0-preview.0` + `initialVersion` and R1-2 `umbel-release` environment + `umbel-v*` tag rulesets); step R2 implemented on 2026-12-02; step R3 published `umbel-v0.1.0-preview.0` on 2026-12-04 ([#3625](https://github.com/lushly-dev/afd/issues/3625)). R3's own state is its line in the [plan](first-hosted-install-plan.md#status).
- **Last verified:** the R1-2 controls and R3's release read on 2026-12-05 from GitHub (the `umbel-release` environment, the tag rulesets, the release and its publish run); the rest 2026-12-02 against `origin/main` at `27abec27b` and this branch's implementation (`endpoints/umbel/first-party/Cargo.toml`, `Containerfile`, `src/main.rs`, `endpoints/umbel/src/cli/mod.rs`, `scripts/pack-umbel-release.py`, `scripts/release/inventory.json`, `scripts/release/control.mjs`, `scripts/release-native.py`, `.github/workflows/umbel.yml`, `.github/workflows/umbel-release-build.yml`, `.github/workflows/publish-umbel.yml`, `scripts/ci/workflow-graph.mjs`, `scripts/sync-ci.mjs`).
- **Grounded decisions:** F1 (bring one Linux `x86_64` binary and one container image forward ahead of phase 6, gated on phase 5's exit, R2, U4 and I2), F2 (preview release; D200's collapse stays at phase 7 per D213; preview workspaces migrate forward), and F3 (both artifacts from one tag, binary on GitHub Releases and image in GitHub Container Registry) were decided by the owner on 2026-11-30 ([D234](decisions.md)). R1-1 and R1-2 were approved by the owner on 2026-12-01.
- **Done:** specification (R1, [#3725](https://github.com/lushly-dev/afd/pull/3725)); build route, container definition, `--version` wiring, `umbel.yml` `workflow_call:`, inventory admission and `scripts/release/` support (R2).
- **Done by the owner:** R1-2, the `umbel-release` environment (required reviewers, no admin bypass, `umbel-v*` tags only) and `umbel-v*` in the `native release tags` and `release tags are immutable` rulesets; R3's tag and publish.
- **Done by the owner, 2026-12-05:** the GHCR package made public (section 5.2, item 3), and linked to `lushly-dev/afd` through the image's `org.opencontainers.image.source` label (its page under the repository answers); R3's check on the pulled image then ran, its result in R3's line in the [plan](first-hosted-install-plan.md#status).
- **Follow-ups:** recorded in [Amendments from step R2](#amendments-from-step-r2).

## 1. Artifacts and names

One build of `umbel-first-party` (`endpoints/umbel/first-party/Cargo.toml`) produces both release artifacts from the exact same compiled binary.

### 1.1 Build profile and features

- **Crate and binary:** `umbel-first-party` (`--locked --release -p umbel-first-party --bin umbel-first-party`), default features (`code`, forwarding `umbel-plugin-knowledge/code`).
- **Compiled capabilities:** normal `[dependencies]` in `endpoints/umbel/first-party/Cargo.toml` link `umbel` with `default-features = false, features = ["auth", "cli", "store-embedded"]` and the seven first-party plugins (`sources`, `knowledge`, `memory`, `context`, `components`, `curator`, `ideas`). The production build enables neither `umbel/testkit` (which exists only in `[dev-dependencies]` for `cargo test`), nor `store-postgres` (phase 6 stays off this preview), nor `wasmtime` (`component`), nor `mounted`. Separately, `tests/it/no_auth_server.rs` asserts that no normal dependency graph pulls in the `umbel-testkit-idp` crate.
- **Target and libc floor:** `x86_64-unknown-linux-gnu` built on the pinned Rust toolchain (`endpoints/umbel/rust-toolchain.toml`, currently `1.100.0`) on `ubuntu-24.04` (or `ubuntu-22.04` if R2 chooses the lower glibc 2.35 floor matching Specimen's Linux host in `docs/operations/platform-releases.md`; R2 records the exact glibc floor in the release note and tests the smoke container against it).
- **Crate publication:** `endpoints/umbel/first-party/Cargo.toml` stays `publish = false`. Nothing is uploaded to crates.io.

### 1.2 Binary archive

| Item | Value |
| --- | --- |
| Tarball name | `umbel-first-party-<version>-x86_64-unknown-linux-gnu.tar.gz` |
| Checksum file | `umbel-first-party-<version>-x86_64-unknown-linux-gnu.tar.gz.sha256` and combined `SHA256SUMS` |
| Archive root | `umbel-first-party-<version>-x86_64-unknown-linux-gnu/` |
| Archive contents | `umbel-first-party` (executable, mode `0755`), `LICENSE` (repository MIT license), `README.md` (short install/verification pointer) |
| Safety | Regular files and directories only (no symlinks, absolute paths or `..` members), checked by `scripts/release-native.py` before publication |

### 1.3 Container image

| Item | Value |
| --- | --- |
| Registry and repository | `ghcr.io/lushly-dev/umbel-first-party` |
| Platform | `linux/amd64` (single-architecture manifest for preview) |
| Tags published | `ghcr.io/lushly-dev/umbel-first-party:<version>` (version tag; never overwritten with different bytes — see section 3.4) and `ghcr.io/lushly-dev/umbel-first-party:preview` (rolling preview tag, advanced only to a strictly higher SemVer preview version). **Never `latest`** while `maturity` is `preview`, matching `docs/operations/platform-releases.md` ("A prerelease never becomes `latest`") |
| Base image | Minimal Debian-slim or distroless `cc` runtime (`gcr.io/distroless/cc-debian12:nonroot` or `debian:bookworm-slim` pinned by `@sha256:` digest) matching the binary's glibc floor, with system CA certificates (`ca-certificates`) for HTTPS calls to OIDC issuers and JWKS endpoints |
| Runtime user and layout | Non-root user (`uid 65532` or dedicated `umbel` user); binary at `/usr/local/bin/umbel-first-party`; `ENTRYPOINT ["/usr/local/bin/umbel-first-party"]`; default workspace directory `/data` owned by the runtime user (`ENV UMBEL_WORKSPACE=/data`, volume-mounted on a local host filesystem, never NFS/SMB/FUSE per `auth.shared`) |
| OCI labels | Standard `org.opencontainers.image.{source,revision,version,licenses,title,description}` bound to `https://github.com/lushly-dev/afd`, the tagged commit SHA, and `<version>` |
| Binary equivalence | The image copies the exact `umbel-first-party` binary built and checksummed for the tarball in the same workflow job (never recompiling inside `docker build`), so the binary's SHA-256 inside the image equals the tarball's |

## 2. Tag scheme and preview version

- **Tag format:** `umbel-v<version>`, matching the repository's native tag prefixes (`python-v*`, `rust-v*`, `cpp-v*`, `botcore-v*`).
- **Version format:** SemVer prerelease `X.Y.Z-preview.N` (`N = 0, 1, 2, ...`).
- **Starting version and `initialVersion`:** `endpoints/umbel/first-party/Cargo.toml` currently declares `version = "0.1.0"` and `scripts/release/inventory.json` records `"initialVersion": "0.1.0"` while quarantined. Because SemVer orders `0.1.0-preview.0 < 0.1.0` and both `scripts/release/control.mjs` (`semver.lt(version, declared.initialVersion)`) and `scripts/release-native.py` (`version_less_than`) refuse a version below `initialVersion`, the first preview must pick one of:
  1. **Recommended:** start the preview at **`0.1.0-preview.0`** and set `initialVersion` in `scripts/release/inventory.json` to `"0.1.0-preview.0"` when admitting the unit (since `0.1.0` was never published; Specimen set `"initialVersion": "2.2.0-preview"` for the same reason). Every later preview increments `.1`, `.2`, ..., and leaving preview at phase 7 releases `0.1.0` (or `1.0.0`) naturally above every `0.1.0-preview.N`.
  2. **Alternative:** keep `initialVersion: "0.1.0"` untouched and start at `0.2.0-preview.0`. That wastes `0.1.0` for no published release.
- **Version source of truth:** `endpoints/umbel/first-party/Cargo.toml`'s `[package].version` must equal `<version>` on the tagged commit. No `package.json` Changesets stub is added for preview unless a later track adopts `pnpm version-track`.
- **Immutability and `main` ancestry:** Every `umbel-v*` tag is annotated, points to a commit reachable from `origin/main` (`git merge-base --is-ancestor`), and is never moved or deleted once pushed (a bad tag consumes its version and the next preview increments `.N`).
- **Version output:** today `umbel-first-party --version` prints `umbel 0.1.0` because `endpoints/umbel/src/cli/parse.rs` takes `#[command(version)]` from the `umbel` library crate rather than `umbel-first-party`. Step R2 wires the binary's own name and version (`umbel-first-party <version>`, or passes `env!("CARGO_PKG_VERSION")` from `first-party/src/main.rs`) so a deployer running `--version` sees the exact pinned preview version, and verifies that string in R2's smoke job on both the binary and the image.

## 3. Publishing destinations and workflow structure

Per D234 (F3), both artifacts publish from one tag push (`umbel-v*`) in one new workflow, `.github/workflows/publish-umbel.yml`.

1. **`build` job (PR, `main` push, `workflow_dispatch`, and `umbel-v*` tag; `permissions: contents: read`):**
   - Runs on `ubuntu-latest` (or the pinned Ubuntu runner matching the glibc floor).
   - On a tag push, runs `scripts/release-native.py --root . --unit umbel-first-party --route github-release-oci --tag "$RELEASE_TAG"` first (checkout with `fetch-depth: 0`, `persist-credentials: false`).
   - Builds `umbel-first-party` with `--locked --release`, packs the tarball and computes `SHA256SUMS` and `.sha256`, builds the single-arch OCI image (`docker build` copying that exact binary) and exports it as an OCI tarball (`docker save`).
   - On a tag push, runs `scripts/release-native.py --artifacts "$ARTIFACT_DIR" --receipt "$RECEIPT_PATH"` to inspect both artifacts and generate the inspection receipt.
   - Uploads the tarball, checksums, OCI tarball (and, on tags, the inspection receipt) as GitHub Actions run artifacts (`actions/upload-artifact`) on **every** trigger (PR, `main`, `workflow_dispatch`, and `umbel-v*` tags) so `smoke` and `publish` consume the exact same built bytes. Nothing is published in this job.
2. **`smoke` job (runs after `build` on every trigger; `permissions: contents: read`):**
   - Downloads the build outputs and runs **both** artifacts in a clean container with no Rust toolchain and no repository checkout:
     - Unpacks the tarball, verifies `sha256sum -c`, runs `umbel-first-party --version`, initialises a fresh workspace (`umbel-first-party init <dir>`), and asserts `umbel-first-party --workspace <dir> workspace doctor` exits healthy.
     - Loads the OCI image (`docker load`), runs `docker run --rm ... --version`, mounts a fresh host directory writable by the container user at `/data`, runs `umbel-first-party init /data` and `umbel-first-party --workspace /data workspace doctor` inside the container, and asserts healthy exit.
3. **`check` job (tag pushes only):**
   - Calls `./.github/workflows/umbel.yml` (`uses: ./.github/workflows/umbel.yml`, matching `publish-rust.yml`'s `uses: ./.github/workflows/rust.yml`). Because `.github/workflows/umbel.yml` does not currently declare a `workflow_call:` trigger, step R2 adds `workflow_call:` to `umbel.yml` (following `.claude/skills/prepare-pr/references/gates.md`).
4. **`publish` job (tag pushes only; `needs: [build, smoke, check]`):**
   - Runs in GitHub deployment environment **`umbel-release`** (maintainer approval required; see [section 5](#5-inventory-route-and-release-approval)).
   - Permissions scoped narrowly: `contents: write` (GitHub Release), `packages: write` (GHCR), `id-token: write` and `attestations: write` (Sigstore build provenance).
   - Downloads the exact artifact bundle and inspection receipt from `build`, and re-verifies admission and receipt bytes with `scripts/release-native.py --verify-receipt` before publishing anything.
   - **GitHub Release retry/idempotency:** uploads tarball, `.sha256`, and `SHA256SUMS` to the GitHub Release for `umbel-v<version>` with `--prerelease --latest=false` (so npm's stable release keeps the repository's "Latest" badge), using the curated release notes for that version. If an asset of the same name already exists on the release with matching SHA-256, treat as an idempotent retry; if it exists with different bytes, fail closed rather than clobbering it.
   - **GHCR retry/immutability:** inspects `ghcr.io/lushly-dev/umbel-first-party:<version>` before pushing. If the version tag already exists on GHCR with the exact same OCI manifest digest, treat as an idempotent retry; if it exists with a different digest, fail closed (never overwrite a shipped version tag). Push `ghcr.io/lushly-dev/umbel-first-party:<version>` when absent, record the pushed `sha256:<digest>`, and advance rolling `:preview` **only** when `<version>` is strictly greater in SemVer than the highest previously published preview tag (so rerunning an older tag never moves `:preview` backwards). Record the exact digest in the GitHub Release notes and job summary.
   - Generates build provenance attestations (`actions/attest-build-provenance`) for both the tarball and the pushed OCI image digest.

## 4. What every release note must state

Every `umbel-v<version>` GitHub Release body must include a structured update block before the changelog entries so a deployer knows what an upgrade touches before stopping their server:

1. **Identity and verification:** exact version (`0.1.0-preview.N`), Git commit SHA on `main`, tarball SHA-256, OCI image digest (`ghcr.io/lushly-dev/umbel-first-party@sha256:...`), and the `gh attestation verify` / `sha256sum -c` commands.
2. **Configuration version:** the newest `config_version` written and the range read (on `main` today: `CONFIG_VERSION = 9`, reading `1..=9`), plus any new, changed or deprecated `umbel.toml` keys.
3. **Embedded store schema versions:** the current `PRAGMA user_version` / schema version of each embedded store and whether any migration runs at open (on `main` today: `store.sqlite3` v6, `memory.sqlite3` v3, `memory.keys` v1, lexical `index/` v2, `events.vis.sqlite3` v2, `person.sqlite3` v3, `tasks.sqlite3` v3, `limits.sqlite3` v2, `nonces.sqlite3` v1, `usage.sqlite3` v1) and every shape version in `endpoints/umbel/src/versions.rs` that changed since the previous preview.
4. **Pre-upgrade backup and automatic pre-migration copy (D214):**
   - Explicitly remind the deployer to stop all writers (`serve` processes) and take a `umbel-first-party --workspace <dir> workspace backup path=backups/pre-upgrade-<version>` **plus a separate copy of `umbel.toml`, `state/keys/` and every space's `state/spaces/<space>/store/memory.keys`** (using the exact paths listed in `manifest.json`'s `keys` array; `workspace-backup` excludes key files and stores only the SHA-256 of `umbel.toml`, D82/D214) before starting the new binary.
   - State what the binary copies automatically under D214: before migrating a SQLite store at open (`store.sqlite3`, `person.sqlite3`, and `memory.sqlite3`, which migrates v1/v2 to v3 with `copy_before_migration` in `store-embedded/src/memory/pool.rs`), the host runs `VACUUM INTO` to `<file>.v<old>.pre-migration` (mode `0600`) under the write lock — or `<file>.v<old>.<n>.pre-migration` when an earlier copy from `<old>` already exists (`store-embedded/src/migration_copy.rs`) — and refuses to open if the copy fails. Pre-migration copies are not deleted by the host.
5. **Preview and downgrade notice (D234 F2):** state that this is a preview release ahead of phase 7's collapse to version 1 of each shape (D200/D213); moving forward across previews and into phase 7 is supported from a backup/migrator copy, while downgrading across a store or shape migration requires restoring the pre-upgrade backup.

## 5. Inventory route and `release-approval`

Moving `umbel-first-party` out of quarantine in step R2 requires coordinated changes in `scripts/release/inventory.json`, `scripts/release/control.mjs`, `scripts/release-native.py` and GitHub repository settings.

### 5.1 Inventory contract (`scripts/release/inventory.json`)

Today `umbel-first-party` is `state: "quarantined"`, `maturity: "in-development"`, `routes: []`, `gates: ["umbel.yml", "release-approval"]`, with one distribution (`registry: "crates"`, `format: "rust"`, `private: true`).

Step R2 updates the `umbel-first-party` unit to:

- `state`: `"admitted"`
- `maturity`: `"preview"`
- `authority`: `"github: lushly-dev/afd"`
- `protocol`: `"language-tag-v1"`
- `routes`: `["github-release-oci"]` (one route covering both the GitHub Release binary and the GHCR image from one tag, preserving `control.mjs`'s single-route invariant `unit.routes.length === 1`)
- `gates`: `["umbel.yml", "artifact-contents", "isolated-install", "release-approval"]`
- `distributions`: stays pointed at `endpoints/umbel/first-party/Cargo.toml` (`format: "rust"`, `initialVersion: "0.1.0-preview.0"`), with `registry: "github-release-oci"` and `private: false` so `control.mjs` recognises it as an admitted non-crates.io binary/image distribution even though `Cargo.toml` keeps `publish = false`.

**Code changes in `scripts/release/control.mjs` and `scripts/release-native.py` (step R2):**

- `control.mjs`: today line 97 treats every Rust manifest with `publish = false` as `privatePackage = true`, line 143 only allows `routes: []` for `privateOnly`, and line 204 skips `private` manifests in `discoverDistributions`. R2 updates `control.mjs` (with unit tests in `control.test.mjs`) so a Rust binary unit whose declared distribution uses `registry: "github-release-oci"` is recognised as a valid non-crates.io admitted distribution when `Cargo.toml` sets `publish = false` (and refuses `publish != false` on that route so it can never be uploaded to crates.io by mistake).
- `scripts/release-native.py`:
  - Add a complete `TRACKS["umbel-first-party"]` entry: `name: "umbel-first-party"`, `route: "github-release-oci"`, `prefix: "umbel-v"`, `registry: "github-release-oci"`, `format: "rust"`, `manifest: "endpoints/umbel/first-party/Cargo.toml"`, `section: "package"`.
  - Branch `inspect()`'s `publish` admission check (`scripts/release-native.py:277-279`) on `track["route"]`: require `publish is False` for `github-release-oci`, preserving `publish in (None, ["crates-io"])` unchanged for `crates-tag`.
  - Branch validator dispatch (`scripts/release-native.py:287-290`) on `track["route"]`: dispatch `github-release-oci` to a new `inspect_umbel_binary` validator while keeping `crates-tag` on `inspect_rust`.
  - `inspect_umbel_binary` checks:
    - `HEAD` equals `refs/tags/<tag>^{commit}` and is an ancestor of `refs/remotes/origin/main` (`fetch-depth: 0`);
    - `scripts/release/inventory.json` matches `HEAD` with `state == "admitted"`, `authority == "github: lushly-dev/afd"`, and `"github-release-oci"` in `routes`;
    - `Cargo.toml` has `name == "umbel-first-party"`, `version == <tag version>`, and `publish == False`;
    - the staged tarball contains only the expected safe members (`umbel-first-party`, `LICENSE`, `README.md`), the binary is an `x86_64` ELF executable (`\x7fELF`, class 64-bit, machine `EM_X86_64`), its SHA-256 matches `.sha256` and `SHA256SUMS`, and the receipt binds both the tarball digest and the OCI image tarball digest before `publish` runs.

Every other `umbel-*` unit in `scripts/release/inventory.json` (`umbel`, `umbel-sdk`, `umbel-store*`, plugins, `umbel-hook`) stays `quarantined` with `routes: []`.

### 5.2 What `release-approval` needs (checked against the repository)

D234 and Track R noted: *"Not checked: what `release-approval` needs for a route of this kind."*

Reading `scripts/release/`, `.github/workflows/publish-*.yml` and `docs/operations/platform-releases.md` shows that `release-approval` in `inventory.json` is not a separate script; it is the repository's human-gate boundary enforced by three GitHub controls plus `scripts/release-native.py`:

1. **Dedicated GitHub deployment environment (`umbel-release`):** created by the repository owner under repository Settings → Environments, with **Required reviewers** set to the maintainer (and "Allow administrators to bypass" **off**), and deployment branch/tag policy restricted exclusively to tag pattern `umbel-v*`. The `publish` job in `.github/workflows/publish-umbel.yml` declares `environment: name: umbel-release`, so **that publish job** waits for the maintainer's approval (after verifying `git merge-base --is-ancestor <sha> origin/main` on the commit SHA the waiting run displays) before creating the `umbel-v*` GitHub Release or pushing to GHCR. Note the boundary's scope accurately: unlike external registries that bind OIDC trusted publishing to a specific environment (`npm`, `pypi`, `crates-io`), GitHub's `GITHUB_TOKEN` permissions (`contents: write`, `packages: write`) are repository-scoped; other trusted workflows in this repository (such as `publish-cpp.yml` on `cpp-v*` and `release.yml` on `main`) also hold `contents: write` for their own tracks. The security boundary for `umbel-v*` is therefore the combination of: branch protection + code review on workflow files on `main`, admin-only immutable `umbel-v*` tag rulesets, and the `umbel-release` environment gate on `publish-umbel.yml`'s `publish` job.
2. **Tag rulesets:** extend the repository's tag rulesets (matching `native release tags` and `release tags are immutable` in `docs/operations/platform-releases.md`) so only an admin can create `umbel-v*` tags, and no one (admins included) can move or delete an `umbel-v*` tag.
3. **GHCR package permissions:** the `publish` job uses the workflow's scoped `GITHUB_TOKEN` with `packages: write` inside the approved `umbel-release` environment — no long-lived Personal Access Token is stored. After R3's first push, the maintainer verifies `ghcr.io/lushly-dev/umbel-first-party` visibility is set to public and linked to `lushly-dev/afd` so deployers can pull without credentials. *Amended 2026-12-05 by R3's check:* a package the workflow creates starts private, and the workflow's token cannot change that, so this is a one-time owner step at the first publish of any new image. In this organization "Public" is greyed out ("Setting is disabled by organization administrators") until public packages are allowed under the organization's Settings → Packages → Package creation; then the package's Settings → Danger Zone → Change visibility → Public. Check it with an anonymous `docker pull` from an empty Docker configuration.

## 6. Verification by a deployer

A deployer verifies downloaded artifacts against both their checksums/digests and their signed workflow provenance before running them:

- **Binary tarball checksum:**
  ```sh
  sha256sum -c umbel-first-party-<version>-x86_64-unknown-linux-gnu.tar.gz.sha256
  ```
- **Binary provenance attestation (pinned to repository, workflow and release tag):**
  ```sh
  gh attestation verify umbel-first-party-<version>-x86_64-unknown-linux-gnu.tar.gz \
    --repo lushly-dev/afd \
    --signer-workflow lushly-dev/afd/.github/workflows/publish-umbel.yml \
    --source-ref "refs/tags/umbel-v<version>"
  ```
- **Container image digest pin and provenance attestation:**
  ```sh
  gh attestation verify oci://ghcr.io/lushly-dev/umbel-first-party@sha256:<digest> \
    --repo lushly-dev/afd \
    --signer-workflow lushly-dev/afd/.github/workflows/publish-umbel.yml \
    --source-ref "refs/tags/umbel-v<version>"
  docker pull ghcr.io/lushly-dev/umbel-first-party@sha256:<digest>
  ```
- **Health check after install:** run `umbel-first-party --version` and `umbel-first-party --workspace <dir> workspace doctor`.

## 7. Security fixes and announcements

- **Fix path:** follows AFD's `main`-only hotfix rule (`cut-release`). There are no `release/*` branches. A security fix lands on `main` through a reviewed pull request (green `umbel.yml` including `hosted`), bumps `endpoints/umbel/first-party/Cargo.toml` to the next preview version (`0.1.0-preview.N+1`), and is tagged `umbel-v0.1.0-preview.N+1` on the merge commit by the maintainer, who then approves the `umbel-release` deployment.
- **Where a deployer hears about it:**
  1. **GitHub Security Advisories** (`https://github.com/lushly-dev/afd/security/advisories`): published for any vulnerability affecting a shipped preview, naming the affected preview range, fixed preview version, severity and required operator steps (for example key rotation, legacy event notes, or re-running `workspace doctor`).
  2. **GitHub Releases** (`https://github.com/lushly-dev/afd/releases`, Atom feed `releases.atom`): security releases lead their release notes with a `[Security]` section linking the advisory and listing every operator action.
- Deployers are told in the hosted install guide to pin exact versions/digests and subscribe to GitHub Releases and Security alerts on `lushly-dev/afd`.

## 8. What F2 costs every later shape change

D234 (F2) ships this preview ahead of D200/D213's collapse to one version 1 of each shape. That carries three concrete obligations for every later PR in Umbel:

1. **No additive edits to a shipped shape version (D188 amended by D234).** In force since 2026-12-04, when R3 published `umbel-v0.1.0-preview.0` at `b492e241b`. Before R3 tagged the first preview, unshipped versions (such as `workspace-config` v9 taking auth profiles' keys in steps U1 to U4, which gated R3) could take keys additively. At that tag, every shape version listed in `endpoints/umbel/src/versions.rs` became **frozen on disk in real deployments**. Any subsequent change to `workspace-config`, `plugin-manifest`, `pack-manifest`, `event`, `provenance-envelope`, `memory-record`, `person-decision`, `proposal`, `cursor`, `locator`, `store-backup`, `workspace-backup`, or any embedded SQLite schema — including phase 6's remaining steps — **must bump that shape's version** (or SQLite `SCHEMA_VERSION` with a D214 pre-migration copy) rather than adding a key to the shipped version.
2. **Migrator fixtures include every preview version (D213).** Phase 7's collapse to one version 1 (`#1931`) adds a frozen fixture workspace for every version shipped in a preview release, tests migrating from a copy with identical reads and a no-op second run, and refuses unknown versions cleanly.
3. **Preview workspaces migrate forward.** A deployer running `0.1.0-preview.N` will run D213's migrator (from a backup copy, explicitly authorized by the operator) when upgrading to phase 7's first non-preview release.

## 9. What stays in phase 7

Everything in phase 7 (`endpoints/umbel/docs/architecture.md#9-phases`) except the single Linux `x86_64` binary and single-arch OCI container image of `umbel-first-party` stays deferred until after phase 6's exit:

- Other platform binaries: Linux `aarch64`, macOS `arm64` and `x86_64`, Windows `x86_64`, and multi-arch OCI manifest lists (`linux/arm64`).
- The desktop bundle, MCP registry entry, server card and well-known catalog file.
- Publishing `umbel`, `umbel-sdk`, `umbel-store*`, plugins or `umbel-hook` to crates.io or as separate binaries (every other `umbel-*` inventory unit stays `quarantined`).
- Builds with `store-postgres` enabled (phase 6 backends).
- Authoring guides and skills for third-party plugins, connectors and packs.
- D200/D213's collapse to one version 1 of each shape and its migrator (`#1931`).

## 10. For the owner

R1 requires the owner's approval before step R2 starts ([first-hosted-install-plan.md](first-hosted-install-plan.md#track-r-something-to-install)). Two concrete items are confirmed with that approval:

| # | Choice | Recommendation | Why |
| --- | --- | --- | --- |
| R1-1 | First preview version and `inventory.json` `initialVersion` | Start at `0.1.0-preview.0` and set `initialVersion` to `"0.1.0-preview.0"` when admitting `umbel-first-party` | `0.1.0` was never published; SemVer orders `0.1.0-preview.0 < 0.1.0`, so keeping `"0.1.0"` would force `0.2.0-preview.0` and skip `0.1.0` |
| R1-2 | GitHub controls for `release-approval` before R3 | Create the `umbel-release` environment (maintainer required reviewer, no admin bypass, `umbel-v*` tags only) and add `umbel-v*` to admin-only immutable tag rulesets | Matches `docs/operations/platform-releases.md` ("Native routes") for `python-v*`, `rust-v*`, `cpp-v*`, `botcore-v*` with zero long-lived tokens |

Note on R3's gates (D234 F1), met when R3 published on 2026-12-04: once R1 was approved and R2 merged, tagging and publishing R3 waited for auth profiles' step U4 (`#3624`, merged in [#4117](https://github.com/lushly-dev/afd/pull/4117)) and the two-person Ideas test I2 (`#3627`, merged in [#3762](https://github.com/lushly-dev/afd/pull/3762)), and was the maintainer's own step (`AGENTS.md`, "Publishing is the maintainer's").

## Amendments from step R2

1. **Workflow split (`umbel-release-build.yml` + `publish-umbel.yml`):** Section 3 described one workflow carrying `pull_request`/`main` path filters alongside `push.tags: ['umbel-v*']`. GitHub Actions disables tag triggers when `on.push.paths` is declared, and `scripts/merge-group-contract.mjs` forbids `github.ref` / `github.event_name` branching inside `pull_request` + `merge_group` workflows. Step R2 splits the route into two workflows with zero duplicate build logic:
   - `.github/workflows/umbel-release-build.yml` runs `build` and clean-container `smoke` on `pull_request`, `merge_group`, `push` (`main`), `workflow_dispatch`, and `workflow_call`, uploading the tarball, checksums and OCI tarball as run artifacts and publishing nothing.
   - `.github/workflows/publish-umbel.yml` triggers only on `umbel-v*` tags (matching `publish-rust.yml`, `publish-python.yml`, `publish-botcore.yml` and `publish-cpp.yml`), calls `umbel-release-build.yml` and `umbel.yml`, and runs `publish` in environment `umbel-release` with `actions/attest-build-provenance`. Deployer verification still pins `--signer-workflow lushly-dev/afd/.github/workflows/publish-umbel.yml`.
2. **Build floor and container base:** `umbel-release-build.yml` compiles on `ubuntu-24.04` (glibc 2.39 floor). `endpoints/umbel/first-party/Containerfile` uses `debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0` (glibc 2.41, tracked by `.github/dependabot.yml`), installs `ca-certificates`, runs as non-root `umbel` (`10001:10001`), and sets `ENV UMBEL_WORKSPACE=/data`.
3. **Checksums and binary equivalence:** `SHA256SUMS` uploaded to GitHub Releases lists the binary tarball (`umbel-first-party-<version>-x86_64-unknown-linux-gnu.tar.gz`) so `sha256sum -c SHA256SUMS` succeeds on downloaded Release assets, while `umbel-first-party-<version>-linux-amd64.oci.tar.sha256` checksums the saved OCI archive. `scripts/release-native.py` (`inspect_umbel_binary`) verifies both checksums, checks the `x86_64` ELF header and executable bit, and extracts `/usr/local/bin/umbel-first-party` from the OCI archive layers to prove byte-for-byte binary equivalence before writing or verifying the inspection receipt.
