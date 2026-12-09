# Feature Proposal: Public AFD Server

> **Hosting deferred by the owner (2026-12-06, confirmed 2026-12-09).** The preparation already done stays: this proposal and the owner's answers on [#4215](https://github.com/lushly-dev/afd/issues/4215) to questions 1 to 6 and 8 to 10. Question 7 (spending and DNS) is unapproved and is not to be asked again until the owner resumes the work. Until then, nobody starts the step 0 trial ([#4374](https://github.com/lushly-dev/afd/issues/4374)), which needs a machine, or anything after it; #4215 and #4374 both carry `status:deferred`.
>
> **Status (2026-12-05, `main` at `74d6352`):** Proposed under epic [#4215](https://github.com/lushly-dev/afd/issues/4215), written for [#4356](https://github.com/lushly-dev/afd/issues/4356). Nothing is built. It follows [#3622](https://github.com/lushly-dev/afd/issues/3622), which closed on 2026-12-05 with `umbel-v0.1.0-preview.0` released and the [first hosted install guide](../../../../endpoints/umbel/docs/first-hosted-install.md) walked. This proposal is the first real deployment to use that guide. Facts about Umbel are read from this repository at the commit above. Anything marked **not tested** has not been run.

## Summary

Anyone connects their agent to one MCP address, signs in with GitHub (and later Google), and searches AFD's documentation, loads AFD's skills and calls AFD tools that only compute an answer, without cloning this repository. It is one hosted Umbel instance, read-only, running the released Umbel binary with the `knowledge` and `components` plugins and a new skills pack.

## Decided by the owner (2026-12-04)

- AFD gets a hosted Umbel instance of its own, open to anyone.
- It serves knowledge, skills and tools from across AFD.

Everything below is proposed; the owner's answers to its questions are on [#4215](https://github.com/lushly-dev/afd/issues/4215), and hosting is deferred (see the note at the top).

## Problem

AFD's material is public but not in a form an agent can use well. `afd.dev` is a set of landing pages and `llms.txt` (13.5 KB); the whitepaper, the contract in `spec/`, the API reports and the package READMEs are files in a GitHub repository, and the skills are in `.claude/skills/`, where only someone who clones the repository picks them up. An agent asked to "write an AFD command in Python" today either reads `llms.txt` or browses GitHub file by file. Umbel already answers the same need for a person's own material: a structured index searched over MCP, skills served over MCP, and tools that check work. Pointing it at AFD's public material is the shortest path to letting anyone's agent work with AFD, and it is the first time Umbel serves people its operator does not know.

## Jobs

The jobs come first. This proposal adds configuration, content and a pack-only plugin, not commands, so scenario files are written in the specification (step 1), one per job, before any configuration. The owner ranks, cuts or adds jobs (question 8).

| # | Job | What the caller does | Served by |
|---|-----|----------------------|-----------|
| J1 | Connect without setup on our side | Adds one URL to a harness, signs in with an account they have | OAuth discovery and client registration ("Connecting and signing in") |
| J2 | Learn how AFD does something | Asks "how does an AFD command report an error?" | `knowledge-search`, `-open`, `-outline`, `-related` |
| J3 | Write AFD code in their language | Loads the language's skill, writes a command | Skills over MCP, `afd-python` and the others |
| J4 | Install the skills locally | Puts the skills in their harness's skill folder | A downloadable skills archive ("Skills") |
| J5 | Check markup against Violet | Sends markup, gets the components' rules and problems | `components-brief`, `components-check` |
| J6 | Know what version the answer is for | Sees which release the content came from | The corpus's `ABOUT` document ("Knowledge") |
| J7 | Delete their account | Removes what is kept about them | The connect page ("Account data") |

What the instance must refuse, each a scenario of its own:

| # | Refusal | Expected |
|---|---------|----------|
| R1 | A caller calls `knowledge-propose` or `sources-sync`, or asks for `umbel:write` | Refused for scope with a suggestion; the provider never issues a write scope |
| R2 | A caller exceeds a limit | HTTP 429 with `Retry-After`, or `RATE_LIMITED` with `retryAfterMs` for the bytes limit |
| R3 | A caller asks for another principal's data, such as usage | Refused; nothing on the instance belongs to a caller |

Out of scope for the first version: saving anything (ideas, memory, notes), running a caller's code, private material, and person-approved commands.

## What the released Umbel already does

| Need | Already there | Source |
|------|---------------|--------|
| Read-only | Every call is gated by scope (`read`, `write`, `approve`, `erase`); the protected-resource metadata advertises only `umbel:read`; `auth.filter_tools_by_scope = true` hides tools a token cannot call. `sources-sync`, `knowledge-index`, `knowledge-propose*`, `knowledge-withdraw` and `knowledge-refresh` need `write` | `src/auth/scopes.rs`, `src/surfaces/http.rs`, `src/plugins/manifest.rs` |
| Open to anyone who signs in | Space `readers` default to `["*"]`, and a verified token becomes `human:<ns>/<sub>` unless a service rule matches (subject equal to its client id, a client in `services.clients`, or `services.claim`); the instance sets no `services`. Who may sign in is decided at the provider | `src/workspace/config.rs`, `src/access.rs`, `src/auth/mapping.rs` |
| Limits | `calls_per_minute` (600) per issuer, subject and client id; `read_bytes_per_minute` (64 MiB, integer bytes) per principal, answered with `RATE_LIMITED`; `ip_requests_per_minute` (1200) per peer IP, checked before the token, answered with 429 and `Retry-After`; `max_body_bytes` | `src/auth/mod.rs`, `src/workspace/hosted.rs`, `src/shared/read_limit.rs`, `src/surfaces/http/layers.rs` |
| Only some plugins | `[plugins] enabled = [...]`; write grants need an explicit `allow` list | phase 1 spec, plugin configuration |
| Compute-only tools | All six `components` commands are `effects = ["inspect"]`, read only the space's pack and log counts, never the caller's source | `plugins/components/umbel-plugin.toml` |
| Monitoring | Unauthenticated `/health`; opt-in loopback `/metrics`; a usage log of `tools/call`, `tools/list` and task methods with principal, tool, outcome and byte counts, never inputs or results | first hosted install guide; `schemas/usage-event.v1.json` |
| Install and upgrade | Signed release binary and GHCR image, `workspace doctor`, `workspace backup`, forward-only preview migrations | first hosted install guide |

What it does not do, and this proposal has to supply or test:

- **Umbel is never the authorization server.** A separately run Better Auth server signs people in and issues tokens; Umbel verifies them.
- **No anonymous mode.** A non-loopback bind needs `auth.mode = "oauth"` (or `gateway`) and TLS. Sign-in is required, which the epic wants anyway.
- **Clients are registered by hand** in the guide, each linked to the resource; dynamic registration stays off.
- **No account deletion or export command.** Umbel keeps no accounts; Better Auth does.
- **Skills come only from plugins.** Umbel serves a skill only if a plugin's manifest ships it, and its name must equal or start with the plugin id. None of `.claude/skills/` is served without packaging.
- **No git sync.** Knowledge comes from a folder; `knowledge-refresh` (sync, then index) reindexes it.
- **The usage log does not see skills, resources or queries.** `skills/*` and `resources/*` are not metered, and a search with no results is an ordinary success.
- **No live certificate reload.** The TLS acceptor is built once at start-up, so a renewed certificate takes a restart.

## Proposal

### Shape

One machine with two public IPv4 addresses runs three processes:

```
agent harness ──HTTPS──▶ mcp.afd.dev:443  (address A) ─▶ umbel serve (oauth, read-only, its own TLS)
        │                                                    │ verifies tokens (JWKS)
        └──sign-in (browser)──▶ auth.afd.dev:443 (address B) ─▶ Caddy ─▶ Better Auth (GitHub, later Google)
```

- **Umbel**, the released binary, binds address A on 443 and terminates TLS itself (rustls). Behind a same-host proxy every request has one peer IP, so the per-IP limit would become one bucket for everyone, and listing loopback in `trusted_proxies` is a doctor warning the guide advises against. One workspace, one space `afd` with `readers = ["*"]`, `default_space = "afd"`, plugins `knowledge`, `components` and the skills pack. `memory`, `ideas`, `todo`, `curator`, `context` and `sources` are not enabled on the serving instance.
- **Better Auth**, behind Caddy on address B, as the OAuth provider, with GitHub sign-in, `allowedScopes = ["umbel:read"]` on the resource, and SQLite on the same disk.
- **Certificates.** Caddy renews its own. Umbel's certificate is renewed by a timer that restarts Umbel, a few seconds' outage every 60 to 90 days. A second address costs about €1 a month; the alternatives (an SNI-routing TCP proxy sending PROXY protocol v2 to Umbel, or Better Auth on a separate host) are for the specification if the owner prefers one address. **Not tested.**

**Read-only, defended twice.** The provider grants only `umbel:read`, so writes are refused for scope (R1). On Umbel's side, the serving configuration does not enable `sources`; the content is ingested and indexed by a build-time configuration of the same workspace, and the knowledge plugin's write grants and `records_write.writers` name only the operator. A deploy check asserts both: the resource's `allowedScopes` is exactly `umbel:read`, and a test token's `tools/list` holds no command with a write effect. Whether `knowledge` loads and serves an index built under another configuration, with `sources` not enabled, is **not tested**; the spike checks it. `workspace doctor` warns that `knowledge` is enabled without a person login; that warning is expected here, since nothing on the instance needs a verified person.

### Connecting and signing in (J1)

A public server cannot hand-register a client for every harness. The MCP authorization specification offers the Client ID Metadata Document (CIMD): the client's `client_id` is an HTTPS URL that serves its metadata, and the server fetches it. AFD already publishes one (`https://afd.dev/oauth/cli-client.json`, used by `afd auth login`, `spec/authorization.md`).

The guide records a constraint any registration method must meet: Better Auth refuses to authorize with `invalid_target` unless the client is **linked to the resource**, and the harness must send the `resource` parameter for Better Auth to issue a JWT for Umbel (`first-hosted-install.md`, "Registering it at Better Auth"). A client that arrives by CIMD or dynamic registration is not linked by anyone. The spike's first checks are therefore whether Better Auth can link such a client to the resource (or apply a default resource), and whether each harness sends `resource`.

Proposed order of preference, settled by the spike:

1. **CIMD**, if Better Auth supports it and can link the client to the resource. **Not tested.**
2. **Dynamic client registration** limited to public PKCE clients with loopback or known-scheme redirect URIs, on the same condition. It is open to anyone by nature, and `calls_per_minute` is keyed per client id, so one person registering many clients multiplies their call budget; `read_bytes_per_minute`, per principal, still holds. It needs a registration rate limit at the provider.
3. **Pre-registered clients** for named harnesses (Claude Code, Codex, the `afd` CLI), each linked to the resource, with their client ids on the connect page. This is the guide's method and works today; it costs each person one copied id. Owner question 4 asks whether it is acceptable as the first version's only method.

Whether Claude Code and Codex send their own CIMD, and which scope they request, is **not checked**; the spike records what each does. A GitHub or Google sign-in gives `acr "0"` (the guide tells the provider not to return `phr` for a social login), so callers are signed in but not verified persons. That is enough to read.

### Better Auth version

The guide runs on 1.8.0-beta.12 because 1.7.29 lacks `authenticationContext`, which is needed only to prove a person for approvals. A read-only instance needs no approvals, so 1.7.x may be enough, provided its OAuth provider issues tokens Umbel's `better-auth` preset accepts. **Not tested.** The preset itself is provisional until a released 1.8 is seen (auth profiles spec). The spike decides: stable 1.7.x if it works, otherwise wait for 1.8's release rather than run a beta in public.

### Knowledge (J2, J6)

The corpus is AFD's public, user-facing material, about 1.5 MB:

- `docs/whitepaper/`, `docs/api/` and `docs/language-parity.md`
- `spec/` (the contract, without vectors)
- each published package's `README.md` (TypeScript, Python, Rust, C++, Botcore, Umbel, Violet, FAST-AF, Specimen)
- `site/llms.txt`

Excluded: `docs/features/`, every `STATUS.md` and archive, `endpoints/*/docs/` specifications, session notes and anything under `.github/`. They describe work on this repository and would crowd out answers about using AFD.

A manifest in the repository (`deploy/public-afd/corpus.json`, name to be settled) lists the include and exclude globs, so the corpus is reviewed in pull requests. A workflow builds the content folder from a ref and adds two things for J6: an `ABOUT.md` document naming the ref, the commit, the build date and each track's latest release at that commit, and `source_ref` and `source_commit` frontmatter on every document. `knowledge-describe` returns one document's fields and drops frontmatter first when its budget is tight, so `ABOUT.md` is the reliable answer; the skills tell an agent to open it when the version matters. Indexing is deterministic (BM25 and a structural graph, no model), so the same ref gives the same index. `mcp.first_class_tools` lists `knowledge-search`, `knowledge-open`, `components-brief` and `components-check`, so callers see them without `afd-discover`.

**Which ref.** Releases are tagged per track (`@lushly-dev/afd-core@3.1.1` for the nine `afd-npm` packages, `python-v*`, `rust-v*`, `cpp-v*`, `botcore-v*`, `umbel-v*`), so no single tag covers all of AFD. Proposed: rebuild at the commit of the newest release tag on any of those tracks, whenever one is cut. Content is then never ahead of the newest release, though it can include changes merged earlier for a track that has not released since; `ABOUT.md` lists each track's release so an agent can tell. The alternative is to follow `main` nightly, which is simpler and always current but describes unpublished features. Owner question 1.

### Skills (J3, J4)

A new pack-only Umbel plugin ships the skills useful outside this repository. A skill's name must equal or start with its plugin's id, so the id decides the names. The natural id is `afd`, which keeps the AFD skills' names, but `afd` is one of Umbel's host domains. Phase 1's specification forbids a host domain as a declared domain and says nothing about plugin ids; a pack plugin declares no domains, so the id would probably load, and its skills would share the `afd` prefix with host command names. Owner question 5: confirm in the specification that a pack id may equal a host domain (proposed), or choose another id and rename the skills it serves.

| Skill | Name served with id `afd` |
|-------|---------------------------|
| `afd` | `afd` |
| `afd-typescript`, `afd-python`, `afd-rust`, `afd-cpp` | unchanged |
| `afd-directclient`, `afd-auth` | unchanged |
| `build-mcp-servers` | `afd-build-mcp-servers` |
| `audit-security` | `afd-audit-security` |

Left out of the first version: the skills for working on this repository (`start-session`, `prepare-pr`, `end-session`, `cut-release`, `run-fleet`, `triage-issues`, `brief-status`, `afd-site-design`), and the Botcore skills that assume Botcore's own commands (`free-disk-space`, `automate-browsers`, `configure-botcore`, `build-botcore-plugins`), which Botcore's wheel already ships. `review-code`, `manage-skills`, `manage-documentation`, `maintain-gates`, `sweep-bloat` and `loam-design` are candidates for a later version.

Two pieces of work come before the first version:

- **Generation.** `pnpm skills:sync` projects only Botcore's canonical skills today; the `afd*` skills are `local` entries in `skills/exports.json`, hand-written and never copied. `scripts/skill-profiles.mjs` and `skills/exports.json` are extended with a `public` profile that copies both kinds into the plugin's folder, so the served copies are regenerated from the same sources and checked like the others.
- **Readable by a stranger.** The chosen skills point at repository paths a stranger cannot follow, such as `docs/features/proposed/` and `scripts/check-doc-scenarios.mjs` in `afd/references/jobs-first.md`, and `packages/cpp` in `afd-cpp`. Each is reviewed and its repository-only parts moved out of the served copy or made into links to the public repository.

Skills are served three ways: the MCP Skills extension, MCP resources, and an archive built by `umbel skill export` (filtered to this plugin's skills) and attached to a GitHub Release, which counts downloads. Whether Claude Code and Codex load skills through the Skills extension or as resources is **not tested**; the spike checks J3 in both.

### Tools (J5)

First version: the `components` plugin with Violet's library pack exported by Specimen, so `components-brief` and `components-check` answer for Violet markup. Inputs are capped at 256 KiB and outputs at 96 KB by the plugin.

Later, one at a time, each with its own pull request and review against this rule: **a tool on this instance only computes.** It writes nothing, makes no network call, runs no caller code and reads no private data; its manifest has only `inspect` effects and no store or network grants. Candidates to check against that rule: a command-name and `CommandResult` linter, the conformance vectors as a checker, and a JTBD scenario validator.

### Where it runs, cost and who runs it

**Proposed: one small always-on Linux machine**, for example a 2-vCPU, 4 GB cloud server at about €6 a month before VAT, plus about €1 for the second address ([Hetzner's 2026 prices](https://betterstack.com/community/guides/web-servers/hetzner-cloud-review/), as reported, not quoted by the provider). It matches what the released Umbel supports (`deployment.instances = "single"`, a local disk for `state/`, TLS in-process), and Better Auth runs beside it on SQLite. Spending money and adding DNS records need the owner's direct approval (question 7).

**Vercel's container runtime**, which the owner asked about in the epic, is not proposed for the first version (question 6):

- The released Umbel expects one machine with a lasting disk; each function copy would keep its own limits, cursors and keys, so the per-identity limits would not hold.
- Umbel refuses a non-loopback address without its own TLS, and the platform terminates TLS in front of it. **Not tested** whether a platform's forwarded HTTP could satisfy that.
- Phase 6's `shared` mode would fix the first point but needs PostgreSQL, a PKCS#11 key service (D149) and its own build; the release binary excludes PostgreSQL, and phase 6's exit is open.
- Pricing is Active CPU plus registry storage at $0.10 per GB ([Vercel docs](https://vercel.com/docs/functions/runtimes/container)); one community report describes a large cost jump after moving to it. Not priced for this workload.

It stays a candidate after phase 6's exit, and Better Auth alone could run there if one address is preferred.

**Address.** `mcp.afd.dev` for Umbel and `auth.afd.dev` for Better Auth, as subdomains of the existing `afd.dev`. A connect page at `afd.dev/connect` gives the URL, the client ids if needed, the privacy notice and the account deletion link.

**Operation.**

- Upgrades follow the guide: stop, `workspace backup`, install the new release, `workspace doctor`, serve.
- The OS applies security updates unattended; Better Auth is pinned and updated through Dependabot under the dependency age limit.
- An external uptime check calls `/health` every five minutes.
- A weekly report from the usage log (distinct principals, calls per tool, `RATE_LIMITED` and errors) and from the firewall and Umbel's process log for per-IP 429s, which the usage log does not record.
- Who receives alerts and runs upgrades: proposed, an admin agent on the fleet with a runbook in `docs/operations/`, the owner paged only for an outage over an hour (question 2).

### Account data (J7)

| Where | What | Kept |
|-------|------|------|
| Better Auth | User (provider id, name, email, avatar URL from GitHub), linked account and its provider tokens, sessions with IP address and user agent, OAuth clients, consents and issued tokens | Until the person deletes their account; sessions and tokens expire per Better Auth's settings |
| Umbel usage log | Principal, tool, space, outcome and byte counts per metered call; never inputs or results | `usage.retention_days`, proposed **30** (default 400) |
| Umbel journal | Writes and failed calls (`record_failures = true`); reads are not journaled by default. The operator's build writes; callers cannot | 30 days default |

The Better Auth row follows its default schema as remembered; the spike confirms the tables and columns against the version chosen, and the privacy notice lists what it finds. GitHub sign-in asks for the smallest scope Better Auth accepts (`read:user`, plus `user:email` only if Better Auth requires an email).

**Deletion.** A "delete my account" action on the connect page calls Better Auth's `deleteUser`, which ends access at once and removes the user, accounts and sessions; the person's usage-log and journal lines age out within 30 days, which the privacy notice states. Umbel has no command to delete one principal's lines; an immediate purge is a new Umbel command and a follow-up issue (question 3).

### Abuse

- Tokens carry only `umbel:read`; the tool list hides everything else.
- Per-identity limits tightened from the defaults: `calls_per_minute = 60`, `read_bytes_per_minute = 8388608` (8 MiB); the per-IP limit stays first, ahead of token checks.
- New accounts and, with dynamic registration, new clients are cheap to make, so caps sit in front: the provider's sign-up and registration rate limits, and the firewall's limit on new connections. Umbel has no instance-wide cap; adding one is a follow-up only if the weekly report shows the need.
- The instance holds no private data, so the worst case is cost and availability, not a leak.

### What shows it is worth running

The documentation is already public, so the instance has to show that agents use it in ways a link does not give them. Measured after 90 days, from what is actually recorded:

- weekly distinct principals, and how many come back in a second week (usage log);
- `tools/call` counts per tool, especially `knowledge-search` and `components-check`, which no static page offers (usage log);
- skills archive downloads (GitHub Release download counts).

Not measured without new work: skills fetched over MCP, resource reads, and searches that return nothing. A follow-up issue proposes an opt-in counter in Umbel for `skills/*` and `resources/*` and a zero-result count per tool, never the query text; it is not needed to launch.

The cheaper alternative is static: an `llms-full.txt` and the skills archive, with no server. The proposal does both, because the archive is part of J4 anyway, and the review compares the server's use with the archive's downloads. If fewer than 20 people a week use the server after 90 days, the review recommends turning it off and keeping the static files (question 9).

## Plan

Each step is a sub-issue of #4215. The specification (step 1) turns this proposal into scenarios and configuration.

| Step | Work | Exit |
|------|------|------|
| 0. Spike | On a throwaway machine: Better Auth 1.7.x (and 1.8 beta) as provider with GitHub sign-in; linking a CIMD or dynamically registered client to the resource, and the `resource` parameter; Claude Code and Codex connect, sign in, call `knowledge-search` and `components-check`, and load a skill (J3); `knowledge` serving an index built under another configuration with `sources` not enabled; the `afd` pack plugin loading; Umbel's own TLS on 443 beside Caddy on a second address; Better Auth's stored columns | A short report answering each **not tested** item above |
| 1. Specification | Scenarios for J1 to J7 and R1 to R3, `umbel.toml` (build and serve), Better Auth config, corpus manifest, the skills plugin's layout and the deploy check | Specification approved; this folder moves to `active/` |
| 2. Content | `corpus.json`, `ABOUT.md` and the build workflow; the `public` skills profile and the stranger-readable pass; the skills plugin; Violet's pack; the skills archive | Built content passes `workspace doctor` and `knowledge-eval` on a local instance |
| 3. Deploy | Machine, DNS, TLS, Better Auth, Umbel, firewall, uptime check, runbook, privacy notice and connect page | Two people outside the fleet connect from two harnesses and complete J2 to J5 and J7 |
| 4. Review | 90-day usage review | Keep, change or turn off, recorded in the epic |

## Owner questions

1. **Content ref.** The commit of the newest release tag on any track (proposed), or `main` nightly.
2. **Who runs it.** An admin agent with a runbook, owner paged for outages over an hour (proposed).
3. **Deletion.** Account removal at once and logs aged out in 30 days (proposed), or an immediate usage-log purge, which needs a new Umbel command.
4. **Client registration fallback.** If the spike finds neither CIMD nor dynamic registration works with the resource link, launch with pre-registered client ids that each person copies (proposed), or wait.
5. **Plugin id.** Confirm `afd` as a pack plugin id in phase 1's specification (proposed), or another id with renamed skills.
6. **Vercel.** Defer it to after phase 6's exit (proposed), or spike it beside the machine.
7. **Spending and DNS.** About €7 a month and two `afd.dev` records; needs the owner's direct approval before step 3.
8. **Jobs.** Keep J1 to J7 as listed, or rank, cut or add.
9. **Worth it.** Turn off below 20 weekly users at 90 days (proposed), or another measure.
10. **Providers.** GitHub only at first (proposed), Google added when someone asks.

## Risks

- **Better Auth in public.** A provisional preset and, possibly, a beta release facing the internet. The spike decides; the fallback is to wait for 1.8's release.
- **First public Umbel.** Umbel has only been walked by a small known team. A read-only instance with no private data limits the damage of a defect to availability.
- **Content drift.** Generated skills and a manifest-built corpus keep the instance in step with a ref; the risk is a release that changes a skill without the instance being rebuilt, which the release step covers.
- **Cost of abuse.** Covered by limits and the firewall; the machine's fixed price caps the bill, which is one reason to prefer it to per-use pricing.

## Related

- [#4215](https://github.com/lushly-dev/afd/issues/4215), the epic
- [#3622](https://github.com/lushly-dev/afd/issues/3622), first hosted install (closed), and its [guide](../../../../endpoints/umbel/docs/first-hosted-install.md)
- [#1546](https://github.com/lushly-dev/afd/issues/1546), Umbel
- [#2007](https://github.com/lushly-dev/afd/issues/2007), the owner's own cloud instance, separate; confirming Better Auth on a released 1.8 is tracked there
- [#3629](https://github.com/lushly-dev/afd/issues/3629), Hosted Violet
- [Skill Knowledge Layer](../skill-knowledge-layer/skill-knowledge-layer.proposal.md), skills as structured knowledge
