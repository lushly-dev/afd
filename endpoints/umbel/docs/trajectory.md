# Umbel trajectory watch

**Research date:** October 30, 2026. **Owner:** repository owner; a phase's
owning agent refreshes the rows it depends on before writing its
specification. Dates are the sources' own; "reserved" means Umbel keeps a
seam for it without implementing a draft.

## Five movements

1. **The protocol is done with sessions and is turning to push and identity.**
   MCP 2026-07-28 removed sessions and the initialize handshake. The next two
   revisions, scheduled for 2027-03-30 and 2027-09, are about server-initiated
   events with cursors and webhooks, agent identity and delegation, a single
   result contract and progressive discovery. ChatGPT already consumes webhooks
   built on an earlier design sketch for events. Nothing newer has a final
   specification.
2. **Harnesses are where differentiation moved.** Hooks are the universal
   injection point: Claude Code exposes 33 events and caps each injected
   string at 10,000 characters, putting overflow in a file behind a short
   preview; Codex, Cursor, Gemini and Copilot
   all ship hooks. AGENTS.md and SKILL.md are read natively across harnesses,
   and Agent Skills moved to the Linux Foundation's Agentic AI Foundation on
   2026-10-22.
3. **Memory went first-party, consolidation went offline, and nothing is
   shared across harnesses.** Claude Code auto-memory is per repository and
   machine-local; Codex Memories v2 became the default for fresh profiles on
   2026-10-27, with memories still opt-in, and can import other agents'
   memories; Anthropic, OpenAI and Google all
   consolidate in the background on their own stores. A deployer-owned layer
   shared across harnesses is the unserved need.
4. **Every enterprise platform exposes its context over remote MCP with a
   small facade, and curated knowledge is converging on markdown with
   frontmatter.** Slack, ServiceNow, Atlassian, Microsoft, Salesforce,
   Palantir and Google shipped remote MCP in 2026. Google's Open Knowledge
   Format, now v0.2, and Agent Skills use one concept per file with
   frontmatter; the format reserves optional index and change-log files.
   Microsoft's SharePoint knowledge base is interlinked markdown with
   frontmatter that Copilot creates and maintains; its pages do not inherit
   source permissions, and its updates can reverse people's edits.
   Agent-written curation is shipping and is metered apart from reading.
5. **Governance stays guidance-only through 2027, with a clear bar.** NIST's
   agent-standards work frames auditing and non-repudiation; the EU high-risk
   obligations moved to December 2027. The practical bar is reconstructable
   audit, agent identity plus the human authority behind every write,
   permission inheritance from sources, and provenance on knowledge changes.

## What Umbel reserves because of them

