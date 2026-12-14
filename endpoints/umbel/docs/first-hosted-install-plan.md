# Plan: Umbel's first hosted install

Epic: [#3622](https://github.com/lushly-dev/afd/issues/3622) (closed). See the [Umbel status](STATUS.md) for current phase epics. File work outside a phase under [#4913](https://github.com/lushly-dev/afd/issues/4913).

| Field | Value |
| --- | --- |
| Serves | A small team installs one Umbel instance on one machine, signs in with a provider the deployer chose, and each person's agents reach it from their own harness |
| Owner | The repository owner decided the rows of [Decisions for the owner](#decisions-for-the-owner) on 2026-11-30 ([D234](decisions.md)). The session that takes a step implements it and edits that step's line |
| Read first | [STATUS.md](STATUS.md); the [phase 5 specification](phases/5-auth-hosted/spec.md) (sections 5, 6.1, 6.2 and 14); the [auth profiles specification](phases/5-auth-hosted/auth-profiles.spec.md) (sections 7, 11 and 12); the [Ideas specification](plugins/ideas/spec.md) (sections 4.7, 9, 11.4 and 16); the [architecture](architecture.md)'s phase 7 row; the [decision log](decisions.md) (D188, D200, D213, D230, D234) |
| What this is | An order for the epic's sub-issues, the steps each one takes, what each waits for and what the owner must decide. It specifies nothing: a step's design is in the specification its row names, or is that step's first deliverable |

## Status

- **State:** written 2026-11-30. Each step's state is its own line below; the state of phase 5's exit, which
  the first release waited for, is its line in [STATUS.md](STATUS.md#phase-5-auth-and-hosted).
- **Last verified:** 2026-11-30 against `origin/main` at `fe586d3bc`, by reading the six sub-issues and the files
  cited at each claim. No code was built or run.
- **Steps** (one line each, so parallel pull requests touch different lines; a step edits its own line and no
  other). Track A's lines are in the
  [auth profiles specification's status](phases/5-auth-hosted/auth-profiles.spec.md#status), which owns those steps:
  - R1, the release specification: merged 2026-12-01 in [#3725](https://github.com/lushly-dev/afd/pull/3725) ([first-hosted-release.spec.md](first-hosted-release.spec.md), [#3625](https://github.com/lushly-dev/afd/issues/3625)); owner approved R1-1 (`0.1.0-preview.0`) and R1-2 (`umbel-release` environment + `umbel-v*` tag rulesets) on 2026-12-01.

  - R2, the build route: implemented 2026-12-02 in [#3789](https://github.com/lushly-dev/afd/pull/3789) (`umbel-first-party` `0.1.0-preview.0` `--version` wiring, `Containerfile`, `scripts/pack-umbel-release.py`, `inventory.json` admission on `github-release-oci`, `control.mjs`, `release-native.py`, `umbel.yml` `workflow_call:`, `.github/workflows/umbel-release-build.yml` and `.github/workflows/publish-umbel.yml`; [#3625](https://github.com/lushly-dev/afd/issues/3625)).

  - R3, the first release: published 2026-12-04 as `umbel-v0.1.0-preview.0` (tag on `b492e241b`, Publish Umbel Preview
    [run 47436568898](https://github.com/lushly-dev/afd/actions/runs/47436568898) green, [#3625](https://github.com/lushly-dev/afd/issues/3625)).
    R2's check repeated 2026-12-05 on the published binary: checksum and attestation verified, and in a clean `ubuntu:24.04`
    container with no Rust toolchain `--version` prints `umbel-first-party 0.1.0-preview.0`, and `init` then `workspace doctor` is healthy
    (41 checks pass). The same check on the pulled image, 2026-12-05, after the owner made the package public: an
    anonymous `docker pull ghcr.io/lushly-dev/umbel-first-party:0.1.0-preview.0` (digest
    `sha256:1ec0b541fa97f4973b139965093a025661103402c7c707382924c5b035bf02e7`), `gh attestation verify` passing for the
    image and the tarball (signer `publish-umbel.yml` at `refs/tags/umbel-v0.1.0-preview.0`), `--version` printing
    `umbel-first-party 0.1.0-preview.0`, and `init` then `workspace doctor` healthy on a fresh volume, with and without
    `--workspace`. [#3625](https://github.com/lushly-dev/afd/issues/3625)'s "done when" holds.

  - I1, the configuration for several people: merged 2026-12-01 in [#3725](https://github.com/lushly-dev/afd/pull/3725) ([Ideas specification](plugins/ideas/spec.md#amendments-from-step-i1), [#3627](https://github.com/lushly-dev/afd/issues/3627)); owner approved I1-1b on 2026-12-01.

  - I1b, a host change I1 asks for: implemented 2026-12-01 in [#3762](https://github.com/lushly-dev/afd/pull/3762) (`records_write.writers` in `config_version = 9` at `CallServices::writing`, `plugins/ideas/src/fail.rs` `FORBIDDEN` mapping, `auth.principals` check, and hosted `plugins.grants` doctor warning; [#3627](https://github.com/lushly-dev/afd/issues/3627)).

  - I2, the two-person test and the README: implemented 2026-12-01 in [#3762](https://github.com/lushly-dev/afd/pull/3762) (`first-party/tests/it/exit_hosted/ideas.rs` running the hosted multi-person config in `plugins/ideas/README.md` under `auth.mode = "oauth"` in `umbel.yml`'s `hosted` job; [#3627](https://github.com/lushly-dev/afd/issues/3627)).

  - I3, a private idea in a shared space: not planned. The owner decided F4 on 2026-11-30: not now, and again
    after a team has used a shared space ([#3628](https://github.com/lushly-dev/afd/issues/3628)).

  - G1, the guide against a build from source: merged 2026-12-01 in [#3725](https://github.com/lushly-dev/afd/pull/3725) ([first-hosted-install.md](first-hosted-install.md), [#3626](https://github.com/lushly-dev/afd/issues/3626)); all non-provider commands for items 1, 2, 5, 6 and 8 executed against a debug build of `umbel-first-party` from `main` (`2213fc75d`) with outputs quoted and live-provider items marked not yet run for G2.

  - G2, the guide against the release and the presets: run 2026-12-05 against `umbel-v0.1.0-preview.0` and a
    throwaway Better Auth 1.8.0-beta.12 with two made-up people
    ([first-hosted-install.md](first-hosted-install.md#verification-status-2026-12-05-step-g2),
    [#3626](https://github.com/lushly-dev/afd/issues/3626)). Items 3, 4, 7 and 9 written and run; items 1, 2 (in-process TLS) and 5 run
    again on the release, and item 6's backup inside item 7; item 6's restore and item 8 not run again. On a beta, not a released 1.8 (F5's row), so `better-auth` stays provisional. Found
    [#4217](https://github.com/lushly-dev/afd/issues/4217) (`stores.lag` on an Ideas-only workspace).

  - X, the exit walk: run 2026-12-05, recorded in [#4258](https://github.com/lushly-dev/afd/pull/4258) ([#3626](https://github.com/lushly-dev/afd/issues/3626),
    [#3622](https://github.com/lushly-dev/afd/issues/3622); [session](sessions/2026-12-05-lush-umbel-first-install-x.md)).
    An agent with no checkout and no prior context followed the guide from GitHub on clean containers, with G2's
    throwaway Better Auth 1.8.0-beta.12 and its own agent, and reached all five points of
    [the outcome](#the-outcome-and-when-it-is-met), the update to R2's candidate from run 47457449203 included. Its
    findings are fixed in the guide; the largest: the person-gated apply needs an MCP `2026-07-28` client, which the
    SDK the guide named is not. Raised [#4251](https://github.com/lushly-dev/afd/issues/4251) (a backup while a server
    runs). Still on a beta (F5), so `better-auth` stays provisional, and no off-the-shelf harness was run.
- **Follow-ups:** the [table at the end](#follow-ups).

## The outcome, and when it is met

The epic is done when a deployer who has neither a checkout of this repository nor a Rust toolchain can do all of
this from released artifacts and the guide alone (for point 5's update, a later candidate from the build route):

1. Install `umbel-first-party` on one Linux machine, from the binary or the image, and serve it at an HTTPS address.
2. Point it at a sign-in provider of their choice by naming a preset or the provider's token shape in `umbel.toml`.
3. Give each person of a small team a space of their own that colleagues may read.
4. Have each person connect an agent in their own harness, sign in, and capture, review and ask about ideas.
5. See `umbel workspace doctor` healthy, back the instance up, and update it to a later build.

Step X walks exactly this list. It is the epic's exit and the
[guide issue](https://github.com/lushly-dev/afd/issues/3626)'s "done when".

Point 5's update needs no second release. The walk updates from the first release to a later candidate that the
build route (R2) made from a newer commit and did not publish, which exercises the same steps: the copy, the
configuration and store versions, the doctor. The first real update repeats it.

Phase 6 is not needed. Phase 5 hosts one machine on the embedded store
([its specification, 6.2](phases/5-auth-hosted/spec.md#62-topology)), and a later move to PostgreSQL is phase 6's
step 7.

## What stands between phase 5 and a first install

| Track | Sub-issues | What it gives | Specified in |
| --- | --- | --- | --- |
| Gate | [#3196](https://github.com/lushly-dev/afd/issues/3196), [#3415](https://github.com/lushly-dev/afd/issues/3415) (under [#1546](https://github.com/lushly-dev/afd/issues/1546), not this epic) | Phase 5's exit: a hosted mode that filters every answer for its caller | [Phase 5 specification](phases/5-auth-hosted/spec.md), section 14 |
| A. Sign-in the deployer chooses | [#3623](https://github.com/lushly-dev/afd/issues/3623) (A1 to A4), [#3624](https://github.com/lushly-dev/afd/issues/3624) (S0, U1 to U4) | A provider whose tokens are not RFC 9068 with EAP `acr` values can be used, by a preset or by naming its shape | [Auth profiles specification](phases/5-auth-hosted/auth-profiles.spec.md), written and confirmed (D182 to D188, D203) |
| R. Something to install | [#3625](https://github.com/lushly-dev/afd/issues/3625) | One Linux x86_64 binary and one container image of `umbel-first-party`, with a version to pin | Nothing yet: step R1 writes it |
| I. Ideas for several people | [#3627](https://github.com/lushly-dev/afd/issues/3627), [#3628](https://github.com/lushly-dev/afd/issues/3628) | A supported, tested configuration for a team on one instance | The [Ideas specification](plugins/ideas/spec.md) covers one person; step I1 amends it |
| G. The guide | [#3626](https://github.com/lushly-dev/afd/issues/3626) | A walk-through from nothing to a team signed in | Nothing yet: the issue's nine items, the ninth added by this plan |

## Order

```mermaid
flowchart LR
    P5["Phase 5 exit, met 2026-11-30"]
    S0["S0 specification rechecked"] --> A1["A1 AFD spec"] --> A2["A2 AFD Rust"]
    A1 --> A3["A3 AFD TypeScript"]
    A1 --> A4["A4 AFD Python"]
    S0 --> U1["U1 shapes"]
    A2 --> U2["U2 tokens"]
    U1 --> U2
    U1 --> U3["U3 person page"]
    U2 --> U4["U4 doctor and presets"]
    U3 --> U4
    R1["R1 release specification"] --> R2["R2 build route"]
    I1["I1 configuration"] --> I2["I2 two-person test"]
    I1 -.-> I1b["I1b host change, if I1 asks"] -.-> I2
    P5 --> R3["R3 first release"]
    R2 --> R3
    U4 --> R3
    I2 --> R3
    G1["G1 guide, from source"] --> G2["G2 guide, from the release"]
    R3 --> G2
    G2 --> X["X exit walk"]
```

**Steps that need no other step:** S0, I1, G1 and R1. All four are documents. R1 needed the owner's answers to F1,
F2 and F3, given on 2026-11-30 (D234); S0's question on the configuration version was answered the same day (D236). The graph shows only the edges between steps; a decision a step waits for is in its
Needs cell.

**The longest chain** is S0, A1, A2, U2, U4, R3, G2, X: eight steps, one of them the owner's release. Every other
step fits beside it.

**What the first release waits for:** phase 5's exit, the build route (R2), the presets (U4) and the two-person
test (I2). A release without U4 could only be used with a provider that already matches today's fixed rules, which
is the problem the epic exists to remove. A release without I2 would ship a team configuration nothing has run.

**What does not hold the release:** A3 and A4 (Umbel uses the Rust verifier), the confirmation of either preset against a
real deployment (step E for `entra`, and Better Auth's counterpart, which has no step), I3, and every step of
phase 6.

## Track A. Sign-in the deployer chooses

The steps, their deliverables and their exits are the
[auth profiles specification's section 11](phases/5-auth-hosted/auth-profiles.spec.md#11-implementation-plan). This
plan adds one step before them, S0, which added A4 for Python's verifier; it changes none.

| Step | Issue | Needs | Pull request changes |
| --- | --- | --- | --- |
| S0. The specification rechecked | [#3624](https://github.com/lushly-dev/afd/issues/3624) | No other step. Its exit needed the owner's answer to the version question below, given 2026-11-30: version 9 ([D236](decisions.md)) | The auth profiles specification, and the plan and decision log where its answers land |
| A1. AFD spec | [#3623](https://github.com/lushly-dev/afd/issues/3623) | S0 | `spec/`, `docs/`, the four case loaders' skips and counts |
| A2. AFD Rust | [#3623](https://github.com/lushly-dev/afd/issues/3623) | A1 | `packages/rust/` |
| A3. AFD TypeScript | [#3623](https://github.com/lushly-dev/afd/issues/3623) | A1 | `packages/server/`, a changeset |
| A4. AFD Python | [#3623](https://github.com/lushly-dev/afd/issues/3623) | A1 | `python/`; added by S0, since Python now has a verifier |
| U1. Shapes | [#3624](https://github.com/lushly-dev/afd/issues/3624) | S0 | `endpoints/umbel/` outside `plugins/` |
| U2. Tokens | [#3624](https://github.com/lushly-dev/afd/issues/3624) | A2, U1 | The same |
| U3. The person page | [#3624](https://github.com/lushly-dev/afd/issues/3624) | U1 | The same |
| U4. Doctor and presets | [#3624](https://github.com/lushly-dev/afd/issues/3624) | U2, U3 | The same, and the README's hosted section |

**Why S0.** The specification says an implementing agent needs no further design decision, and it was last verified
on 2026-11-12 at `b25d2870`. Read at `fe586d3bc`, these have moved:

- **The configuration version.** Section 12 adds the keys to version 7, the newest on 2026-11-12. The newest is now
  version 9 (D212 made 8; phase 6's step 1 made 9). Sections 3.1, 5, 10 and 12 name version 7 in key rules, in the
  refusal text ("needs config_version = 7"), in `is_v7_key` and `TOP_KEYS_V7`, and in the example file
  `workspace-config.v7.entra.json`. **Which version takes the keys is a question, not a correction,** because the
  precedents differ: D219 added `person.pending_list` to version 7 "as D188 adds keys" after version 8 existed,
  and D230 added its keys to version 9, the newest, also "per D188". Section 12 itself says the keys move only if
  version 7 is renumbered. S0 names both readings and what each costs, and asks, as the specification's elevation
  row's "stops and amends this document by pull request" implies: the amendment pull request puts the choice to
  the owner. F2's answer bears on it, since a released version can no longer take a key additively.
  **Answered on 2026-11-30: version 9** ([D236](decisions.md)); the specification's
  [amendments from step S0](phases/5-auth-hosted/auth-profiles.spec.md#amendments-from-step-s0) carry it.
- **U3's dependency.** It names the review host specification's step H3 as not yet merged. H3 merged in
  [#1137](https://github.com/lushly-dev/afd/pull/1137), so U3 needs only U1.
- **Every cited line.** The specification cites files by line (`claims.rs:202-209`, `oidc.rs:746-772`,
  `hosted.rs:353-368` and others). Phase 5's steps 10 to 12, the review host's H2 and H3, D212 and phase 6's steps
  1 to 4a have merged since `b25d2870`, so each citation is rechecked or made by name. Some files have not changed
  (`src/person/oidc.rs`); S0 says which.
- **A command's spelling.** It writes `umbel doctor` where the command is `umbel workspace doctor`, the open
  follow-up of 2026-11-24 in [STATUS.md](STATUS.md#follow-ups-every-other-area).
- **What is built.** No source file under `packages/rust/src`, `packages/server/src` or `endpoints/umbel/src`
  named a claim profile, a scope qualifier or a preset at `fe586d3bc`; S0 confirms it at the commit it reads.

S0 is one documents-only pull request that corrects these as amendment rows and sets "last verified". It decides
nothing: the version is a question it raises, and where it finds another, it stops and amends the same way.

**S0's exit:** every item above amended or shown unchanged, the version question answered and recorded, "last
verified" set to the commit read, `node scripts/check-doc-lines.mjs` and `node scripts/check-doc-links.mjs`
passing, and an independent review.

**Python** follows through language parity closure, as the specification says; no step here.

**Step E** stays as the specification has it: section 9's tests in a real Entra tenant, operator work after U4. It
confirms `entra` only. `better-auth` is provisional too (D203), until its passkey `acr` and `amr` claims are seen
from a released Better Auth 1.8 or later; the specification gives that confirmation no step, and
[#3624](https://github.com/lushly-dev/afd/issues/3624) calls it step E's counterpart. Which provider the first team
uses (F5) decides which of the two this outcome needs.

## Track R. Something to install

Today `endpoints/umbel/first-party/Cargo.toml` is `publish = false`, and the release inventory
(`scripts/release/inventory.json`, unit `umbel-first-party`) holds it `quarantined` with no route, one private
`crates` distribution and the gates `umbel.yml` and `release-approval`. A binary on a release page and an image in
a registry are neither a crate nor an npm package, so the unit needs a route the inventory does not have yet.

| Step | Deliverable | Needs | Exit |
| --- | --- | --- | --- |
| R1. The release specification | One document beside this one: the two artifacts and their names; the tag scheme and the version; where each is published; what a release note must say an update may change (configuration version, embedded store schema, the copy taken before a migration, D214); the inventory's route and the unit's move out of quarantine; how the artifacts are verified (checksums, provenance); how a security fix reaches a deployer (a new release, and where it is announced); what F2's answer costs every later shape change; what stays in phase 7 | No other step (F1 to F3 were decided 2026-11-30, D234) | An independent review, and the owner's approval |
| R2. The build route | A workflow that builds the binary and the image from a tag's commit, and a job that runs both in a container with no toolchain and no checkout: each prints its version, initialises a workspace and reports `workspace doctor` healthy. The inventory's route added. Nothing is published: the workflow's publishing job runs only for a release tag | R1 | The workflow green on a pull request and on `main`, with the artifacts attached to the run. A change to CI: read [gates.md](../../../.claude/skills/prepare-pr/references/gates.md) first |
| R3. The first release | The owner tags it and the route publishes. The check of R2 repeated on the published binary and the pulled image | Phase 5's exit; R2; U4; I2 | [#3625](https://github.com/lushly-dev/afd/issues/3625)'s "done when" |

R3 is the maintainer's step: no session pushes the tag or runs the route unless the owner names that step in the
turn (`AGENTS.md`, "Publishing is the maintainer's").

**The conflict F2 settled.** D200 says the pre-release versions of every shape collapse to one version 1
*before Umbel's first release*, and D213 puts that collapse at the start of phase 7, after phases 5 and 6 exit,
because collapsing while phase 6 still adds versions forces a second collapse. A release ahead of phase 6's exit
could not satisfy both. The owner settled it on 2026-11-30 (F2, D234, amending D200): this release is a preview, and the collapse stays
where D213 put it. R1 records what that costs; it decides nothing about it.

## Track I. Ideas for several people

Ideas version 1 is specified and tested for one person on one machine. The
[issue](https://github.com/lushly-dev/afd/issues/3627) proposes one space per person, with `person` set to them,
colleagues as `readers`, and tokens scoped `read:<space>` for others and `write` and `approve` for the owner.

| Step | Deliverable | Needs | Exit |
| --- | --- | --- | --- |
| I1. The configuration | An amendment to the [Ideas specification](plugins/ideas/spec.md) (section 11.4 gains the instance for several people, section 9 its hosted row's settings), answering the four questions below | Nothing | An independent review with a security lane, since question 1 is a boundary between people; the owner's approval of any change to who may write |
| I1b. A host change, only if I1 asks for one | What I1's first answer needs of the host: a refusal of a record write, or a doctor check, specified by I1 | I1 | The Umbel gate, and a test of the refusal or the check |
| I2. The test and the README | A test in `first-party/tests/it/` beside `exit_hosted/`, with two people and two spaces under `auth.mode = "oauth"`: each captures and reviews in their own space; each can `ideas-ask` in the other's; neither can capture, stage or apply in the other's; `verifiedOnly` returns only what the space's person affirmed. The Ideas README gains the configuration the test runs, beside the local instance | I1; I1b if there is one | The test passes in the `hosted` job, and the README's configuration is the one the test runs. The job runs only tests named `exit_hosted::`, `hosted_leaks::` or `hosted_not_request_path::` (`umbel.yml`), so the test takes one of those names or the job's filter changes with it |
| I3. A private idea in a shared space | A narrow job 13: capture or mark an idea as readable only by the space's person, hidden from every other reader's reads and counts, and released later | F4 decided again, and yes (it was decided "not now" on 2026-11-30); then a specification first | [#3628](https://github.com/lushly-dev/afd/issues/3628) |

**What I1 must answer,** none of which this plan checked in code:

1. **What stops a colleague writing.** A scope never makes an unreadable space readable
   ([phase 5, 5.3](phases/5-auth-hosted/spec.md#53-scopes-and-access)), but a reader whose token carries
   `umbel:write` holds `write:<s>` for every space. The provider issues scopes, and not every provider can give
   each person a different set. I1 says whether the host refuses a record write from a reader who is not the
   space's `person` (or a named writer), or whether the separation rests on the provider's scopes alone, and
   then whether the doctor says so. A reviewer of this plan traced `src/plugins/store_services.rs` and found
   the write check reads the plugin's grant, the space's readers and the scopes, not the space's `person`; I1
   confirms it. Either answer may need host code, which is step I1b, and a rule on who may write is the owner's.
2. **`verified_levels` under a declared rule.** A login proven by a preset's declared rule (every `entra` login)
   records `declared`, which `verified_levels` excludes by default. With that default, `verifiedOnly` returns
   nothing a person affirmed after such a login. I1 says what a team on such a provider sets.
3. **Seeds in someone else's space.** What a reader's agent should do with another person's unaffirmed ideas, and
   what `ideas-ask` tells it.
4. **Matching across spaces.** Whether a capture is matched only against its own space, so that two people holding
   the same idea is expected and not a duplicate.

I2 does not need phase 5's exit to merge: `exit_hosted/` and its fixtures are on `main`.
[#3415](https://github.com/lushly-dev/afd/issues/3415) is about something else: the ideas events a local workspace
wrote before #3296's fix, and who reads them after a move to a hosted mode. It bears on the guide's item 8.

## Track G. The guide

One guide in `endpoints/umbel/docs/`, linked from the README. The
[issue](https://github.com/lushly-dev/afd/issues/3626) lists nine items; the ninth was added by this plan, since the outcome
ends with each person's agent connected and none of the first eight covered it.

| Step | Deliverable | Needs | Exit |
| --- | --- | --- | --- |
| G1. Against a build from source | Items 1 (the machine), 2 (TLS), 5 (the doctor and each `auth.*` failure), 6 (backups, and stopping writers first) and 8 (moving a local instance's records, with `[principal.equivalents]`), written against a build from `main`. What needs a live provider (a sign-in, the `auth.issuers` and `auth.person` checks passing) is marked as not yet run and left to G2 | Nothing | Each command that needs no provider run, and its output quoted, on the date recorded; the rest listed as not run. It merges without phase 5's exit; G2 runs it again |
| G2. Against the release | Items 3 (the provider and `[auth]`, by preset), 4 (spaces, people, readers and scopes: the configuration I2 tests), 7 (updating) and 9 (connecting a harness). G1's items run again on the release: item 5 gains `auth.provider` and the declared-rule warnings U4 adds, and item 8 what [#3415](https://github.com/lushly-dev/afd/issues/3415) decided | G1; R3; U4; I2; the provider F5 names (D234); a later candidate from R2's route, for item 7 | The guide complete, every command in it run, the README linking it |
| X. The exit walk | A reader with no checkout and no prior context follows the guide on a clean machine and ends at the five points of [the outcome](#the-outcome-and-when-it-is-met). Recorded as a session file with what was run and where the guide was wrong | G2; the provider and harnesses F5 names (D234); a later candidate from R2's route, for point 5 | The epic closes |

**Item 9, connecting a harness.** Umbel is never an authorization server, so an MCP client signs in at the
deployer's provider and must be known to it. The `entra` checklist already says clients are pre-registered, since
Entra offers neither dynamic registration nor client metadata documents
([auth profiles, 7.4](phases/5-auth-hosted/auth-profiles.spec.md#74-doctor-authprovider)). The guide says, per
preset, how a harness gets a client identity and which scopes it asks for, and shows one harness end to end. Which
harnesses the walk covers is F5's second half; [#2007](https://github.com/lushly-dev/afd/issues/2007) holds the
same checks for the owner's cloud-hosted instance and stays where it is.

**The guide's provider.** The issue's "done when" names a test provider. The only one here is
`umbel-testkit-idp`, a library the hosted tests link, with no binary: nobody can start it beside an instance, and
it is not released. So G1 runs only what needs no provider, and G2 and X need one a reader can actually reach.
That is F5.

## Decisions for the owner

**The owner decided all five on 2026-11-30, each as recommended** ([D234](decisions.md)). The table stands as it
was written: its Recommendation column is now the decision, and its Blocks column says what waited on each. They
are numbered F1 to F5, for this plan alone: O1 to O5 are the [decision log](decisions.md#open-decisions)'s. F1 and F3 are
[#3625](https://github.com/lushly-dev/afd/issues/3625)'s, F4 is [#3628](https://github.com/lushly-dev/afd/issues/3628)'s,
and F2 and F5 were found while writing this plan.

| # | Decision | Recommendation | Why | Blocks |
| --- | --- | --- | --- | --- |
| F1 | Bring one binary and one image forward from phase 7, ahead of phase 6's exit; and hold that release for the presets (U4) and the two-person test (I2), which [#3625](https://github.com/lushly-dev/afd/issues/3625) does not ask | Yes to both | The outcome needs neither phase 6 nor the rest of phase 7, and phase 6's exit is not near (its step lines in [STATUS.md](STATUS.md#phase-6-backends)). Without U4 the release serves only a provider that already fits today's fixed rules | R1 |
| F2 | D200 collapses every shape to version 1 before the first release; D213 times the collapse after phase 6's exit | Call this a preview release, keep the collapse where D213 put it, and add the released versions to the migrator's fixtures, so a preview workspace is migrated like any other | Collapsing now forces a second collapse when phase 6 adds versions (D213's own reason), and D213's migrator is already proved per old version from a copy. What it costs: D200's premise that Umbel is unpublished ends; a version that has shipped can no longer take a key additively (D188, and the auth profiles specification's section 12), so every later shape change, phase 6's included, takes a new version; and a preview workspace must migrate forward | R1; S0's version question |
| F3 | The release route, and where the artifacts are published | A release on this repository for the binary and GitHub's container registry for the image, both from one tag | The repository is public and the unit's protocol is already tag-driven, so no new registry account or credential is needed. Not checked: what `release-approval` needs for a route of this kind | R1 |
| F4 | A private idea in a shared space now, or two spaces a person for now | Not now: leave [#3628](https://github.com/lushly-dev/afd/issues/3628) deferred and decide after a team has used a shared space | It is not needed for the outcome, it reopens a slice closed as not planned ([#2013](https://github.com/lushly-dev/afd/issues/2013)), and a leak here is a privacy defect, so it wants its own specification | I3 only |
| F5 | Which provider the first team signs in with, and so which the guide and the exit walk use; and which harnesses the walk connects | Better Auth, if a released version reports `acr` and `amr` by then; otherwise the provider the team already has. The harnesses the team uses daily, one of them shown end to end in the guide | `better-auth` keeps today's standard rule, so logins are `verified` and nothing is loosened; `entra` logins are `declared` and need I1's second answer. Not checked since 2026-11-12: whether Better Auth 1.8 has left beta | G2, X; which preset's confirmation is on the path |

**F5, amended 2026-12-04 by the owner** (relayed from the epic's other session): "We don't use Entra, we should use
better auth", and a simple test now rather than a real install. Better Auth's released 1.7.29 has no
`authenticationContext` and sets the ID token's `acr` to `"0"`, so G2 and X run on **Better Auth 1.8.0-beta.12**, a
throwaway local server with made-up people and passkeys on a virtual authenticator, thrown away afterwards. The
departure from "a released version" is the owner's; `better-auth` stays provisional until a released 1.8 is seen.
The harness is the MCP TypeScript SDK's OAuth client driving each person's agent; no off-the-shelf harness was run.

## What this plan found that the issues did not say

As the issues stood when this plan was written, 2026-11-30. Each finding has since gone into its issue, a step
of this plan or D234; the [Follow-ups](#follow-ups) record the issue edits.

- **The auth profiles specification is stale on the configuration version** and on U3's dependency
  ([Track A](#track-a-sign-in-the-deployer-chooses)). Step S0 rechecks it before any implementing step reads it.
- **D200 and D213 conflict with a release ahead of phase 6** ([Track R](#track-r-something-to-install)). F2.
- **Nothing covers connecting a harness,** though the outcome ends there ([Track G](#track-g-the-guide)). Item 9.
- **The guide's "test provider" does not exist for a deployer:** it is a library with no binary
  ([Track G](#track-g-the-guide)). F5.
- **Scopes alone may not keep a colleague from writing** in another person's space, and a declared-rule provider
  empties `verifiedOnly` at the default ([Track I](#track-i-ideas-for-several-people)). I1's first two answers.
- **The first release should wait for U4 and I2,** which [#3625](https://github.com/lushly-dev/afd/issues/3625)
  did not name: it asked only for phase 5's exit ([Order](#order)). F1's second half.
- **"Update to a later release" cannot be walked with one release.** The walk uses an unpublished later build
  ([the outcome](#the-outcome-and-when-it-is-met)).

## Out of this plan

- Phase 6, and every part of phase 7 but the two artifacts: other platforms, the desktop bundle, the registry
  entry, the server card, the authoring guides and D200's collapse.
- [#2007](https://github.com/lushly-dev/afd/issues/2007), the owner's own cloud-hosted instance and its harness
  checks. It shares Better Auth's confirmation against a real deployment and item 9's harness checks, and is not a
  sub-issue here.
- Several machines behind one address, and a managed PostgreSQL: phase 6.
- A sign-in provider run by Umbel: never (phase 5, A7).

## Risks

| Risk | What limits it |
| --- | --- |
| Both presets ship provisional (D203), so a first team signs in on rules no real deployment has confirmed | The doctor's `auth.provider` warning says so. The confirmation of the team's preset, run before or during X, removes it: step E for `entra`; for `better-auth`, its passkey claims seen from a released version, which has no step yet (a follow-up below) |
| A preview release fixes shapes that D200 still means to collapse | F2's answer, written into R1 and into every release note: what an update may change, and that a copy is taken first |
| Phase 5's exit waited on a security fix in flight (#3415), held by another session | Every step but R3, G2 and X proceeded without it. #3415 closed and the owner confirmed the exit on 2026-11-30 ([STATUS](STATUS.md#phase-5-auth-and-hosted)) |
| Five of Track A's nine pull requests are on the longest chain (S0, A1, A2, U2, U4), and A2 and A3 change AFD's verifier in two languages | A1's cases are shared, and `tests/auth_canary.rs` must stay unchanged; A3 is off the release's path |
| Once released, a hosted security fix (the kind [#3415](https://github.com/lushly-dev/afd/issues/3415) is) reaches a deployer only by a new release they hear about | R1 says how a security fix is released and announced, before R3 |
| The guide is written before the thing it describes is released, and drifts | G1 covers only what a source build already does; G2 is written against R3's artifacts, and X is the check |

## Follow-ups

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-11-30 | This plan | Step S0 has no issue of its own: it is the first pull request of [#3624](https://github.com/lushly-dev/afd/issues/3624), whose body lists U1 to U4 only | Done 2026-11-30: #3624's body lists S0 before U1, and U1 needs it |
| 2026-11-30 | This plan | [#3626](https://github.com/lushly-dev/afd/issues/3626)'s scope lists eight items; item 9, connecting a harness, is added here | Done 2026-11-30: #3626's body lists item 9 and the split into G1, G2 and the exit walk |
| 2026-11-30 | This plan | [#3625](https://github.com/lushly-dev/afd/issues/3625) names phase 5's exit as the release's only gate; this plan adds U4 and I2 | Decided 2026-11-30 (F1, D234): the release waits for both. Done 2026-11-30: #3625's body names its four gates, the route and the preview |
| 2026-11-30 | This plan | The epic's body says it has no plan document of its own and links STATUS.md; [epics.md](../../../.claude/skills/triage-issues/references/epics.md) has the body link the plan | Done 2026-11-30: [#3622](https://github.com/lushly-dev/afd/issues/3622)'s body links this plan |
| 2026-11-30 | This plan's review | `better-auth`'s confirmation against a real deployment has no step in the auth profiles specification, where `entra`'s is step E | Raised by S0 in the auth profiles specification's follow-ups; operator work shared with [#2007](https://github.com/lushly-dev/afd/issues/2007) |
| 2026-11-30 | This plan | The six sub-issues are `status:triage`. I1 and G1 need no decision; S0 needs the owner's answer on the configuration version to exit; R1 needs F1 to F3 | F1 to F3 were decided 2026-11-30 (D234), so R1 waits on no decision. Triaged 2026-11-30: #3624, #3625, #3626 and #3627 planned; #3623 deferred as blocked on S0; #3628 deferred for the owner's later decision (F4). S0's version question was answered 2026-11-30 (D236) |
| 2026-12-05 | Step R3's check | The GHCR package `umbel-first-party` refuses an anonymous pull, so a deployer cannot pull the image and R3's image check cannot run | Done 2026-12-05: the owner allowed public packages in the organization's package settings, then made the package public, which its page under the repository shows linked to `lushly-dev/afd` (through the image's `org.opencontainers.image.source` label); the image check ran and R3's line records it. The release specification's section 5.2, item 3 says so for the next first publish |
| 2026-12-05 | Step G2 | On an Ideas-only workspace `stores.lag` always warns and suggests `knowledge-index`, which that workspace lacks | Fixed: [#4217](https://github.com/lushly-dev/afd/issues/4217), a sub-issue of this epic, merged in [#4337](https://github.com/lushly-dev/afd/pull/4337); `store-check`'s `store.revisions` had the same warning, fixed on `t3/afd-bug-sweep-umbel` ([#4319](https://github.com/lushly-dev/afd/issues/4319)) |
| 2026-12-05 | Step G2 | The released binary needs the machine's CA bundle (`ca-certificates`) even when every issuer names a `ca_file`: without it the doctor fails `auth.issuers` with "the platform's certificate verifier cannot be built". The image installs it | Done 2026-12-05: the guide's section 1 says so |
| 2026-12-05 | Step X | `workspace backup` succeeds while `serve --http` is still writing; the guide's "stop every writer" is not enforced | Open: [#4251](https://github.com/lushly-dev/afd/issues/4251); design approved 2026-12-12 ([D270](decisions.md), [live-backup.spec.md](live-backup.spec.md): allow and report live backups, opt-in `requireQuiet: true`, used by `workspace migrate`); scheduled for implementation |
| 2026-12-05 | Step X | The doctor's `records.standing` suggestion still cites `config_version = 6` on a version 9 workspace | Not filed: the key it names is current; the guide's section 5 says so |
| 2026-12-05 | Step X | No off-the-shelf harness has been run against a hosted Umbel, and the MCP TypeScript SDK 1.32.2 cannot make the person-gated call (`2026-07-28`) | Not filed: waits on a harness that speaks `2026-07-28`; the guide's section 9 documents the call |
