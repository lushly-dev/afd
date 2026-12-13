# Phase 7 specification: distribution and guides

Epic: [#4914](https://github.com/lushly-dev/afd/issues/4914).

| Field | Value |
| --- | --- |
| Phase | 7, distribution and guides ([architecture section 9](../../architecture.md#9-phases)) |
| Owner | Repository owner approves; the phase 7 owning agent writes and implements |
| Read first | [STATUS.md](../../STATUS.md), then the [architecture](../../architecture.md) (sections 4, 5 and 9), the [decision log](../../decisions.md) (D24, D32, D35, D42, D46, D47, D48, D57, D80, D109, D79, D147, D188, D189, D200, D205, D206, D213, D214, D218, D220, D225, D233 and D234), the [phase 1 specification](../1-plugin-contract/spec.md) (sections 2, 6, 8 and 10), the [first hosted release specification](../../first-hosted-release.spec.md) (sections 1 to 9 and its amendments) and the [trajectory](../../trajectory.md) (R4, R11) |
| Elevation | Exact artifacts, names, files, tests and pull requests. An implementing agent needs no further design decision; where it finds one, it stops and amends this document by pull request, as the earlier phases' steps did |

## Status

- **State:** **approved 2026-12-10**, under the owner's 2026-10-31 delegation (D24), with the owner's answers to
  section [12](#12-for-the-owner): question 10 on 2026-12-07, with section 1 approved by 2026-12-09, and questions
  1 to 9 on 2026-12-10. The owner took every recommendation.
  - Its decisions are D254 to D269 in the [decision log](../../decisions.md). The draft numbered nine of them D245
    to D253; `main` took those numbers while it was open, so they became D261 to D269 in the same order. D254 to
    D260 kept their numbers.
  - Step 1 began before this approval, on the owner's word of 2026-12-09: its state is in
    [STATUS.md](../../STATUS.md), and section 1 describes the code as it stood before that step.
  - Phase 6 exited on 2026-12-06 ([#4494](https://github.com/lushly-dev/afd/pull/4494)); phases 4 and 5 exited
    earlier. Nothing upstream blocks phase 7.
- **Last verified:** 2026-12-06 against `main` at `9e718dfa9`.
  - Read in the code: `first-party/Cargo.toml` (its `umbel` dependency has `default-features = false` and features
    `auth`, `cli` and `store-embedded`, so no `component` or `mounted` loader), `first-party/src/main.rs` (it never
    calls `HostBuilder::with_server_identity`, so `serverInfo` reports the host crate's name and version),
    `Cargo.toml` (the host's default features include both loaders; `umbel-sdk` by path), `sdk/Cargo.toml` and
    `sdk/src/component.rs:25` (the WIT is read from `../wit/umbel-plugin-1.1.0`, outside the crate),
    `src/commands/plugin_new.rs:47-51` (the scaffold's default dependencies are
    `git = "https://github.com/lushly-dev/afd"` with no `rev` or `tag`), `src/plugins/check.rs:197-228` (the
    `grants` check reads the catalog, not the kind), `src/cli/mod.rs` (`serve` takes `--stdio` or `--http`;
    `--workspace` is a global flag; `plugin-check` opens a workspace), `src/plugins/mod.rs` (`GRANTS`, the 18
    grants; the reserved `http` and `secrets`; the host domains), `src/plugins/skills.rs`,
    `src/commands/skill_list.rs` and `src/host/helpers.rs:93-105` (the host serves only plugin-shipped skills,
    filtered by space), `src/workspace/hosted.rs` and `config.rs` (`http.public_url`'s path equals `http.path`,
    which may not be `/`; the default `http.bind` port is 7410), `src/surfaces/http.rs` and `http/gateway.rs`
    (public routes per `auth.mode`), `store/src/lib.rs` (`STORE_TRAITS_VERSION` is 4),
    `adapters/hook/src/lib.rs` (`umbel-hook` has no `--version`), `bins/todo/src/main.rs` (the only worked
    compiled-plugin binary), `first-party/Containerfile`, `scripts/release-native.py` (`inspect_umbel_binary`,
    `:425-497`, hard-codes one target and exactly five files; one distribution per unit),
    `scripts/pack-umbel-release.py` (`TARGET_TRIPLE`, `:24`), `scripts/maturity.mjs` (the ladder, and `beta`
    refused with a prerelease version), `scripts/skill-profiles.mjs` (one canonical skill source, Botcore's),
    `scripts/release/inventory.json` (only `umbel-first-party` is admitted), `.github/workflows/`
    `umbel-release-build.yml`, `publish-umbel.yml` and `umbel.yml` (it ignores `endpoints/umbel/docs/**`; its
    `windows` job runs on schedule and dispatch only; macOS legs likewise; `plugin-isolation` refuses a pull request
    touching both `plugins/` and host code).
  - Ran, in a scratch workspace: the released `umbel-first-party` `0.1.0-preview.0` and a stock `umbel` debug build
    of 2026-11-27. With the hello component enabled, every command of `umbel-first-party` fails with
    `PLUGIN_KIND_UNAVAILABLE`; the stock `umbel` loads it and answers `hello greet`. `plugin new` outside a
    workspace fails with `WORKSPACE_NOT_FOUND`. Copying hello per phase 1 section 10.5 fails `plugin check` until
    `schemas/` is copied too.
  - Read in the documents: the architecture's phase 7 row, distribution layer (section 3), AFD prerequisites
    (section 6) and skills (section 8); the proposal's authoring and distribution paragraphs; D24, D32, D35, D46 to
    D48, D57, D79, D80, D109, D188, D189, D200, D205, D213, D214, D218, D220, D225, D233 and D234; the first hosted
    release specification's section 9 ("What stays in phase 7"); Loam's
    [phase 6 specification](../../../../loam/docs/phases/6-hosts/spec.md), sections 11.2 to 11.5; STATUS.md's
    follow-ups; the open Windows issues (#4479, #4130, #4065, #4283, #4465, #4029).
  - External facts are dated in the [trajectory refresh](#trajectory-refresh). No Rust was built for this
    specification.
- **Done:** [STATUS.md](../../STATUS.md) holds each step's state; step 1 is the only one begun at approval.

### Review response

Two independent reviewers read the first draft on 2026-12-06: Claude Opus 5.5 (`high`) and Gemini 4 Neon (`high`).
Both asked for a revision. Everything they raised is taken in this draft, and a focused re-review of the revision
(Claude Opus 5.5, `high`) found one blocker (cursors held by clients, now 1.6) and ten improvements, all taken:

| Raised | Where now |
| --- | --- |
| The exit trial would build against a tag that does not exist yet, and the guide-walk test swapped in local paths, so the newcomer's real dependency form was never tested | 9.1: the exit runs on a published preview, with one networked walk |
| A compiled scaffold taking `umbel` from git and `umbel-sdk` from crates.io would resolve two SDK crates (D218) | 5.3: both from the same git tag |
| `serve` needs `--stdio` or `--http`, and the workspace is the global `--workspace`; the image starts on an empty `/data` | 4.1, 4.4: corrected argument lists; `--init-if-empty` (2.4) |
| Collapsing to "version 1" collides with the existing version 1 of each shape; the rule for which shapes collapse was loose; D233's rewrite of old plugin events was missing | 1, and owner question 10 |
| `umbel.yml` ignores `docs/**`, so guide edits would not run the guide-walk test; macOS legs run on schedule only | 9.2 |
| The card's behaviour per `auth.mode` was unstated: mode `none` puts a token on every route (D32), mode `gateway` publishes no metadata (D109); `public_url` already carries `http.path`; preflights need `OPTIONS`; `allowed_hosts`; `serverInfo` reports the host crate | 4.2, 4.3, 2.1 |
| The skill projection has one canonical source today | 6.2, step 6 |
| Two crates on one tag track; publish order; `afd`'s release; `umbel-hook` has no `--version` and no inventory route | 5.2, 2.1, 2.3 |
| `plugin-check` opens a workspace, so the compiled host binary's check fails outside one; `plugin-isolation` refuses steps 1 and 5 as one pull request | 7.5, 11 |
| Question 1 changes the trust model; the hosted opt-out loosened D205 | 2.1, question 1 |
| Leaving preview: `beta` already promises no breaking change outside a minor below 1.0, `maturity.mjs` refuses `beta` with a prerelease version, and `pnpm maturity:sync` must run | 8, question 9 |
| AFD first: the server card is a generic MCP server feature, and the architecture planned `cargo-dist` | 4.2 (AFD step 8a), D258 |
| The trial could be gamed; quickstart blocks could be skipped; the macOS x86_64 slice never ran | 9.3, 7.3, 3.2 |
| Factual drift: store traits are at version 4; `umbel-embed` is not linked by default; `umbel-bench` is not in the inventory; the default port is 7410 | 1, 2.3, 3.3 |
| PostgreSQL on Windows had no home; scaffold lockfiles | 10, 5.3 |

## What this phase serves

The phase 7 row of the architecture:

> Binaries, bundle, image, registry entry, server card and the well-known catalog file; authoring skills and guides
> for plugins, connectors and packs. One preview binary and image come before phase 6's exit (D234).

Its exit criterion: *a newcomer builds and loads a plugin from the guide alone.*

The row asks this specification to settle three things:

| Item | Where |
| --- | --- |
| Artifact set | 2, 3, 4 |
| Guide structure | 7 |
| Which skills the host emits | 6 |

It also takes up what earlier phases deferred to it:

| Deferred item | From | Where here |
| --- | --- | --- |
| One version of each shape, and its migrator ([#1931](https://github.com/lushly-dev/afd/issues/1931)) | D200, D213 ("their own step at the start of phase 7"), D233, D234 (F2) | 1 |
| Which binaries ship (`umbel`, `umbel-first-party`, `umbel-knowledge`, `umbel-memory`, `umbel-hook`) | D57, D80; phase 2 section 13; phase 3 section 13 | 2 |
| Builds with `store-postgres` | Phase 6 section 1; first hosted release section 9 | 2.2 |
| Other platforms, and the multi-architecture image | First hosted release section 9 | 3 |
| Windows in the suite: key files, locks and signals; PostgreSQL on Windows | Phase 0 follow-up of 2026-10-31; phase 6 section 10; D147 | 3.4, 10 |
| Publishing `umbel-sdk` | D218 ("the maintainer's decision, at phase 7") | 5 |
| Authoring skills declared in `skills/exports.json` | Phase 1 section 10.4; architecture section 8 | 6 |
| A server card, the well-known catalog file and a registry entry | R11; phase 5 section 15; D220 (U3) | 4 |
| A desktop bundle | Architecture section 3; first hosted release section 9 | 4.4 |
| Distribution through `cargo-dist` | Architecture section 6 (AFD prerequisites), proposal | D258 |
| A precompiled component cache | Phase 1 follow-up of 2026-11-01 | 10 (measured in step 3, decided after) |

| Principle | How phase 7 serves it |
| --- | --- |
| 1. Empty host | The released binary gains the component and mounted loaders, so a plugin needs no rebuilt host (D262). The first-party plugins stay plugins |
| 3. One registry, every surface | The host's own skills are served on the same three paths as a plugin's (6) |
| 5. Content lives in the workspace | Discovery documents are off unless the deployer turns them on (4.2, 4.3); nothing in an artifact names a deployment |
| 9. Stored content is untrusted input | Guides tell authors that commands read untrusted content, and the mounted guide repeats D205 (7) |
| 12. Agent-first | Every guide step is a command the guide-walk test runs (9); the authoring skill and the guide come from one source (6.3) |
| 15. AFD first | The server card is a generic MCP server feature, so it lands in AFD's Rust server first and Umbel configures it (4.2, step 8a). Distribution stays Umbel's own route, not `cargo-dist` (D258) |

Decisions served: D24, D32, D35, D42, D46, D47, D48, D57, D80, D109, D188, D189, D200, D205, D213, D214, D218,
D220, D233 and D234, and the decisions D254 to D269. It also relies on D79, D147, D206 and D225. O1 (the first external integration) stays open: the connectors
guide documents the patterns that exist and names the gap (7.6).

## Trajectory refresh

Refreshed 2026-12-06 against primary sources. **Nothing found changes the architecture.** Five findings shape the
design: a server card must carry `version`; the catalog file's current version is `0.9`, not `1.0`; the registry
reads an image's name label from each platform's image configuration; a desktop bundle cannot choose a binary by
CPU architecture; and Claude Desktop on macOS currently unpacks a bundle without the execute bit.

| Row | Checked against | Finding on 2026-12-06 | Effect on phase 7 |
| --- | --- | --- | --- |
| R11, server cards (new W21) | [SEP-2127](https://modelcontextprotocol.io/seps/2127-mcp-server-cards); [`ext-server-card` `schema.ts`](https://github.com/modelcontextprotocol/ext-server-card/blob/main/schema.ts) (last commit `28db12c9`, 2026-11-19); [extensions overview](https://modelcontextprotocol.io/extensions/overview) | The SEP is Final (merged 2026-10-06); the extension is at stage Beta. Required: `$schema`, `name`, `version`, `description`. Served at `<streamable-http-url>/server-card`, `application/mcp-server-card+json`, with four CORS headers (`Access-Control-Allow-Origin: *`, `-Methods: GET`, `-Headers: Content-Type, If-None-Match`, `-Expose-Headers: ETag`). The `$schema` URL answers 404 | The card carries the binary's version (4.2). The schema is vendored at a pinned commit with its SHA-256. Loam's card already sends all four headers, and an empty `version` |
| R11, the catalog file (new W22) | [AI Catalog specification](https://github.com/Agent-Card/ai-catalog/blob/main/specification/ai-catalog.md); [v0.9.0](https://github.com/Agent-Card/ai-catalog/releases/tag/v0.9.0) (2026-11-22); `ext-server-card` `docs/discovery.md` | `/.well-known/ai-catalog.json`, `application/ai-catalog+json`; v0.9.0 is a release candidate whose documents say `"specVersion": "0.9"`, "not an alias for v1.0". Identifiers `urn:air:{publisher}:{name}[:{kind}]` | The catalog says `0.9` (4.3) until a 1.0 is published; Loam's section 11.5 now says `0.9` as well ([#4909](https://github.com/lushly-dev/afd/issues/4909), [#5025](https://github.com/lushly-dev/afd/pull/5025)) |
| R11, the registry (new W23) | [Registry package types](https://modelcontextprotocol.io/registry/package-types), [authentication](https://modelcontextprotocol.io/registry/authentication) and [GitHub Actions](https://modelcontextprotocol.io/registry/github-actions) pages; the registry's `server.json` CHANGELOG; `internal/validators/registries/oci.go` | Preview, "breaking changes or data resets may occur". Newest schema `2025-12-11`. An `oci` package is checked anonymously by reading the `io.modelcontextprotocol.server.name` label from the image configuration of the platform it resolves. GitHub OIDC grants `io.github.<repository_owner>/*` to any workflow of that owner. Publisher releases are frequent (v1.8.23 on 2026-12-06) and signed | The label is set in the Containerfile for every platform (3.3). The publish job runs in a protected environment with a pinned, verified publisher (4.1). Publishing is the maintainer's step |
| Desktop bundles (new W24) | [`modelcontextprotocol/mcpb`](https://github.com/modelcontextprotocol/mcpb) `MANIFEST.md` and `src/shared/constants.ts`; issues [#10](https://github.com/modelcontextprotocol/mcpb/issues/10) and [#294](https://github.com/modelcontextprotocol/mcpb/issues/294); [Claude's MCPB page](https://claude.com/docs/connectors/building/mcpb) | Latest manifest version `0.4`, default `0.3`; `type: "binary"` with `platform_overrides` by OS; no CPU-architecture field; on macOS, Claude Desktop unpacks files at mode 0600, so a binary server fails with `EACCES` (#294, open since 2026-07-16). Claude Desktop is the only confirmed client, and its directory no longer accepts bundles | The bundle carries a universal macOS binary (3.1) and is built and tested, but published only once an install on each platform passes (4.4, owner question 4) |
| Release runners and targets (new W25) | [actions/runner-images](https://github.com/actions/runner-images) README; GitHub changelogs of 2025-08-07 and 2026-01-29 (Arm64 runners); [Rust 1.90.0](https://blog.rust-lang.org/2025/09/18/Rust-1.90.0/) | Native runners: `ubuntu-24.04-arm`, `macos-15` and `macos-26` (Arm), `macos-15-intel`, `windows-2025`. `macos-13` retired 2025-12-04, `macos-14` 2026-11-02. `x86_64-apple-darwin` is Tier 2 with host tools since Rust 1.90 | A native matrix, no `cross`. macOS ships one universal binary built on an Arm runner, smoke-tested on both (3.1, 3.2) |
| Code signing (new W26) | Apple, [Notarizing macOS software](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution); Microsoft Learn, [code signing options](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options) (updated 2026-11-10) | Developer ID software must be notarized; a standalone binary cannot carry a stapled ticket. An unsigned Windows executable meets a strong SmartScreen block on files with the mark of the web | Both identities are the owner's (owner question 3). Without them, archives ship unsigned, verified by checksum and attestation (3.5) |
| Multi-architecture images | [Docker multi-platform builds](https://docs.docker.com/build/ci/github-actions/multi-platform/); [`actions/attest`](https://github.com/actions/attest) v4.2.2 | Build each platform on its native runner and merge a manifest list; `actions/attest` replaces `attest-build-provenance` for new work and needs `artifact-metadata: write` | The image is a two-platform index, attested by its index digest (3.3) |
| R4, skills | Phase 1's refresh; W16 | Unchanged: Skills over MCP, resources, and export | The host's own skills use the same three paths (6) |
| W1 to W20 | Not re-checked | Phase 6's refresh of 2026-11-09 stands for W19 and W20; none bears on distribution | None |

## Terms

These enter the [glossary](../../architecture.md#12-glossary).

- **Release archive:** the per-platform archive of one release: `umbel-<version>-<target>.tar.gz` (`.zip` on
  Windows) holding the two binaries, `LICENSE` and `README.md`.
- **Host skill:** a skill the binary itself ships, served beside plugins' skills (6.1).
- **Guide:** a page under `endpoints/umbel/docs/guides/` whose every command block the guide-walk test runs (7, 9).
- **Discovery document:** the server card or the catalog file, served without a bearer token (4.2, 4.3).
- **Leaving preview:** the first release whose maturity is not `preview` (8).

## 1. One version of each shape (D213, D233, [#1931](https://github.com/lushly-dev/afd/issues/1931), owner question 10)

Step 1 of this phase is D213's step, as D213 wrote it; this section adds what D233 and D234 changed and what the
release needs from it.

1. **Which shapes collapse.** Every shape `src/versions.rs`'s `SCHEMA_SURFACES` lists with more than one version a
   deployment reads. On `main` at this specification's date that is the configuration (versions 1 to 9), the
   plugin manifest (1 to 8), the provenance envelope, events, proposals, principals, memory records, locators and
   cursors; the step's pull request prints the table from `SCHEMA_SURFACES` and checks it against this list. A
   shape with one version is untouched: task records and person decisions list one version there, and their older
   records keep migrating at open. The store schemas
   inside SQLite files (`store.sqlite3` version 6 and the others the preview's release note lists) are not in
   that table: they keep their numbers and their migrate-at-open path (D214).
2. **The number each collapsed shape takes (D259, owner question 10). Recommended:** the next number after the highest that shape has
   (configuration 10, manifest 9, and so on), not 1. D200 said "one version 1", but D234 ended the premise that
   nothing outside the repository reads these versions: a preview workspace holds `config_version = 9`, and every
   shape still has a version 1 on disk. A new version 1 would be indistinguishable from the old one, so neither the
   host nor the migrator could tell which a file is. The substance of D200 stays: the host reads exactly one
   version of each shape. This amends D200's wording and is the owner's (question 10).
3. **Fixtures (D213 (2), D234 F2).** One frozen fixture workspace per old version of each shape, and one for
   `0.1.0-preview.0` as released, plus any later preview. The preview fixture is generated by the released
   binary, not by the current host, so it holds the bytes deployers have.
4. **The migrator.** `umbel workspace migrate backup=<dir>` (CLI only, operator), with D213's rules: it takes
   `workspace-backup` first (D214 (3)) into `backup`, migrates, and a test reads each migrated fixture through the
   one-version host. A second run is a no-op. An unknown or newer version is refused with
   `WORKSPACE_VERSION_UNKNOWN` and a suggestion, and the workspace is left untouched. The host refuses to open a
   workspace holding an old version and names the command (`WORKSPACE_MIGRATION_REQUIRED`).
5. **Old plugin events (D233).** The migrator applies D233's read rule as a rewrite: a plugin event of version 3
   whose access is exactly `["space"]` becomes its writer's alone in the collapsed version, so pre-#3296 `ideas`
   events are not re-exposed. Versions 0, 1, 2 and 4 migrate as written. A fixture holds such an event, and a test
   asserts that after migration only its writer reads it.
6. **Cursors held by clients.** A cursor string (versions 0 and 1 today) is handed to callers, so the migrator
   cannot rewrite the ones they keep. After the upgrade the host refuses an old cursor with the existing
   `INVALID_CURSOR`, whose suggestion for this case says the cursor predates the upgrade and to list again without
   one. It is not translated: a preview deployment's clients restart a listing once, and the release note says so.
   The host's own cursor files (`cursor-file`) are workspace data and are migrated.
7. **Plugin manifests.** A plugin's manifest is the author's file, not the deployer's: the migrator does not
   rewrite it. `plugin check` and the loader refuse an old manifest version with `MANIFEST_VERSION_RETIRED` and a
   suggestion naming `umbel plugin manifest-upgrade path=<dir>`, which prints the difference and writes the
   current version only with `write=true`. The first-party plugins' and the scaffolds' manifests move to the
   current version in the same pull request.
8. **Surfaces.** `architecture.json`'s Umbel surfaces become one entry per shape, generated as D213 (3) says.
   `store-traits-1` on `umbel-store`, stale since the traits moved on (`STORE_TRAITS_VERSION` is 4), is generated
   from that constant.
9. **What the release note says.** The first release after the collapse states that a preview workspace must be
   migrated, names the command and the backup it takes, and says a downgrade needs that backup.
10. **Amendment of 2026-12-09: three pull requests and four design points (owner).** Relayed from the owner
    through Focus on 2026-12-09, after the collapse's first attempt found points this section left open. Section 1
    was approved by the same day; question 10 was answered on 2026-12-07, as the next number after each shape's
    highest.
    - **Three pull requests, not one.** Step 1's collapse lands in three: (a) configuration 10 and manifest 9,
      `plugin manifest-upgrade`, and the migrator's backup, no-op and refusal paths; (b) events, envelopes,
      proposals and memory records, with item 5's rewrite; (c) cursors, locators and principals. The fixtures
      pull request ([#4650](https://github.com/lushly-dev/afd/pull/4650)) came before all three.
    - **Cursors and locators.** Today each has two forms, chosen by the caller (`Presenter::of`): the plain
      `v0:<space>:<seq>` cursor and locator 1 for process callers and the operator, the sealed `v1.<token>`
      cursor and locator 2 for every other caller. The collapsed version keeps both forms under new prefixes, so
      who gets which is unchanged; item 6's refusal applies to both old forms.
    - **Envelopes and the store traits.** One envelope version means a change to the store traits and their
      conformance suite, so `STORE_TRAITS_VERSION` moves from 4 to 5. The migrator rewrites embedded spaces only.
      A space on another backend (PostgreSQL, whose rows are sealed with the row bound in) is refused, the
      workspace left untouched, with an error naming the backend and a suggestion; no preview shipped PostgreSQL.
    - **Archives and backups made before the collapse.** A `workspace-backup` or `store-backup` taken before it
      is brought forward by restoring it and running `workspace migrate`. `store-restore` refuses a space archive whose
      items hold an old version, with a suggestion naming that route.
    - **The journal.** After its backup, the migrator rewrites only a journal line's `dev.umbel/` envelope keys
      (`provenance`, `authority` and `delegation`) and its event version, and adds one host-only key,
      `dev.umbel/bare-principal`, to a line of event version 0, so a rebuild re-projects the collapsed versions.
      Nothing else in a line changes.
    - **Old values.** Each collapsed version accepts every old value as written (an open authority, an optional
      assurance, a bare principal, an empty access meaning no reader). Today's stricter rules apply only to what
      the host writes from now on, checked at write time.

    The last point, and the journal keys beyond the stamps, are the owner's decisions of the same day on pull
    request (b) ([#4869](https://github.com/lushly-dev/afd/pull/4869)).

## 2. The artifact set (owner questions 1 and 2)

### 2.1 Binaries (D261, D262)

| Binary | Ships | Contents |
| --- | --- | --- |
| `umbel-first-party` | Yes, in every release archive and the image | The host with the seven first-party plugins, **plus the `component` and `mounted` loaders** (D262) |
| `umbel-hook` | Yes, in every release archive; not in the image | The capture hook (D79). The setup skill and the README already assume it |
| `umbel` (stock, no plugins) | No | Built from source by authors who want an empty host; the guide does not need it (D262) |
| `umbel-knowledge`, `umbel-memory` | No | Development binaries of `umbel-first-party`; kept, not released (D57, D80). They gain the loaders with it |
| `umbel-todo`, `umbel-bench`, fixtures | No | Examples and test tools |

**D261.** A release is one tag, `umbel-v<version>`, with one archive per platform (section 3), one image, the
checksums and their attestations. It keeps D234's route (`github-release-oci`), environment (`umbel-release`) and
signer workflow (`publish-umbel.yml`). `umbel-hook` ships inside `umbel-first-party`'s archive: the archive is that
unit's distribution. `umbel-hook`'s crate stays a quarantined unit with no route of its own, its inventory
authority text says its binary ships in `umbel-first-party`'s archive, and a test holds its Cargo version equal to
`umbel-first-party`'s. `umbel-hook` gains `--version` (and `-V`), printing `umbel-hook <version>` and exiting 0
without recording anything; today an unknown argument is a tolerated failure, which a smoke test could not tell
from success.

**D262 (trust model, owner question 1).** `umbel-first-party` turns on its host's `component` and `mounted`
features. Today the only released binary refuses the two kinds of plugin a newcomer can build without rebuilding
the host; this is the exit criterion's precondition. It adds the wasmtime runtime (components are the
grant-limited, sandboxed route, D205 (1)) and the mount loader (which spawns processes and opens HTTP connections
that `umbel.toml` names) to every released binary. Two rules come with it:

- **In hosted modes (`auth.mode` `oauth` or `gateway`), a stdio mount is refused** at load with
  `PLUGIN_MOUNT_UNSANDBOXED`, with no opt-out in this phase. That carries out D205 (1) ("hosted deployments should
  not allow stdio mounts until then") now that a released binary can mount. HTTP mounts are unaffected. An opt-out
  waits for D205 (3)'s sandboxing or a separate owner decision.
- **`serverInfo` names the binary.** `first-party/src/main.rs` calls
  `HostBuilder::with_server_identity("umbel-first-party", <its version>)` (D206). `serverInfo`, the card and the
  registry entry then carry the same `version`; their names differ by design (`serverInfo.name` is the binary,
  the card's and the entry's `name` is the registry name `io.github.lushly-dev/umbel`), and a test checks both
  fields.

The binary grows by the wasmtime runtime; step 3 measures it and the release note states the size.

### 2.2 PostgreSQL (D263, owner question 2)

**Recommended:** the Linux and macOS archives and the image are built with `store-postgres`; the Windows archive is
not (phase 6 section 10 left PostgreSQL on Windows out, and nothing tests it there; section 10 here). `tokio-postgres`
is pure Rust, and `cryptoki` loads the PKCS#11 library the deployer names at run time, so the feature adds no
system dependency; it adds size, which the release note states. A workspace that declares no PostgreSQL space opens
no connection and loads no PKCS#11 library. The alternative, a second `-postgres` archive per platform, doubles the
matrix and the smoke tests for a choice the configuration already makes.

### 2.3 What stays unreleased

`umbel-store` and `umbel-sdk` are the only crates this phase may publish (section 5). Every other `umbel-*` crate
stays `publish = false` and quarantined, including the host crate `umbel`: an author of a compiled plugin depends
on it by a pinned git tag (5.3). The workspace crates the inventory does not list (`umbel-embed`, `umbel-process`,
`umbel-windows`, `umbel-plugin-components`, `umbel-plugin-ideas` and `umbel-bench`; `umbel-embed` is optional and
not linked by default) get quarantined inventory units and `architecture.json` units in step 2, so `pnpm check`
sees every crate a release could contain.

### 2.4 `serve --init-if-empty`

`serve --stdio --init-if-empty` runs `init` first when the workspace directory is empty or missing, then serves.
The directory is `--workspace` if given, else `UMBEL_WORKSPACE`; with neither it is refused, and it never searches
upward (today `init` ignores `UMBEL_WORKSPACE`, so this reads it for `--init-if-empty` only).
It is refused with `--http` (a hosted workspace is configured, not defaulted), and it refuses a directory that
holds files but no `umbel.toml` (`WORKSPACE_NOT_EMPTY`), so it never writes into someone's folder. The image's
registry entry (4.1) and the bundle (4.4) use it.

### 2.5 Shapes that change after the collapse

The `origin` field (6.1), `[skills] host` (6.1), `[discovery]` (4.2, 4.3) and `--init-if-empty` (2.4) land after
step 1. Until the step 9 preview is tagged, each is an additive change to the collapsed version, which no release
has shipped (D188, D234), so it takes no new number; every one of them must merge before that tag. A change after
the tag takes a new version as usual.

## 3. Platforms, archives and the image (D264, owner question 3)

### 3.1 Targets

| Target | Build runner | Archive | Notes |
| --- | --- | --- | --- |
| `x86_64-unknown-linux-gnu` | `ubuntu-24.04` | `.tar.gz` | glibc 2.39 floor, as the preview |
| `aarch64-unknown-linux-gnu` | `ubuntu-24.04-arm` | `.tar.gz` | glibc 2.39 floor |
| `universal-apple-darwin` | `macos-15` | `.tar.gz` | `aarch64-apple-darwin` and `x86_64-apple-darwin` built on the Arm runner and joined with `lipo`; one archive serves both Macs and the bundle (4.4) |
| `x86_64-pc-windows-msvc` | `windows-2025` | `.zip` | No `store-postgres` (2.2); `umbel-hook.exe` included; only once 3.4 holds |

`musl` and Windows on Arm are not built. Each archive holds `umbel-first-party`, `umbel-hook` (with `.exe` on
Windows), `LICENSE` and `README.md` at its root, and is named `umbel-<version>-<target>`. The preview named its
archive after the binary (`umbel-first-party-…`); from this phase it carries both binaries, so it takes the
family's name, and the release note says so.

### 3.2 Build and smoke

- `umbel-release-build.yml` becomes a matrix over 3.1's targets. Each leg builds with `--locked --release`, packs,
  and uploads its archive and `.sha256`. A final job writes one `SHA256SUMS` over all archives.
- Each archive is smoke-tested on a native runner, outside any container: checksums; `--version` of both binaries,
  each checked against the exact expected line; `init`; `workspace doctor` healthy; the hello component (built in
  the same workflow for `wasm32-wasip2`) loads and answers `hello greet`. The universal macOS archive is
  smoke-tested on `macos-15` and on `macos-15-intel`, so both slices run. The Linux legs repeat the preview's
  container smoke on their image platform.
- `scripts/pack-umbel-release.py` and `scripts/release-native.py` take the target list from one table,
  `scripts/release/umbel-targets.json`, instead of the constants they hold today (`TARGET_TRIPLE`,
  `verify_x86_64_elf`, the exact five-file rule). The inspection checks each archive's executable format against
  its target (ELF x86-64 and AArch64, Mach-O universal with both slices, PE32+ x86-64) and its set of files
  against the table.

### 3.3 The image

- A two-platform index, `linux/amd64` and `linux/arm64`, each built natively from its Linux archive's binary (the
  Containerfile still never compiles). The merge job creates the index; `actions/attest` attests the index digest
  with `push-to-registry: true`. The release note gives the index digest and `gh attestation verify` for it.
- The Containerfile gains `LABEL io.modelcontextprotocol.server.name="io.github.lushly-dev/umbel"` (the registry
  reads it from each platform's configuration) and `EXPOSE 7410` (the default `http.bind` port). No
  `HEALTHCHECK`: the image carries no HTTP client, and an orchestrator probes the `/health` route the hosted modes
  already serve without a token.
- `release-native.py`'s single-`amd64` rules (`verify_oci_config`, `resolve_amd64_manifest_descriptor`) become
  per-platform checks over the index, each proving its binary is byte-identical to its archive's.

### 3.4 Windows in the suite (D265)

A Windows archive ships only when Windows is tested on every pull request that touches Umbel, not only on the
schedule and on dispatch. Before a release includes a Windows archive:

1. The open Windows issues are closed: [#4479](https://github.com/lushly-dev/afd/issues/4479),
   [#4130](https://github.com/lushly-dev/afd/issues/4130), [#4065](https://github.com/lushly-dev/afd/issues/4065),
   [#4283](https://github.com/lushly-dev/afd/issues/4283) and [#4465](https://github.com/lushly-dev/afd/issues/4465).
2. `umbel.yml`'s `windows` job runs on pull requests and in the merge queue for Umbel paths, with the workspace's
   tests minus the PostgreSQL ones ([#4029](https://github.com/lushly-dev/afd/issues/4029) is the queue part).
3. The STATUS.md Windows follow-up's open items are done: the doctor checks `state.keys` and
   `stores.memory_modes` on Windows; key files, the token and the stores get a narrowed ACL; a test shows a
   console interrupt stops `serve --http`.
4. The deploy guide states D225's Windows fact: exclude `state/` from real-time scanning, or `/mcp` stays near
   100 to 150 calls a second.

If these are not done when the rest of the phase is, the release leaves Windows out and says so; the exit
criterion does not need Windows.

### 3.5 Signing and verification

Archives are verified the way the preview's are: `SHA256SUMS` and a GitHub build-provenance attestation per
archive, pinned to `publish-umbel.yml` and the tag. With the owner's signing identities (owner question 3), the
macOS binaries are signed with a Developer ID and the hardened runtime and notarized (submitted as a ZIP; a
standalone binary cannot be stapled, so a first run checks online), and the Windows executables are signed with
the owner's certificate or Artifact Signing account. Without them, archives ship unsigned and the install guide
says how each platform treats an unsigned download: install with `curl` or `gh release download`, or clear the
quarantine attribute, after verifying the checksum and the attestation. No agent creates, exports or holds a
signing credential; the signing step runs only in the `umbel-release` environment.

## 4. Registry entry, server card, catalog file and bundle

### 4.1 Registry entry (D266, trust model, owner question 5)

- `endpoints/umbel/first-party/server.json`, schema `2025-12-11` (vendored with its SHA-256, as Loam's), name
  `io.github.lushly-dev/umbel`, `title` "AFD Umbel", the description from the Containerfile, `version` the
  release's, `repository` this repository with `subfolder` `endpoints/umbel`, and packages:
  - `oci`, `ghcr.io/lushly-dev/umbel-first-party:<version>`, transport `stdio`, `runtimeArguments` mounting a named volume
    (`-v umbel-data:/data`, so the workspace outlives each session instead of landing in a fresh anonymous
    volume), and `packageArguments` `["serve", "--stdio", "--init-if-empty"]`. The image's
    `UMBEL_WORKSPACE=/data` names the workspace; an empty volume is initialized on first start (2.4).
  - `mcpb`, the bundle's release-asset URL and `fileSha256`, only when the bundle publishes (4.4).

  It describes the artifact, never a deployment: the registry holds no private server.
- A unit test validates it against the vendored schema and checks name, version and image against
  `inventory.json` and the Containerfile label.
- Publishing is a `publish-umbel.yml` job, `registry`, in the `umbel-release` environment, with `id-token: write`.
  It runs only on a tag with no prerelease part (it fails closed on any `-` in the version), downloads a pinned
  `mcp-publisher` release and verifies it with cosign against the exact certificate identity
  (`https://github.com/modelcontextprotocol/registry/.github/workflows/release.yml@refs/tags/<pinned version>`)
  and issuer (`https://token.actions.githubusercontent.com`), then runs `login github-oidc` and `publish`.
- **Residual risk, stated for the owner.** GitHub OIDC grants all of `io.github.lushly-dev/*` to any workflow of
  the organization, in any of its repositories. The environment gate and a repository check that refuses
  `mcp-publisher` in any other workflow of this repository protect this repository only. The alternative is a
  domain namespace (for example `dev.afd/umbel`) proved by a DNS TXT record or an HTTP key file, which binds
  publication to a key the owner holds instead of to the organization (question 5).

### 4.2 Server card (D267, trust model, owner question 6; AFD first)

- **AFD first (step 8a).** The card is a generic MCP server feature. AFD gains `spec/server-card.md` and the Rust
  server's support: an optional `ServerCard` configuration on the `server` feature that serves the card under the
  MCP path, with the headers, caching and validation below. Umbel configures it; Loam's TypeScript host keeps its
  own until a parity item brings TypeScript level. No Umbel code renders the card.
- **Where.** `GET` and `OPTIONS` at `<http.path>/server-card` (`OPTIONS` answers `204` with the CORS headers),
  `application/mcp-server-card+json`. **Off by default**; `[discovery] server_card = true` turns it on.
- **Which modes.** Only `auth.mode = "oauth"`. It is refused at configuration load in mode `none`, where D32 puts the
  token on every route and a card with `Access-Control-Allow-Origin: *` on a loopback address would let any web
  page detect a local Umbel; and in mode `gateway`, where the gateway in front owns what is public and Umbel
  publishes no metadata (D109). The refusal names the mode.
- **What it changes.** In mode `oauth`, the card joins `/health` and the protected-resource metadata (D109) as
  routes that answer without a bearer token, behind the same body limit, per-IP limit and `allowed_hosts` check.
  The card and the catalog file (4.3) are the only routes with `Access-Control-Allow-Origin: *`, and their
  preflights are the only preflights answered without a token; D220 (U1) stands for every other route. D220 says
  relaxing U1 needs a decision amending D32: D267 is that decision, for these two routes.
- **Contents.** `$schema` (the extension's URL), `name` `io.github.lushly-dev/umbel`, `version` equal to
  `serverInfo.version` (2.1), `description` fixed in the binary, `title`, `repository`, and one remote
  `{type: "streamable-http", url: http.public_url, supportedProtocolVersions}` with the versions the server
  negotiates (`public_url` already carries `http.path`). It names no workspace, space, plugin, command, person or
  deployment.
- **Caching.** `Cache-Control: public, max-age=3600`, an `ETag` over the bytes, `304` on a matching
  `If-None-Match`.
- **Validation.** A unit test validates it against the extension's `schema.json`, vendored at commit `28db12c9`
  with its SHA-256.
- D220 (U3) said a card might replace Loam's first-party `umbel` app manifest. It does not here: the card names no
  plugin, which that manifest needs. #1208 stays where it is.

### 4.3 Catalog file (D267)

`/.well-known/ai-catalog.json`, `application/ai-catalog+json`, served at the origin's root like the
protected-resource metadata, off by default; `[discovery] catalog = true` turns it on and requires `server_card`,
so it exists only in mode `oauth`. One entry: `identifier` `urn:air:lushly-dev:umbel:mcp`, `type`
`application/mcp-server-card+json`, `url` the card's absolute URL. `specVersion` `"0.9"` until AI Catalog 1.0 is
published; the change is one constant and its test. The same headers, caching and limits as the card.

### 4.4 Desktop bundle (D268, owner question 4)

- `umbel-<version>.mcpb`, manifest version `0.3`, `server.type` `binary`, `mcp_config.command`
  `${__dirname}/bin/umbel-first-party`, `args`
  `["--workspace", "${user_config.workspace}", "serve", "--stdio", "--init-if-empty"]`, with `platform_overrides`
  for `win32` and `darwin` pointing at each platform's binary; `compatibility.platforms` `["darwin", "win32"]`
  (Claude Desktop's platforms). macOS uses the universal binary, so the missing architecture field does not
  matter. One `user_config` option, `workspace`, of type `directory`.
- Built and inspected in `umbel-release-build.yml` on every run (the manifest validated against the vendored MCPB
  schema; `mcpb info`). Published as a release asset only after a manual install passes on macOS, and on Windows
  when the release has a Windows archive (otherwise `platform_overrides` and `compatibility.platforms` name
  `darwin` only), recorded in the release's verification note. While [mcpb#294](https://github.com/modelcontextprotocol/mcpb/issues/294)
  breaks binary servers on macOS, the release publishes no bundle (owner question 4).
- The bundle is signed with `mcpb sign` only with the owner's certificate (3.5).

## 5. The SDK and what an author depends on (D269, owner question 7)

### 5.1 Making `umbel-store` and `umbel-sdk` publishable

- The WIT worlds move into the SDK crate (`sdk/wit/umbel-plugin-1.0.0`, `sdk/wit/umbel-plugin-1.1.0`); the host
  reads them from there, so there is one copy. The same pull request moves the `wit_bindgen` paths of
  `tests/fixtures/components/*` and `tests/it/schemas.rs`, and adds `sdk/wit` to `plugin-isolation`'s host pattern
  in `umbel.yml`, which today matches `^endpoints/umbel/(src|wit|schemas)/`.
- `umbel-store` gets `version` beside `path` wherever it is a dependency, so `cargo package` works; `umbel-sdk`
  depends on it by version and path.
- The SDK's `mounted` feature depends on `afd` by version and path, so a published SDK resolves the published
  `afd` crate (`rust-v*` track). The `afd` release that carries what the SDK needs comes first; it is a
  maintainer's step on its own track.
- `umbel_sdk::testing` (feature `testing`): an in-memory `Cx` implementing every grant family's trait, with a
  builder for spaces, packs, configuration and a fixed clock, so a plugin's unit tests need no host crate.
- `cargo package -p umbel-store -p umbel-sdk` runs in `umbel.yml`, so a change that breaks packaging fails before
  a release.

### 5.2 Publication

**Recommended:** publish `umbel-store` and `umbel-sdk` to crates.io when Umbel leaves preview, each on its own tag
track and inventory unit with the `crates-tag` route (`umbel-store-v<version>`, `umbel-sdk-v<version>`), because
`release-native.py` keeps one distribution and one `.crate` per unit. They keep their own versions (the SDK is
0.2.0 and follows D218's policy; `umbel-store` starts at 0.1.0). The order is `afd` (if the SDK needs a newer one),
then `umbel-store`, then `umbel-sdk`. The publish workflow is `publish-rust.yml`'s route generalized to these units,
in step 5c. Setting up crates.io trusted publishing for the two names, the tags and every upload are the
maintainer's steps. Until then, and if the owner declines, scaffolds use the git form pinned to the release tag
(5.3).

### 5.3 What `plugin new` writes

| Kind | Dependencies written | Tests |
| --- | --- | --- |
| `component` | `umbel-sdk` from crates.io at the binary's SDK version, features `component` and `testing`; before publication, `git` + `tag = "umbel-v<version>"` | Unit tests through `umbel_sdk::testing`; `umbel plugin check` boots the built `.wasm` in the released binary |
| `compiled` | `umbel` **and** `umbel-sdk` both by `git` + `tag = "umbel-v<version>"` (one source, so one SDK crate, D218); `umbel` with `cli`, `store-embedded`, `component` and `mounted`; a `host/` binary crate (5.4) | `TestHost::compiled` (feature `testkit`), as today |
| `mounted` | `umbel-sdk` with `mounted` (as `component` for its source) | A starter server (Rust, through `serve_mounted`), so the scaffold runs; the guide points at AFD's TypeScript and Python servers for other languages |
| `pack` | None | `plugin check` |

The tag is the binary's own release tag, so a scaffold always builds against the host that wrote it. No scaffold
writes an unpinned git dependency again; a test checks every template for one. `umbel_path=` stays, for work inside
the repository. The scaffold's README tells the author to commit `Cargo.lock`; the guide says why.

### 5.4 The compiled plugin's host binary

The compiled scaffold gains `host/` (`host/Cargo.toml`, `host/src/main.rs`): `umbel::cli::run` with
`HostBuilder::with_compiled(<plugin>)` and the plugin's `CompiledPlugin` adapter, the loaders on, named
`umbel-<id>`. It is `bins/todo/src/main.rs`'s pattern made into a template. The scaffold test builds it and runs
`umbel-<id> plugin check path=..` with `boot` passing instead of skipped, which needs 7.5's fix to `plugin-check`.

## 6. The skills the host emits (D254)

### 6.1 Host skills

The binary ships two skills of its own, served on the three paths of R4 beside plugins' skills:

| Skill | For | Source |
| --- | --- | --- |
| `setup-umbel` | An agent setting up a local instance for a person | Today's `skills/setup-local/SKILL.md`, renamed (verb-noun) and moved under `src/skills/` |
| `build-umbel-plugins` | An agent writing a plugin | Written in step 6 from the guides (6.3) |

- **Visibility.** A host skill holds no workspace data, so every caller sees it in every space and every
  `auth.mode`; `skill-list`'s space filter does not apply to it. `skill-list` reports `origin: "host"` for it and
  `origin: "plugin"` with the instance for the others (a new field in `skill-list`'s result schema).
- **Names.** Both names are reserved: a plugin skill with either name is refused at load (`SKILL_NAME_RESERVED`).
  `umbel` is added to the host's reserved domains, so no plugin id or command domain can be `umbel`.
- **Off switch.** `[skills] host = false` stops serving them; plugins' skills are unaffected.
- **Export.** `skill export` writes them as it writes plugins' skills, with `.umbel-origin.json` naming the
  binary's version.

### 6.2 Repository skills

`build-umbel-plugins` is also declared in `skills/exports.json` and projected into `.claude/skills/` by the
repository's pipeline, so agents working in this repository have it, from one source: the file the binary embeds.
The pipeline knows one canonical source today (Botcore's, `scripts/skill-profiles.mjs`), so step 6 extends
`skills/exports.json`'s schema and `scripts/skill-profiles.mjs` (with its tests and `scripts/ci/workflow-graph.mjs`)
to a second canonical owner, `umbel`, rooted at `endpoints/umbel/src/skills`, and keeps the listing within
`listingBudget` (the description is written to fit). `manage-skills`'s checks apply to it.

### 6.3 Guides and skills stay in step

The `build-umbel-plugins` skill is a short procedure that links to the guide's pages by their URL at the binary's
tag; it repeats no reference table. A test checks that every guide page it links to exists and every command it
shows is one the guide-walk test runs.

## 7. The guide (D255)

### 7.1 Where and for whom

`endpoints/umbel/docs/guides/`, plain Markdown, published nowhere else in this phase (owner question 8 asks about
afd.dev). Each page states its reader in its first line: an author, a deployer, or both. README's "Write a plugin"
section becomes a short pointer to the guide; its deployer material moves to the deploy page.

### 7.2 Pages

| Page | Reader | Contents | Step |
| --- | --- | --- | --- |
| `README.md` | Both | What Umbel is, the four plugin kinds and when to choose each, the reading order | 7 |
| `install.md` | Both | Download, verify (checksum, attestation), install on each platform, `init`, `doctor`, the hook. Windows and macOS notes (3.4, 3.5) | 7 |
| `quickstart.md` | Author | **The exit criterion's page.** From an empty directory: install, `init`, `plugin new kind=component`, build for `wasm32-wasip2`, `plugin check`, enable, call, see it in `skill list`. Nothing else | 7 |
| `component-plugins.md` | Author | The WIT world and what it grants, the SDK, `umbel_sdk::testing`, budgets, journal settings a component cannot declare (D189), other languages (`wasm32-wasip2` with wit-bindgen; componentize-py and jco named, not tested) | 7 |
| `compiled-plugins.md` | Author | The `Plugin` trait, grants that need a compiled plugin, the host binary (5.4), `TestHost`, the two compiled styles and when to use `CompiledPlugin` directly | 7 |
| `mounted-servers.md` | Author | Mounting an MCP server, renaming, `plugin check spawn=true`, D205's warning, the hosted refusal (2.1) | 7 |
| `packs-and-skills.md` | Author | Packs: what they hold, overrides per space, `check_pack`; that a pack is read by its own plugin only. Skills: layout, naming, the three paths, host skills | 7 |
| `connectors.md` | Author | The two patterns that exist (7.6) and the gap | 7 |
| `deploy.md` | Deployer | Configuration, allow lists, journal modes, hosted modes, upgrading and the migrator (1); discovery documents and the bundle are added in step 8 | 7, 8 |
| `reference/manifest.md` | Author | Generated from the manifest's schema (7.4) | 7 |
| `reference/grants.md` | Author | Generated from `GRANTS`: each grant, the kinds that may hold it, whether it needs an allow list, its SDK trait (7.4) | 7 |
| `reference/errors.md` | Both | Generated from the host's error codes, with each code's suggestion | 7 |

### 7.3 Style

Each step is one command block and one sentence on what it shows. No step depends on a repository checkout. Every
command block is marked for the guide-walk test (9.2) or marked `<!-- not-run: reason -->`. The test counts the
`not-run` blocks per page against a committed allowance, and `quickstart.md`'s allowance is zero.

### 7.4 Generated references

`umbel guide reference dir=<path>` (CLI, development only, behind `testkit`) writes the three reference pages from
the binary's tables; a test fails when the committed pages differ, and `UMBEL_UPDATE_GUIDES=1` rewrites them, as
`UMBEL_UPDATE_SURFACES` does for surfaces. The README's grant list, stale today at 6 of 18, is replaced by a link.

### 7.5 Fixes the dry run and the review found

Each is a step 5 or step 7 change with a test:

1. `plugin new` runs outside a workspace: it reads no workspace (it writes a directory).
2. `plugin check` runs outside a workspace: its `boot` check already builds its own temporary host, so it opens
   none; `src/cli/mod.rs`'s `open_host` is skipped for it. A plugin's `config` check then uses its defaults.
3. `plugin check`'s `grants` check judges each grant against the plugin's kind, as phase 1 section 10.3 already
   says; a component asking for `documents` fails there, not at boot.
4. `endpoints/umbel/plugins/hello/` gains a README and an `umbel-plugin.toml` for its component form, so
   `plugin check path=plugins/hello` works; phase 1 section 10.5's recipe gains `schemas/` (an amendment).
5. The component scaffold's two manifests become one: the test build reads `umbel-plugin.toml` and overrides only
   `kind`.
6. Scaffolds write the current manifest version.
7. README's Rust version line matches `rust-toolchain.toml`.

### 7.6 Connectors (O1 stays open, D257)

The guide documents what a connector is today:

- **A compiled connector:** a compiled plugin with `content`, `documents_write` and `records_write`, modeled on
  `sources-filesystem`, linked into the author's own host binary (5.4). It is trusted code with no network
  declaration: `http` and `secrets` stay reserved.
- **A mounted connector:** an MCP server mounted in live mode; it reaches its system itself and writes nothing into
  the stores.

It then states the gap: no component can be a connector (no store grants in protocol 1, no network), and the
`connectors` manifest key stays reserved until O1 sets the contract. This phase does not decide O1.

## 8. Leaving preview (D256, owner question 9)

- **Whether and when.** Recommended: the release after the exit (section 9) leaves preview. The exit itself runs on
  a published preview, so leaving preview is a separate, later step the owner may also defer.
- **Version. Recommended: `0.1.0`**, above every `0.1.0-preview.N` in SemVer order.
- **Maturity.** `umbel-first-party` moves from `preview` to `beta` in the inventory. On the ladder in
  `scripts/maturity.mjs`, `beta` already promises that breaking changes come only in a major version, and below
  1.0 the minor counts as the major: so `0.2.0` may break `0.1.0`, and `0.1.1` may not. `stable` needs 1.0 or later
  and a final AFD contract, and is not proposed. `maturity.mjs` refuses `beta` while the manifest's version has a
  prerelease part, so the change lands in the release pull request that sets `0.1.0`, with `pnpm maturity:sync`
  updating `README.md`, `site/llms.txt` and the site's marked blocks.
- **Workflows.** `publish-umbel.yml` stops marking such a release a prerelease and advances `:latest` as well as
  the version tag, in step 8, tested by a dry run on a dispatched build. `docs/operations/platform-releases.md`
  gains the `umbel-v*` route, environment and rulesets, which it never described.
- **Whose step.** The release itself, the tag, the registry publication and any crates.io publication are the
  maintainer's steps ("Publishing is the maintainer's"). This phase prepares each and checks it with a dry run.

## 9. Exit criterion and tests

### 9.1 The criterion, stated as checks

*A newcomer builds and loads a plugin from the guide alone* holds when all of these pass on **one published
preview release** (`umbel-v0.1.0-preview.N`, tagged by the owner once steps 1 to 8 have merged), so every URL,
tag and archive the guide names exists:

1. **The guide-walk test** (9.2) passes on Linux x86_64 and macOS, and on Windows if a Windows archive ships, and
   its networked form passes once against the published release: archives downloaded from the release, the
   scaffold's dependency fetched as written (the git tag, or crates.io once the SDK is published).
2. **Two newcomer trials** (9.3) succeed.
3. **The artifact checks** (9.4) pass for every archive, the image and, if it ships, the bundle.

If a check fails, the fix lands and the owner tags the next preview; the exit is recorded against the preview it
held on.

### 9.2 The guide-walk test

`first-party/tests/it/guide_walk.rs` reads every page under `docs/guides/`, extracts the marked command blocks in
order, and runs them in a scratch directory against the built `umbel-first-party` and `umbel-hook`, with `cargo`
and the `wasm32-wasip2` target available.

- **Offline form (every run).** The download step uses the archive the workflow built, and the scaffold's
  dependency points at this checkout (`umbel_path=`); crates.io is reachable through the runner's cached Cargo
  registry. It fails on any command that exits non-zero, any output the page shows that differs in the fields it
  marks, any unmarked block, and any page over its `not-run` allowance (7.3).
- **Networked form (`UMBEL_GUIDE_WALK_RELEASE=<tag>`).** Runs every block as written, against the published
  release. It runs in 9.1 and on dispatch.
- **Where it runs.** A new `umbel.yml` job, `guides`, on Linux for pull requests and the merge queue, and on macOS
  on the schedule, on dispatch and in 9.1. `umbel.yml`'s path filter, today `!endpoints/umbel/docs/**`, gains an
  exception for `endpoints/umbel/docs/guides/**`, and `scripts/sync-ci.mjs` and the affected-suite generator follow,
  so a guide change runs the test.

It extends what `first-party/tests/it/setup_skill.rs` does for the setup skill today.

### 9.3 The newcomer trials

- **Who.** Two fresh agents on two providers (Claude Opus 5.5 and Gemini 4 Neon at the routing guide's review
  effort), each started with only the brief below; neither has worked on Umbel in that conversation.
- **Sandbox.** A new container or virtual machine with no checkout of this repository. The guide's pages are given
  as files copied from the release tag. Network: the release's asset downloads, crates.io and its static host,
  `static.rust-lang.org` (rustup), and `github.com` only for the scaffold's git dependency while the SDK is
  unpublished; the agent is told not to read that dependency's sources, and the transcript is checked for reads
  outside the scaffold and the guide.
- **Task.** Build a component plugin of the agent's own design (not hello) with at least one command taking input
  and returning a structured result; state in advance what a given call should return; get `plugin check` to pass
  every check; enable it; call it from the CLI and over MCP stdio; and show the result matches the statement.
- **Judged.** Pass when the transcript shows each of those, with no message from outside after the start. The
  session agent judges from the transcript, which is kept with the exit's session record. Every place a trial
  stalled is filed as a guide defect and fixed before the next attempt.

### 9.4 Artifact checks

- Every archive: checksum, attestation, executable format per target, file set, `--version` of both binaries
  against the exact expected line, `init`, `doctor`, hello component load and call (3.2), both macOS slices.
- The image: an index with exactly the two platforms; each platform's label, user, entrypoint, workspace
  environment and binary identity (3.3); `serve --stdio --init-if-empty` on an empty volume answers `initialize`.
- `server.json`, the card and the catalog file: schema validation and agreement with `inventory.json`,
  `serverInfo` and each other (4.1 to 4.3).
- The bundle, if it ships: manifest schema, `mcpb info`, and the recorded manual installs (4.4).

### 9.5 Unit and integration tests added

| Area | Test |
| --- | --- |
| Migrator (1) | One per fixture: migrated reads equal the old; D233's version 3 `["space"]` plugin event is its writer's alone after migration; second run no-op; unknown version refused, workspace untouched; backup taken first; an old cursor string is refused with `INVALID_CURSOR` and the upgrade suggestion |
| Loaders in the release (2.1) | `umbel-first-party` loads a component and an HTTP mount; a stdio mount loads in mode `none` and is refused in `oauth` and `gateway`; `serverInfo` names `umbel-first-party` and its version |
| `--init-if-empty` (2.4) | Initializes an empty or missing directory; refuses a non-empty one without `umbel.toml`; refused with `--http` |
| `umbel-hook --version` (2.1) | Prints the exact line, exits 0, records nothing |
| Discovery (4.2, 4.3) | Off by default (404); refused at load in modes `none` and `gateway`; on in `oauth`: schema-valid, headers exact, `ETag` and `304`, `OPTIONS` without a token, `allowed_hosts` enforced, no workspace or plugin name in the bytes |
| Host skills (6) | Served on all three paths in every space and mode; reserved names refused; `host = false` hides them; export writes origin |
| Scaffolds (5.3, 7.5) | Each kind builds and checks from an empty directory with the pinned dependency form; no unpinned git dependency in any template; the compiled scaffold resolves one `umbel-sdk`; its host binary's `plugin check` boots outside a workspace |
| `plugin check` (7.5) | A component asking for a store grant fails `grants` |
| SDK packaging (5.1) | `cargo package` for `umbel-store` and `umbel-sdk` |
| References (7.4) | Generated pages match the binary's tables |

## 10. Out of scope, and the seams reserved

| Item | When | Seam |
| --- | --- | --- |
| A precompiled component cache | When step 3's measurement shows a component's `seal` compile above 1 s on the smallest release target; then a follow-up decides between a reviewed `unsafe` module (as `umbel-windows` is) and a safe alternative | Compilation at `seal` (phase 1) |
| PostgreSQL on Windows | When a deployer asks; it needs the `backends` suite on Windows (D147) and a PKCS#11 story there | The Windows archive is built without `store-postgres` (2.2) |
| The connector contract, `http` and `secrets` grants | O1, the federation specification | Reserved manifest key and grants |
| Store grants for components; a component `journal` declaration | D189's owner decisions | World 1.2 ([#1381](https://github.com/lushly-dev/afd/issues/1381)) |
| A hosted opt-out for stdio mounts | D205 (3)'s sandboxing, or an owner decision | `PLUGIN_MOUNT_UNSANDBOXED` (2.1) |
| Publishing the host crate `umbel` and the plugin crates | A later decision, after the SDK's first published version | Pinned git tag (5.3) |
| Signed bundles and a store listing | With the owner's certificate; Claude's directory no longer accepts bundles | `mcpb sign` (4.4) |
| musl and Windows on Arm | When a deployer asks | 3.1's target table |
| The server card in AFD's TypeScript server | A parity item after step 8a | `spec/server-card.md` |
| The content-design pack exemplar | Its own specification (unnumbered, after phase 2) | Packs (7.2) |
| Publishing the guide on afd.dev | Owner question 8 | `docs/guides/` |

**D258.** Umbel's release route stays its own (`umbel-release-build.yml`, `publish-umbel.yml`, D234), not
`cargo-dist`, which the architecture's AFD prerequisites table planned. A generated `cargo-dist` workflow would
replace the signer identity deployers already pin (`publish-umbel.yml`), its support for GitHub attestations,
notarization and bundles was not confirmed on 2026-12-06, and the route already builds, inspects and attests. The
architecture's row is amended to say so when this specification is approved.

## 11. Implementation plan

Each step is one pull request unless it says otherwise, lands through the merge queue, and updates STATUS.md. A
pull request that touches both `endpoints/umbel/plugins/` and host code needs `Plugin-isolation-exempt:` with its
reason, or is split; steps 1 and 5b name which.

| Step | Work | Depends on | Done when |
| --- | --- | --- | --- |
| 1 | The collapse and the migrator (section 1; [#1931](https://github.com/lushly-dev/afd/issues/1931)). Four pull requests: the fixtures first, then the collapse in three (item 10 of section 1: configuration and manifests; events, envelopes, proposals and memory; cursors, locators and principals). Pull request (a) moves the first-party plugins' manifests and so carries `Plugin-isolation-exempt:` | Approval | 9.5's migrator tests pass; surfaces regenerated |
| 2 | Inventory and architecture units for the unlisted crates (2.3); `umbel-first-party` with the loaders, `with_server_identity` and the hosted stdio refusal (2.1); `umbel-hook --version`; `serve --init-if-empty` (2.4); `store-postgres` in the build per owner question 2 ([#4916](https://github.com/lushly-dev/afd/issues/4916)) | 1 | 9.5's loader, hook and init tests pass; `pnpm check` lists every crate |
| 3 | The release matrix: targets table, legs, `SHA256SUMS`, inspection per target, both macOS slices, the two-platform image and its attestation, the Containerfile label and port (3.1 to 3.3). Measures binary sizes and component compile time ([#4917](https://github.com/lushly-dev/afd/issues/4917)) | 2 | A dispatched run produces and inspects every artifact; nothing published |
| 4 | Windows readiness (3.4). Several pull requests, mostly the open issues ([#4918](https://github.com/lushly-dev/afd/issues/4918)) | Independent of 1 to 3 | 3.4's four items done, or the release leaves Windows out |
| 5a | SDK packaging and `umbel_sdk::testing` (5.1) ([#4919](https://github.com/lushly-dev/afd/issues/4919)) | 1 | `cargo package` passes in `umbel.yml` |
| 5b | Scaffold dependencies and the compiled host binary (5.3, 5.4); `plugin new` and `plugin check` fixes (7.5); hello's README and manifest (the plugin-isolation split: hello in its own pull request) ([#4920](https://github.com/lushly-dev/afd/issues/4920)) | 5a | 9.5's scaffold and check tests pass |
| 5c | The two crates' inventory units and the `crates-tag` route for them (5.2), dry-run only ([#4921](https://github.com/lushly-dev/afd/issues/4921)) | 5a | `release-native.py` admits both in a dry run |
| 6 | Host skills, reserved names, the `skill-list` origin field; `skills/exports.json` and `scripts/skill-profiles.mjs` for a second canonical owner (6) ([#4922](https://github.com/lushly-dev/afd/issues/4922)) | 5b | 9.5's skill tests pass; the projection writes `.claude/skills/build-umbel-plugins` |
| 7 | The guide (7) without its step 8 parts, its generated references, the guide-walk test and the `guides` job (9.2) ([#4923](https://github.com/lushly-dev/afd/issues/4923)) | 3, 5b, 6 | The offline guide-walk passes on Linux, and on macOS by dispatch |
| 8a | AFD first: `spec/server-card.md` and the Rust server's `ServerCard` support (4.2) ([#4924](https://github.com/lushly-dev/afd/issues/4924)) | Approval | AFD's Rust tests for the card pass |
| 8b | Umbel's card and catalog file (4.2, 4.3), `server.json` and the `registry` job (4.1), the bundle build (4.4), `publish-umbel.yml`'s non-preview path (8); `deploy.md`'s discovery and bundle sections ([#4925](https://github.com/lushly-dev/afd/issues/4925)) | 3, 7, 8a | 9.4's checks pass on a dispatched build; the `registry` job runs with `--dry-run` |
| 9 | The exit (9.1): the owner tags a preview; the networked guide-walk, two newcomer trials and the artifact checks run on it ([#4926](https://github.com/lushly-dev/afd/issues/4926)) | 1 to 3 and 5a to 8b; step 4 done, or Windows left out of the release (3.4) | 9.1 holds; STATUS.md records it |
| 10 | Leaving preview (8), if the owner chooses: the release pull request sets `0.1.0` and `beta` and runs `pnpm maturity:sync`; the owner tags ([#4927](https://github.com/lushly-dev/afd/issues/4927)) | 9 | The owner's release |

## 12. For the owner

**Answered.** The owner took the recommendation on every question: question 10 on 2026-12-07, and questions 1 to 9
on 2026-12-10. For question 3, releases ship unsigned, with checksums and attestations, until the owner provides
signing identities. The table is kept as it was asked.

Each question has a recommendation. The ones marked **trust model** change what an unauthenticated caller, a
plugin or a publisher can do; the others are scope.

| # | Question | Recommendation | Why |
| --- | --- | --- | --- |
| 1 | **Trust model.** Which binaries ship, and with which loaders? (D261, D262) | `umbel-first-party` with the component and mounted loaders, and `umbel-hook`, in one archive per platform. Stdio mounts refused in hosted modes, with no opt-out in this phase | The released binary cannot load the plugins the guide teaches today, and the setup skill needs the hook. The loaders put wasmtime and a process-spawning loader in every released binary; components are the sandboxed route, and the refusal carries out D205 (1) |
| 2 | PostgreSQL in the release? (D263) | In the Linux and macOS archives and the image; not in the Windows archive | No system dependency, the configuration already chooses the backend, and one archive per platform keeps the matrix small |
| 3 | Platforms and signing (D264) | Linux x86_64 and AArch64, one universal macOS archive, Windows x86_64 once 3.4 is done. Sign and notarize the macOS binaries and sign the Windows executables, **if you will hold an Apple Developer ID and a Windows signing identity**; otherwise ship unsigned with checksums and attestations | The identities are yours to hold and pay for; the guide covers both cases |
| 4 | The desktop bundle (D268) | Build and test it every run; publish it only after macOS and Windows installs pass, so not while mcpb#294 is open | Claude Desktop is the only confirmed client and its directory takes no bundles; a bundle that fails on macOS would be the first thing a Mac user meets |
| 5 | **Trust model.** The registry entry (D266) | Publish as `io.github.lushly-dev/umbel` from `publish-umbel.yml` in the `umbel-release` environment, on releases that leave preview, with a pinned and verified publisher. Alternative: a domain namespace proved by a DNS or HTTP key you hold | GitHub OIDC grants the whole `io.github.lushly-dev/*` namespace to any workflow of the organization, which no setting here narrows; a domain key binds publication to you. Each publication stays your step |
| 6 | **Trust model.** Server card and catalog file (D267) | Both off by default, and allowed only in mode `oauth`; when on, the card names only the binary and its endpoint, and it and its preflight are the only routes with `Access-Control-Allow-Origin: *` or answered without a token besides `/health` and the metadata | Umbel is a person's or a team's host, not a public directory entry; D109 kept the metadata as the only public document. In mode `none` a card would let any web page detect a local Umbel |
| 7 | Publish `umbel-store` and `umbel-sdk` to crates.io? (D269) | Yes, when Umbel leaves preview, each on its own track; until then scaffolds pin the git tag | A newcomer's component then needs only the SDK; D218 left this to you at phase 7 |
| 8 | Publish the guide on afd.dev? (D260) | Not in this phase: it lives in `docs/guides/`, linked from the README and the release note | One copy to keep true; afd.dev is its own design work |
| 9 | Leave preview, and at which version? (D256) | Yes, in the release after the exit, as `0.1.0` and maturity `beta` | Above every preview; `beta` below 1.0 promises no break within a minor, which the shapes' migration and the SDK policy already keep |
| 10 | The collapsed shapes' version number (D259, amends D200's wording and D213 (1)'s "version-1-only host") | The next number after each shape's highest (configuration 10, manifest 9, …), not 1; the host still reads one version of each shape | A new version 1 would be indistinguishable from the version 1 already on disk in preview workspaces and old manifests, so neither the host nor the migrator could tell them apart |

### Decisions made here that do not change the trust model

- **D265.** A Windows archive ships only with Windows tested on every Umbel pull request (3.4).
- **D254.** The host ships two skills, `setup-umbel` and `build-umbel-plugins`, on the three paths, visible in every
  space, with reserved names and an off switch; `umbel` becomes a reserved domain (6).
- **D255.** The guide lives in `docs/guides/`, each command block is run by the guide-walk test, and the reference
  pages are generated (7).
- **D257.** The connectors guide documents the compiled and mounted patterns and leaves O1 open (7.6).
- **D258.** Umbel's own release route, not `cargo-dist` (10).
- The collapse follows D213, with D233's rewrite and D234's preview fixtures (1).

## 13. Follow-ups

| Date | Raised by | Follow-up | Where |
| --- | --- | --- | --- |
| 2026-12-06 | Trajectory refresh (W22) | Loam's catalog file says `specVersion` `1.0`; the published version is `0.9`. Its card already sends the four CORS headers and an empty `version` | [#4909](https://github.com/lushly-dev/afd/issues/4909) (closed 2026-12-12 in [#5025](https://github.com/lushly-dev/afd/pull/5025)) |
| 2026-12-06 | Research for 2.3 | `umbel-sdk`'s inventory `initialVersion` says `0.1.0`; the crate is `0.2.0` (D218) | Step 5c |
| 2026-12-06 | Research for 8 | `docs/operations/platform-releases.md` never describes the `umbel-v*` route, environment or rulesets the preview uses | Step 8b |
| 2026-12-06 | The dry run | A mount's tool snapshot, so one-shot CLI calls need not spawn mounted servers (phase 1 follow-up) | Unchanged; the mounted guide states the cost |