| ID | Reservation | Movement | Where it lands |
| --- | --- | --- | --- |
| R1 | An event log projected from the journal: per-principal cursors, one store behind subscriptions, webhooks, channels and audit | 1 | Architecture sections 4 and 5; phase 0 |
| R2 | A principal on AFD's actor and credentials, with delegation chain, token binding, human presence and policy decision; enterprise-managed authorization on connections | 1, 5 | Architecture section 5; version 0 in phase 0, complete in phase 5 |
| R3 | Audience tags carried inside the result; content-addressed resources with digest, size and cache hints | 1 | Architecture section 5 |
| R4 | Skills delivered three ways: Skills over MCP where supported, as resources, and exported into harness skill directories | 2 | Architecture section 5; phase 1 |
| R5 | Harness adapters with a stable JSON contract and import and export for harness memory directories | 2, 3 | Architecture section 5; [phase 3](phases/3-memory-context/spec.md#10-capture-contract-and-harness-adapters-d79) |
| R6 | Memory class labels, a verification lifecycle in the Open Knowledge Format's terms, inconsistency proposals | 3, 4 | Architecture section 7; lifecycle in phase 2, classes in phase 3, proposals in phase 4 |
| R7 | An Open Knowledge Format v0.2 compatible container on disk | 4 | Architecture section 7; phase 2 |
| R8 | Proposals recorded as decision traces | 4, 5 | Architecture section 5; phase 4 |
| R9 | Mounted MCP servers as the federation path with indexed and live modes | 4 | After phase 2, its own specification |
| R10 | Telemetry in the GenAI semantic conventions with trace context carried into stored records; usage events in the event log | 5 | Architecture sections 5 and 6 |
| R11 | A server card, the well-known catalog file and a registry entry | 1 | Phase 7. Noted 2026-11-09: Loam's [phase 6 specification](../../loam/docs/phases/6-hosts/spec.md#115-the-server-card-the-catalog-and-the-guide) (proposed) serves a SEP-2127 card at `<mcp-url>/server-card` and an optional AI catalog; when Umbel's lands, check that the two use the extension's fields the same way |

## Watchlist

| ID | Item | Status on 2026-10-30 | Next date | What changes for Umbel |
| --- | --- | --- | --- | --- |
| W1 | MCP release cycle, SEP-3398 | Accepted; releases on the last Tuesday of March and September | 2027-03-30, subject to the transition calendar; soft freeze 2.5 months before | Phase specifications pin the revision they target |
| W2 | MCP Events, SEP-3415 | Open pull request, ready for review since 2026-10-28, no sponsor; ChatGPT's webhooks follow an earlier design sketch | Unknown | The event log's poll, stream and webhook projections |
| W3 | Single `tools/call` result contract, SEP-3279 direction | Roadmap commitment; the only proposal has no sponsor | 2027-03 or 2027-09 | The audience projection becomes a renderer |
| W4 | Progressive discovery | Roadmap effort; working group forming; no mechanism text | Unknown | The lazy strategy maps onto whatever ships |
| W5 | Agent identity: DPoP SEP-1932, workload identity SEP-1933, Agent Identity working group | Open pull requests, not drafts (re-checked 2026-11-03 for phase 5: both updated 2026-11-02); first recorded 2026-10-30 as "drafts"; SDKs ship DPoP; enterprise-managed authorization stable since 2026-06-18, with Okta the named provider and rmcp's support client-side only | 2027 | Principal fields fill from standard claims |
| W6 | HTTP over stdio | Transports working group chartered 2026-08-23; no SEP | 2027 | Transport is the SDK's concern |
| W7 | Tasks to core | Beta, destination core, no date | 2027-09 at the earliest | Long jobs stay behind the extension |
| W8 | Interceptors, SEP-1763 | Draft | Unknown | Internal hooks only until it lands |
| W9 | Agent Skills versioning and security guidance | On the foundation's roadmap after the 2026-10-22 donation | Unknown | Signed, versioned packs align when the format does |
| W10 | Apache Ossie ontology working group | Incubating since 2026-07-08; metrics vocabulary converging | Unknown | A plugin may mount an Ossie bundle; Umbel defines no metrics |
| W11 | Open Knowledge Format | v0.2, adding `sources`, `generated`, `verified`, `status` and `stale_after` to v0.1 of 2026-06-12; refreshed 2026-11-01: still v0.2, every timestamp needs an explicit UTC offset (2026-08-21) | Unknown | The on-disk convention follows the format; phase 2's container (D56) |
| W12 | OpenTelemetry GenAI conventions | Own repository since June 2026, status development, no tagged release | Unknown | Pin the development schema; expect attribute churn |
| W13 | NIST agent standards | Concept paper 2026-02-05; initiative 2026-02-17 | 2027 | Audit fields map to its auditing and non-repudiation pair |
| W14 | EU AI Act high-risk obligations | Moved to 2027-12-02 by the 2026 omnibus | 2027-12 | Reconstructable logs suffice until then |
| W15 | Claude Code channels and 2026-07-28 | Channel servers must negotiate 2025-11-25 or earlier; channels are a research preview | Unknown | Keep the SDK's 2025-11-25 compatibility for push paths |
| W16 | Skills over MCP client support | SEP-2640 Final (2026-11-01 refresh); full support in MCPJam, mcpc and fast-agent (full since the client matrix's 2026-10-30 change), partial in ChatGPT and the MCP Inspector, none in Claude, Claude Code, Cursor or VS Code | Unknown | Resources and harness exports stay required delivery paths |
| W17 | WASI 0.3 in wasmtime's long-term line, and the Rust `wasm32-wasip3` target | Added 2026-11-01: WASI 0.3.0 ratified 2026-06-11 (0.3.2 on 2026-10-13); wasmtime supports it by default since 46.0.0, but the 48 long-term line does not list `component-model-async` in its stability tiers and wasmtime-wasi 48 has `p3` only as an opt-in feature; `wasm32-wasip3` is Tier 3 on Rust 1.99 and Tier 2 from 1.100 (2026-11-12). Restated 2026-11-01 after review: the runtime, not the target, is the binding constraint | A wasmtime long-term line with the async component model supported (about 60, around 2027-08), or an owner decision to leave the long-term line | WIT world 2.0.0 with async exports ([D38](decisions.md)) |
| W18 | Harness hook contracts and transcript formats | Added 2026-11-01. Claude Code: 33 events; `additionalContext` capped at 10 000 characters with overflow to a file behind a preview; `SessionEnd` hooks share 1.5 seconds by default, raised by a per-hook `timeout` up to 60; `transcript_path` may lag. Cursor: `sessionStart` takes `additional_context`, stdin has `transcript_path` and `user_email`. Transcript contents are not a documented contract for either. Refreshed 2026-11-02: `async: true` runs a Claude Code command hook in the background; `SessionStart` sources `startup`, `resume`, `clear`, `compact`, `fork`; Claude Code transcript structure read from 25 local sessions (phase 3 section 10.3). Cursor's `additional_context` goes to "the conversation's initial system context" and `sessionStart` is fire-and-forget, so it has no profile yet | Unknown | Capture contract version 1 stays; `umbel-hook`'s turn rules and fixture change ([D79](decisions.md)) |
| W19 | PostgreSQL major releases and end-of-life dates | Added 2026-11-09 for phase 6: 16, 17 and 18 supported (ends of life 2028-11-09, 2029-11-08 and 2030-11-14); 14 ends 2026-11-12; 19 RC 1 on 2026-10-15, general availability planned 2026-11-19 | 2026-11-19 (19); each November's update release | The `backends` job's majors and the doctor's end-of-life table ([phase 6](phases/6-backends/spec.md#trajectory-refresh), D135) |
| W20 | Key services' destruction behaviour | Added 2026-11-09 for phase 6: AWS KMS deletes after a 7 to 30 day wait (default 30), up to 24 hours later, and leaves key material in CloudHSM cluster backups; Google Cloud KMS schedules destruction (30 days by default) and keeps material up to 45 days from the scheduled time, backups included; Azure Key Vault keeps deleted keys recoverable 7 to 90 days (default 90); Vault transit deletes only with `deletion_allowed`; `cryptoki` 0.12.1 (2026-09-16) and SoftHSM 2.7.0 and 2.6.1 | 2027-05-09, or when a deployer names a service | The erasure horizon's key-service delay and the `pkcs11` key service ([phase 6](phases/6-backends/spec.md#trajectory-refresh), D149) |
| W21 | MCP Server Cards, SEP-2127 | Added 2026-12-06 for phase 7: the SEP is Final (merged 2026-10-06); the extension is at stage Beta; `ext-server-card` `schema.ts` (commit `28db12c9`, 2026-11-19) requires `$schema`, `name`, `version` and `description`, and its `$schema` URL answers 404 | When the extension leaves Beta | The card's fields and vendored schema ([phase 7](phases/7-distribution-guides/spec.md#trajectory-refresh)) |
| W22 | AI Catalog, the well-known catalog file | Added 2026-12-06 for phase 7: v0.9.0 (2026-11-22) is a release candidate for 1.0; documents say `"specVersion": "0.9"`; identifiers `urn:air:{publisher}:{name}[:{kind}]` | When 1.0 is published | The catalog's `specVersion` constant ([phase 7](phases/7-distribution-guides/spec.md#trajectory-refresh)) |
| W23 | The official MCP Registry | Added 2026-12-06 for phase 7: still a preview with possible data resets; `server.json` schema `2025-12-11`; an `oci` package's name label is read from each platform's image configuration; GitHub OIDC grants `io.github.<owner>/*` to any workflow of that owner; `mcp-publisher` v1.8.23 (2026-12-06) | When the registry reaches general availability | The registry job's environment and pinned publisher ([phase 7](phases/7-distribution-guides/spec.md#trajectory-refresh)) |
| W24 | MCP Bundles (MCPB) | Added 2026-12-06 for phase 7: manifest `0.4` latest, `0.3` default; no CPU-architecture field (mcpb#10); Claude Desktop on macOS unpacks binaries without the execute bit (mcpb#294, open); Claude Desktop is the only confirmed client and its directory takes no bundles | When mcpb#294 closes | Whether phase 7 publishes a bundle ([phase 7](phases/7-distribution-guides/spec.md#trajectory-refresh), owner question 4) |
| W25 | Release runners and Rust targets | Added 2026-12-06 for phase 7: native `ubuntu-24.04-arm`, `macos-15`, `macos-15-intel` and `windows-2025` runners; `macos-14` retired 2026-11-02; `x86_64-apple-darwin` Tier 2 with host tools since Rust 1.90 | 2027-08, if the announced end of x86_64 macOS runners holds (not confirmed now that `macos-26-intel` exists) | A universal macOS binary built on an Arm runner ([phase 7](phases/7-distribution-guides/spec.md#trajectory-refresh)) |
| W26 | Code signing for macOS and Windows | Added 2026-12-06 for phase 7: Developer ID software must be notarized and a standalone binary cannot be stapled; unsigned Windows executables meet a strong SmartScreen block on downloaded files | When the owner holds the identities | Signing in the release workflow ([phase 7](phases/7-distribution-guides/spec.md#trajectory-refresh), owner question 3) |

## Refreshes

| Date | For | Rows | What changed |
| --- | --- | --- | --- |
| 2026-10-31 | [Phase 0 specification](phases/0-host-skeleton/spec.md#trajectory-refresh) | W1, W2, W5, W6, W12, W15 and the `rmcp` library row | Nothing that changes the design. W1: roadmap unchanged since 2026-08-22, next revision 2027-03-30. W2: SEP-3415 still open, review required, last updated 2026-10-31. W5: SEP-1932 and SEP-1933 still open; the Agent Identity working group is still forming. W6: still a roadmap item with no SEP. W12: no release or tag yet. W15: channels still a research preview, and Claude Code still does not register a channel server that negotiates 2026-07-28. `rmcp` 3.8.0 was published on 2026-10-26 and is what the `afd` crate's 3.7 requirement resolves |
| 2026-11-01 | [Phase 1 specification](phases/1-plugin-contract/spec.md#trajectory-refresh) | W1, W2, W15, W16, the new W17, and the wasmtime, wit-bindgen and `rmcp` library rows | W1 and W2 unchanged (next revision 2027-03-30, subject to confirmation; SEP-3415 still open, last updated 2026-10-31). W16: SEP-2640 is Final; full client support in MCPJam, mcpc and fast-agent (fast-agent full since 2026-10-30; corrected after review), partial in ChatGPT and the MCP Inspector, none in Claude, Claude Code, Cursor or VS Code. W17 added: WIT world 1 targets WASI 0.2 (D38); the binding constraint is wasmtime 48's support for the async component model, not `wasm32-wasip3`. wasmtime 50.0.1 on 2026-10-29 with 48.0.8 and 36.0.20; 48 and 36 are the long-term lines, so Umbel takes 48 (D39). wit-bindgen 0.63.0; `cargo-component` being deprecated. `rmcp` 3.8.0 has the client transports the mounted loader needs (D43) |
| 2026-11-01 | [Phase 2 specification](phases/2-knowledge/spec.md#trajectory-refresh) | W1, W2, W3, W4, W11, W16 and the tantivy, rusqlite and SQLite, tree-sitter, petgraph, pulldown-cmark, `saphyr-parser` and `rmcp` library rows | Nothing that changes the design. W1: 2026-07-28 still latest; the roadmap (changed 2026-10-23) names a tool-result-shape redesign and progressive discovery under a forming Core Primitives working group. W2: SEP-3415 open, last updated 2026-10-31. W3: SEP-3279 open, last updated 2026-08-19. W4: no mechanism text. W11: OKF still v0.2; its last change (2026-08-21) requires an explicit UTC offset on every timestamp. W16 unchanged. tantivy 0.27.0 (2026-10-17, MSRV 1.88); rusqlite 0.41.1 (2026-10-28, MSRV 1.89) bundling SQLite 3.54.1; tree-sitter 0.27.1 (2026-10-08, MSRV 1.90) with grammars for Rust 0.24.2, Python 0.25.0 and TypeScript 0.23.2; petgraph 0.8.3; pulldown-cmark 0.13.6 (2026-10-30); `saphyr-parser` 0.3.3; `rmcp` 3.8.0 |
| 2026-11-01 | [Phase 2 specification, revision](phases/2-knowledge/spec.md#revision-2026-11-01) | The tantivy and tree-sitter library rows, from the crates' sources | tantivy 0.27.0's `QueryParser` refuses a bare `term*` (`PhrasePrefixRequiresAtLeastTwoTerms`) and sets no clause or expansion limit; `en_stem` needs the `stemmer` feature and LZ4 the `lz4-compression` feature; `tantivy-query-grammar` 0.27.0 exposes the AST Umbel now walks (D58). tree-sitter 0.27.1 has cancelling progress callbacks for parsing and queries and `QueryCursor::set_match_limit`; tree-sitter-typescript 0.23.2's `LANGUAGE_TSX` parses JavaScript; tree-sitter-javascript is 0.25.0, MIT |
| 2026-11-01 | [Phase 3 specification](phases/3-memory-context/spec.md#trajectory-refresh) | W1, W2, W5, the new W18, movement 3 and the rusqlite, SQLite, tantivy and `rmcp` library rows | One change to the design: `SessionEnd`'s 1.5-second default budget, so the settings template sets `timeout` and `Stop` captures early. W1: 2026-07-28 still current. W2: SEP-3415 open, last updated 2026-10-31. W5: human-presence attestation only under discussion. Codex memories: off by default, generated state; its memories page does not mention importing other agents' memories, and the changelog claim in movement 3 was not re-checked. Claude Code auto memory: per repository, first 200 lines or 25 KB. SQLite 3.54.1 as bundled has FTS5 with `secure-delete` (D70). rusqlite 0.41.1, tantivy 0.27.0, `rmcp` 3.8.0 unchanged |
| 2026-11-02 | [Phase 3 specification](phases/3-memory-context/spec.md#trajectory-refresh), revision | W18, the `chacha20poly1305` library row, and S14 to S16 re-read | No change to the architecture. W18 as its row says. `chacha20poly1305` 0.11.0, Apache-2.0 OR MIT, MSRV 1.85 (D82). The push defences are unmeasured: S15 tested no labels, S16's labels stop content binding a protected argument, and S14 assumes a shared bank or identity disguise |
| 2026-11-03 | [Phase 5 specification](phases/5-auth-hosted/spec.md#trajectory-refresh) | W1, W2, W5, W7, MCP Authorization 2026-07-28 and its discovery and security pages, elicitation, the enterprise-managed authorization and Tasks extensions, the IETF OAuth drafts, and the `rmcp`, `jsonwebtoken` and tantivy library rows | One change to the design: URL-mode elicitation (MCP 2026-07-28, marked "may change") lets the host verify a person out of band, which form mode cannot, so the approval relay goes through a person page (question 6). W1: roadmap unchanged since 2026-08-22; human-presence attestation still under discussion. W2: SEP-3415 open, updated 2026-11-03. W5: SEP-1932 and SEP-1933 open, updated 2026-11-02; enterprise-managed authorization is stable in `ext-auth` (revision 2026-07-28, last commit 2026-10-23) and asks nothing new of a resource server. W7: `ext-tasks` revision 2026-07-28, last commit 2026-10-20; per-request authorization and unguessable ids are MUSTs. OAuth 2.1 draft 17 (MCP cites 13), ID-JAG draft 06 (EMA cites 04), Client ID Metadata Document draft 03. `rmcp` 3.8.0: server-side auth absent, `TaskManager` in memory; `jsonwebtoken` 11.1.0; tantivy 0.27.0 exposes `Bm25StatisticsProvider`. Revised the same day after the specification's review: the elicitation rules that servers "MUST bind elicitation requests to the client and user identity" and "MUST NOT rely on URL mode elicitation to authorize users for themselves" are addressed in its section 7.5; enterprise-managed access tokens carry the resource authorization server's `sub`, so identity namespaces join it to the identity provider's login; `jsonwebtoken` 11.1.0's defaults (`validate_nbf` false, any-member `aud`, no `typ` or `kid` check) are not relied on |
| 2026-11-09 | [Phase 6 specification](phases/6-backends/spec.md#trajectory-refresh) | The new W19 and W20; PostgreSQL's sequences, row security, `pg_control_system()`'s privileges, `search_path` and `pg_temp`, field limits, pooling proxies and connection parameters; the `tokio-postgres`, `tokio-postgres-rustls`, `deadpool-postgres`, `cryptoki` and tantivy library rows; revised after the specification's review | Nothing that changes the architecture. Every key service checked delays real destruction, and one keeps deleted material in its backups, so the erasure horizon includes the key service's delay (D149). `pg_control_system()` is not revoked from `PUBLIC` in PostgreSQL 18's catalog script, so the runtime role can re-check the keyring's separation at every start. PgBouncer's transaction pooling never supports `SET` or session advisory locks. PostgreSQL 16 to 18 supported, 14 ending 2026-11-12, 19 planned for 2026-11-19. Sequences are not gapless and promise no commit order, so revisions come from a locked row. Superusers, `BYPASSRLS` roles and unforced owners bypass row security. `pg_control_system()` gives the cluster's `system_identifier`; the documentation states no default privilege. `tokio-postgres` 0.7.18 (MSRV 1.85) supports required channel binding, which `tokio-postgres-rustls` 0.14.0 supplies; `deadpool-postgres` 0.14.2. tantivy 0.27.0's `Directory` is a public trait. W1, W2, W5 and W7 not re-checked |
| 2026-12-06 | [Phase 7 specification](phases/7-distribution-guides/spec.md#trajectory-refresh) | R4, R11, the new W21 to W26, and multi-architecture images | Nothing that changes the architecture. A server card must carry `version`; the catalog file's current `specVersion` is `0.9`; the registry reads an image's name label per platform; a desktop bundle cannot choose a binary by CPU architecture, and Claude Desktop on macOS unpacks binaries without the execute bit (mcpb#294) |

## Deliberately not chased

The result contract's wire shape or any progressive-discovery API before
they are final; HTTP over stdio; DPoP or workload-identity enforcement on
the server; an agent-to-agent endpoint or an agents extension; interceptors
as a product; building a gateway or a registry; MCP Apps rendering;
computer-use affordances; a graph database or a graph-retrieval engine; a
proprietary ontology for people, roles or policies; text provenance
standards; a skill-signing scheme ahead of the foundation's; EU high-risk
conformance tooling; capturing decision traces from other systems of record,
where Umbel is not in the write path.

## Sources

Protocol: [MCP roadmap](https://modelcontextprotocol.io/development/roadmap) (2026-08-22);
[2026-07-28 release](https://blog.modelcontextprotocol.io/posts/2026-07-28/);
[SEP-3398](https://modelcontextprotocol.io/seps/3398-release-cycle-updates) (accepted 2026-10-14);
[SEP-3392 extension lifecycle](https://modelcontextprotocol.io/seps/3392-extension-lifecycle);
[Tasks and Events working group](https://modelcontextprotocol.io/community/working-groups/tasks-events) (renamed 2026-10-16);
[subscriptions](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/subscriptions);
[SEP-3415 pull request](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3415);
[SEP-3415 summary](https://hookdeck.com/webhooks/guides/what-are-mcp-events) (2026-10-26, secondary);
[ChatGPT MCP Events](https://developers.openai.com/plugins/build/mcp-events);
[SEP-3279](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3279) (2026-08-19);
[SEP-1932 DPoP](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/1932);
[SEP-1933 workload identity](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/1933);
[Enterprise-managed authorization stable](https://blog.modelcontextprotocol.io/posts/enterprise-managed-auth/) (2026-06-18);
[Skills over MCP](https://modelcontextprotocol.io/extensions/skills/overview);
[extension client matrix](https://modelcontextprotocol.io/extensions/client-matrix);
[Server Cards, SEP-2127](https://modelcontextprotocol.io/seps/2127-mcp-server-cards);
[client best practices](https://modelcontextprotocol.io/docs/2026-07-28/develop/clients/client-best-practices);
[A2A 1.0](https://a2a-protocol.org/latest/specification/);
[Agent Skills donation](https://www.anthropic.com/news/donating-agent-skills-to-the-agentic-ai-foundation) (2026-10-22);
[Cedar delegation chains](https://aws.amazon.com/blogs/security/enforce-least-privilege-authorization-in-multi-agent-ai-chains-using-cedar/) (2026-07-06);
[Entra Agent ID](https://learn.microsoft.com/en-us/entra/agent-id/whats-new-agent-id).

Harnesses: [Claude Code hooks](https://code.claude.com/docs/en/hooks),
[memory](https://code.claude.com/docs/en/memory),
[scheduled tasks](https://code.claude.com/docs/en/routines),
[channels](https://code.claude.com/docs/en/channels),
[cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging);
[Codex changelog](https://learn.chatgpt.com/docs/changelog) and
[memories](https://learn.chatgpt.com/docs/customization/memories.md) (2026-10-27);
[Cursor hooks](https://cursor.com/docs/agent/hooks);
[Gemini CLI hooks](https://geminicli.com/docs/hooks/);
[Copilot CLI hooks](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference);
[Anthropic tool search](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool);
[harness source study](https://arxiv.org/abs/2609.00006) (2026-07-15);
[adaptive tool shortlists](https://arxiv.org/html/2605.24660v1) (May 2026);
[OpenTelemetry GenAI MCP conventions](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/mcp.md).

Enterprise context: [Work IQ APIs](https://www.microsoft.com/en-us/copilot/blog/2026/06/02/announcing-the-new-work-iq-apis/) (2026-06-02);
[SharePoint knowledge base announcement](https://techcommunity.microsoft.com/blog/spblog/introducing-a-team-knowledge-base-curated-by-copilot-and-agents/4564203) (2026-10-14) and
[documentation](https://learn.microsoft.com/en-us/sharepoint/sharepoint-knowledge-base);
[Open Knowledge Format specification](https://github.com/GoogleCloudPlatform/knowledge-catalog/blob/main/okf/SPEC.md) (v0.2) and
[announcement](https://cloud.google.com/blog/products/data-analytics/how-the-open-knowledge-format-can-improve-data-sharing) (v0.1, 2026-06-12);
[Glean MCP gateway](https://www.glean.com/blog/introducing-glean-mcp-gateway);
[Atlassian Teamwork Graph](https://siliconangle.com/2026/05/06/atlassian-opens-teamwork-graph-pushes-rovo-agentic-execution-team-26/) (2026-05-06);
[Slack MCP](https://docs.slack.dev/changelog/2026/02/17/slack-mcp/) (2026-02-17);
[Salesforce Agent Context Engine](https://www.salesforce.com/blog/agent-context-engine-trusted-shared-context/) (2026-10-20);
[ServiceNow MCP](https://newsroom.servicenow.com/press-releases/details/2026/ServiceNow-opens-its-full-system-of-action-to-every-AI-Agent-in-the-enterprise/default.aspx) (2026-05-05);
[Palantir Ontology MCP](https://palantir.com/docs/foundry/ontology-mcp/);
[context graphs thesis](https://foundationcapital.com/ideas/context-graphs-ais-trillion-dollar-opportunity) (2025-12-22);
[data context layers](https://a16z.com/your-data-agents-need-context/) (2026-03-10);
[Apache Ossie](https://snowflake.com/en/blog/apache-ossie-open-semantic-interchange-incubator) (2026-07-08);
[NIST agent standards note](https://labs.cloudsecurityalliance.org/research/csa-research-note-nist-ai-agent-standards-20260416-csa-style/) (2026-04-16);
[EU omnibus delay](https://labs.cloudsecurityalliance.org/research/csa-research-note-eu-ai-act-omnibus-vii-deadline-delay-20260/);
[Copilot pricing split](https://futurumgroup.com/insights/microsoft-splits-the-copilot-pricing-model-into-everyday-and-advanced-ai/) (2026-09-30).

Storage (phase 6, 2026-11-09): [PostgreSQL versioning policy](https://www.postgresql.org/support/versioning/);
[PostgreSQL 19 RC 1](https://www.postgresql.org/about/news/postgresql-19-rc-1-released-3409/) (2026-10-15);
[sequence functions](https://www.postgresql.org/docs/18/functions-sequence.html);
[row security policies](https://www.postgresql.org/docs/18/ddl-rowsecurity.html);
[system information functions](https://www.postgresql.org/docs/18/functions-info.html);
[libpq connection parameters](https://www.postgresql.org/docs/18/libpq-connect.html);
[`system_functions.sql`, REL_18_STABLE](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/catalog/system_functions.sql);
[CREATE FUNCTION](https://www.postgresql.org/docs/18/sql-createfunction.html);
[limits](https://www.postgresql.org/docs/18/limits.html);
[PgBouncer features](https://www.pgbouncer.org/features.html).
Key services (phase 6, 2026-11-09): [deleting an AWS KMS key](https://docs.aws.amazon.com/kms/latest/developerguide/deleting-keys.html);
[Google Cloud KMS destroy and restore](https://docs.cloud.google.com/kms/docs/destroy-restore);
[Azure Key Vault soft-delete](https://learn.microsoft.com/en-us/azure/key-vault/general/soft-delete-overview);
[Vault transit API](https://developer.hashicorp.com/vault/api-docs/secret/transit).
