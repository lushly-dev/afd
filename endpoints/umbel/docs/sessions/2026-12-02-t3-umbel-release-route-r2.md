# Session: Umbel first hosted preview build route (R2, #3625)

- **Date:** 2026-12-02
- **Area:** First hosted install (Track R, step R2 — `umbel-first-party` preview release route)
- **Issue:** [#3625](https://github.com/lushly-dev/afd/issues/3625) (PR [#3789](https://github.com/lushly-dev/afd/pull/3789), step R2 of [first-hosted-install-plan.md](../first-hosted-install-plan.md#track-r-something-to-install), epic [#3622](https://github.com/lushly-dev/afd/issues/3622))
- **Specification:** [first-hosted-release.spec.md](../first-hosted-release.spec.md) (owner approved R1-1 and R1-2 on 2026-12-01)

## What changed

- **Binary version wiring (`0.1.0-preview.0`):** Added `umbel::cli::run_as` in `endpoints/umbel/src/cli/mod.rs`, bumped `endpoints/umbel/first-party/Cargo.toml` to `0.1.0-preview.0` (keeping `publish = false`), wired `first-party/src/main.rs` to report `umbel-first-party 0.1.0-preview.0`, and added integration test `first-party/tests/it/version.rs`.
- **Container image & packer:** Added `endpoints/umbel/first-party/Containerfile` (pinned `debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0`, `ca-certificates`, non-root `10001:10001`, `ENV UMBEL_WORKSPACE=/data`, copying the prebuilt binary without recompiling) and `scripts/pack-umbel-release.py` (deterministic tarball + checksums, monotonic `:preview` check, Section 4 structured release notes). Added `/endpoints/umbel/first-party` Docker tracking to `.github/dependabot.yml`.
- **Inventory & release guard:** Admitted `umbel-first-party` on `routes: ["github-release-oci"]`, `maturity: "preview"`, `initialVersion: "0.1.0-preview.0"` in `scripts/release/inventory.json` (leaving every other `umbel-*` unit quarantined). Extended `scripts/release/control.mjs` (+ `control.test.mjs`) to require `publish = false` on `github-release-oci` Rust manifests, extended `scripts/release-native.py` (`TRACKS["umbel-first-party"]` + `inspect_umbel_binary` proving tarball/OCI binary equivalence + `x86_64` ELF + checksums + `LICENSE` + receipt verification) and `scripts/release-native.test.mjs`, and synced repository maturity surfaces (`pnpm maturity:sync`).
- **Workflows & CI graph:** Added `workflow_call:` to `.github/workflows/umbel.yml`, created `.github/workflows/umbel-release-build.yml` (`queue`, `build`, clean-container `smoke` on PR/`merge_group`/`main`/`workflow_dispatch`/`workflow_call`) and `.github/workflows/publish-umbel.yml` (`umbel-v*` tag release publisher with `environment: name: umbel-release`, idempotent/fail-closed GHCR + GitHub Release `--prerelease --latest=false`, and `actions/attest-build-provenance`), registered `umbel-release-build.yml` in `scripts/ci/workflow-graph.mjs` & `scripts/sync-ci.mjs`, and ran `pnpm ci:sync`.

## Next (owner steps before R3)

- Create GitHub deployment environment `umbel-release` (maintainer required reviewer, admin bypass off, `umbel-v*` tags only) and extend admin-only immutable tag rulesets to `umbel-v*` (R1-2).
- Wait for auth profiles step U4 (`#3624`) to land on `main` (I2 already landed in `#3762`).
- Tag and publish `umbel-v0.1.0-preview.0` (step R3, maintainer-only).
