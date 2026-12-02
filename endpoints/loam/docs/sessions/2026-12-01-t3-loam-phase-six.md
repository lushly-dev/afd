# Phase 6 step 9, OCI image

- Date: 2026-12-01
- Area: phase 6, hosts and distribution
- Branch: `t3/loam-phase-six` ([#3721](https://github.com/lushly-dev/afd/issues/3721), under [#1545](https://github.com/lushly-dev/afd/issues/1545))

Added `endpoints/loam/packages/host/Containerfile` (and `Containerfile.dockerignore`), pinned to
`node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389` across
both stages, running as non-root `10001:10001` with `/opt/loam-host` isolated from `/app/dist`,
`HEALTHCHECK` via `loam-host health`, and OCI labels (`source`, `revision`, `version`, `licenses`,
without `io.modelcontextprotocol.server.name` per D112).

Added `endpoints/loam/packages/web/test/hosted/image/image.test.ts` (`pnpm -F @lushly-dev/loam-web test:image`,
`P6-I1`), wired `.github/workflows/loam.yml`'s `OCI image` job (`Build and run the image`), added
`'OCI image'` to `scripts/loam-exit-check.mjs`, added optional `docker` tool gating to
`scripts/affected.mjs` and `scripts/sync-ci.mjs`, and added Dependabot's `docker` entry for
`/endpoints/loam/packages/host`.

Verified locally on 2026-12-01 against `linux/amd64` Docker 29.10.1 (uncompressed rootfs 292.24 MB
under the 400 MB budget), `pnpm check:boundaries`, `pnpm check:ci`, `check-test-discovery.mjs`,
and `pnpm verify`.
