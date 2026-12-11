# Umbel architecture

| Field | Value |
| --- | --- |
| Status | Living document; the through line every phase implements against |
| Owner | Repository owner; each phase's owning agent proposes amendments by pull request |
| Elevation | Infrastructure, libraries, interfaces, principles and phases. No code. Interfaces are described by their invariants and minimum contents; each phase's specification settles the exact shapes |
| Read first | [STATUS.md](STATUS.md) for what is done; then this document; then the [decision log](decisions.md) |
| Companion documents | [Proposal](proposal.md) (approved rationale), [Trajectory watch](trajectory.md), [Research](research.md), [Sources](sources.md) |

Where this document and the proposal differ, this document is current and the
proposal is corrected. Terms are defined in the [glossary](#12-glossary).

## 1. Vision

Umbel is a shared system, reachable over MCP and as a CLI, that augments a
team's environments and agent harnesses with the team's own knowledge,
memory, context, tools and connections into its systems. It ships empty.
Capability arrives as plugins: some built here as examples and first-party
defaults, most built by the people who deploy it, for their own stack,
without touching this codebase. The frontier model calling it does the
reasoning; Umbel makes that model better informed, better remembered and
better connected, and keeps every answer traceable to its source.

Every phase should be able to answer one question: does this bring a
deployment closer to running Umbel with its own plugins, its own content and
its own backends, on its own terms?

## 2. Principles

1. **Empty host.** Umbel owns transport, discovery, auth, approvals, the
   journal and its event log, the plugin loader, the workspace, and brokered
   access to the stores. It owns nothing domain-specific. If a feature could
   be a plugin, it is a plugin.
2. **Plugins are the unit.** A plugin contributes commands, connectors,
   backends, packs, skills and AFD contexts under a manifest and declared
   capabilities. Plugins do not depend on each other; the host provides shared
   services through capability grants, listed in the
   [host services catalog](#host-services-catalog).
3. **Everything is a command.** One registry serves MCP, the CLI and
   in-process callers. No surface defines behavior the others lack. Command
   names follow AFD's `domain-action` rule, which the registry enforces.
4. **No model in the request path.** The host never calls a language model to
   answer a request. A curator process may use a configured model for
   background extraction and consolidation, and the calling model may be
   handed a prompt and a schema to do extraction itself.
5. **Content lives in the workspace.** Configuration, content roots, schema,
   packs, the plugin list and backend choice belong to the deployer. The
   binary ships defaults for all of them and bakes in none of a particular
   organization.
6. **Deterministic core, judgment at the edges.** Search, graph, validation,
   hygiene, consolidation candidates and replay are deterministic. Drafting,
   extraction and review belong to models and people, outside the core.
7. **Provenance on everything.** Every stored record carries the
   [provenance envelope](#5-interfaces). Facts are invalidated, never
   overwritten. The host refuses a store write that drops the envelope.
8. **Durable knowledge changes by proposal, or carries its standing.** Memory
   is agent-writable and expiring. The knowledge base changes only through a
   proposal that a policy or a person approves, per area. *Amended 2026-11-11
   ([D157](decisions.md); the owner has not yet read the wording):* a plugin
   may also keep durable records that agents write directly, provided every
   such record carries its standing. It is unverified until a person affirms
   it, or until the host's own deterministic check finds that its wording is
   whole sentences, word for word, of the person's own part of a source that
   is theirs and that did not reach the host as a command's input. It is
   labelled so on every read, and where verified content only is asked for it
   is left out unless a person affirmed it or the deployment admits records
   that passed that check.
9. **Stored content is untrusted input.** Results carry provenance labels,
   writes are scanned against a policy, plugins are sandboxed, raw tokens are
   never forwarded, and agent output is never auto-promoted. *Amended
   2026-11-11 ([D157](decisions.md)):* nothing an agent's call claims or
   passes decides a record's standing, its own or another's. A person's
   decision and the host's own check do.
10. **Permission-aware from the first plugin.** From phase 2, every document
    and chunk carries an access field; the caller's principal reaches the
    store; the store filters inside the query, before ranking.
11. **Stateless and horizontal.** No in-memory sessions, handles as
    arguments, integrity-checked request state, scale behind gateways.
    Instances behind one URL share the confirmation key and the approval
    nonce store. One binary is excepted: the Loam OS host holds a
    supervisor, a reaper and a proxy in its process, rebuilt from its records
    on disk at restart ([D207](decisions.md)).
12. **Small surfaces, measured.** A few first-class tools with lazy discovery
    for the rest, the hybrid strategy decided in [D27](decisions.md);
    concise and detailed result formats;
    an evaluation harness runs on every ranking or surface change.
13. **Same interface at every scale.** A profile switches lanes and backends;
    the tool surface, the eval harness and the plugin contract do not change.
14. **Every mutation is an event.** Knowledge and memory writes are commands,
    so the AFD journal records them. The event log is a projection of those
    journal entries with record references, provenance and per-principal
    cursors; subscriptions, webhooks, harness channels and audit read it.
15. **AFD first.** Where AFD has or proposes a mechanism, Umbel uses or
    extends it and records any divergence as a decision.
    [Section 6](#6-built-on-afd) is the map.
16. **Spaces do not mix.** A deployment holds one or more spaces, each an
    isolated knowledge base with its own content, stores, memory, events,
    packs, curator policy and permissions. Every read and write names its
    space; nothing crosses spaces unless a caller explicitly asks for several
    it can read, and results stay labeled by space.

## 3. System shape

```mermaid
flowchart LR
    subgraph Callers
        H["Agent harnesses and models"]
        CLI["Scripts, CI, people"]
    end
    subgraph Umbel
        T["Surfaces: MCP stdio and HTTP, CLI, library"]
        A["Auth middleware"]
        R["Command registry, discovery, approvals"]
        J["Journal and event log"]
        L["Plugin loader: compiled, WebAssembly, mounted MCP"]
        G["Host services: stores, events, HTTP, secrets"]
        W["Workspace: spaces, config, packs, plugin list, profile"]
    end
    subgraph Plugins
        K["knowledge"]
        M["memory"]
        CX["context"]
        C["curator"]
        S["sources and connectors"]
        X["deployer plugins"]
    end
    subgraph Backends
        B["Store traits: documents, index, graph, memory"]
        E["Embedded reference backend"]
        O["Alternative backends"]
    end
    H --> T
    CLI --> T
    T --> A --> R --> L
    R --> J
    L --> K & M & CX & C & S & X
    K & M & CX & C & S -->|grants| G
    G --> B
    B --> E
    B --> O
    W --> R
    S --> Ext["External systems and sources"]
    H -. "hooks: context, capture" .-> T
    J -. "events: subscriptions, webhooks" .-> H
```

Responsibilities, not deployment topology. A single binary runs all of it for
a team; the same binary runs behind a gateway with shared backends for an
organization.

## 4. Components

| Component | Responsibility | Not its job |
| --- | --- | --- |
| Surfaces | MCP 2026-07-28 over stdio and Streamable HTTP, and 2025-11-25 clients through the SDK; the CLI with JSON envelopes and the AFD CLI's exit codes; in-process library use | Defining behavior a sibling surface lacks |
| Registry and discovery | One command registry; bootstrap help, docs and schema; lazy discover, detail and call; batch and pipe; AFD contexts; docs generated from the live registry | Advertising anything that cannot be called |
| Auth middleware | The tower layer from [MCP Authorization](../../../docs/features/complete/mcp-authorization/mcp-authorization.proposal.md): token verification, protected-resource metadata, per-command scopes, then the principal projected onto the command context; modes from none to gateway-trusted. *Decided 2026-11-04 with the [phase 5 specification](phases/5-auth-hosted/spec.md) (D107, D108, D112, D114, D129):* modes `none`, `oauth` and `gateway`; RFC 9068 tokens with exactly one audience, the canonical resource URI; identity namespaces; per-space scopes resolved per call that only narrow access, checked after readability; a gateway verified by a pinned channel and a signed per-request assertion; one person, one principal across the CLI and hosted identity | Owning any identity provider; being an authorization server |
| Approvals, confirmations, journal, telemetry | From the `afd` crate: approval policies and tokens, confirmation prompts, the append-only journal with replay, telemetry events | Business policy about what needs approval; that is per command and per workspace |
| Journal policies | An embedder's per-command `required`, `buffered` or `droppable` policy (D208, D221, D224): a required call's intent written and synced to `state/journal.ahead.jsonl` before its handler, and refused with `JOURNAL_UNAVAILABLE` when it cannot be; a buffered entry held while the journal is down; the live `writable`, `pending` and `dropped` | No policy by default: with none set the journal stays fail-open (D66), and a plugin manifest cannot set one |
| Event log | A journal projection: each mutation command's entry becomes an event with a record reference, the provenance envelope and per-principal cursors, in one stream per space; replay by cursor; the store behind subscriptions, webhooks, harness channels and audit | Guaranteeing delivery to a disconnected consumer; consumers resume by cursor |
| Plugin loader | Three kinds: compiled-in crates, WebAssembly components against the host WIT world, mounted external MCP servers; the [Plugin Discovery](../../../docs/features/proposed/plugin-discovery/plugin-discovery.spec.md) protocol version, conflict policy, command origin and diagnostics; capability grants | Plugin discovery by scanning; plugins calling plugins |
| Host services | The grants in the catalog below; provenance enforcement on every store write; permission filtering on every store read | Domain logic |
| Workspace | Deployer-owned directory: configuration; spaces, each with its content roots, schema, packs, plugin settings and backend; the plugin list; the scale profile | Anything company-specific inside the binary |
| Store traits | Document store, search index, graph, memory store, instantiated per space; a conformance suite every backend passes | Choosing a vendor for the deployer |
| Embedded reference backend | Fielded lexical index, embedded key-value store, in-memory graph loaded from it, a memory store with its own lexical lane in SQLite FTS5 and per-record keys in a separate key file ([D70](decisions.md), [D82](decisions.md), [D83](decisions.md)), optional local embeddings. *Approved 2026-11-09 with the [phase 6 specification](phases/6-backends/spec.md):* certified against store traits version 3 ([D134](decisions.md)) | Multi-instance hosting; that is an alternative backend's job |
| PostgreSQL backend | *Approved 2026-11-09 with the [phase 6 specification](phases/6-backends/spec.md), revised after its review ([D131](decisions.md) to [D141](decisions.md), [D149](decisions.md)):* every store trait on PostgreSQL 16 or later, one schema per space, every content value and text-bearing identifier sealed before it reaches the database, with lookup values for what SQL must find, daily epoch keys kept in a separate keyring and, where forget must be final, wrapped under keys a key service destroys; forced row security behind the in-query filter, the embedded backend's tantivy index over a database-backed directory, and certification on the deployer's own server; with owner question 2, the host's state for several machines ([D145](decisions.md)) | Reading content in SQL; choosing a hosting provider for the deployer |
| knowledge plugin | Ingest, chunk, index, structural graph, search, open, find, metadata, citations; the proposal, approve and reject commands for the knowledge base; the eval harness | Writing to the knowledge base outside a proposal |
| memory plugin | Scoped, bitemporal, expiring memory in three classes; capture from harness hooks; recall; invalidate, confirm, forget and sweep; import and export of harness memory | Promoting anything to the knowledge base |
| context plugin | Budgeted context bundles assembled from the stores through host grants ([D78](decisions.md)) | Calling the knowledge or memory plugins; writing anything |
| curator plugin | Settling window, deterministic candidates and conflict sets, drafting proposals with evidence, re-verification and inconsistency proposals, rejection feedback; runs on a schedule, started by cron, CI or a hook. It reads memory and documents through grants and reaches proposals only through a pipeline it ships as data ([D90](decisions.md)); the host attests it as the drafter and the knowledge plugin verifies every claim of its drafts against the memory store ([D91](decisions.md)), and in phase 4 it uses no model ([D100](decisions.md)), the owner's decisions of 2026-11-03 | Running in the request path; approving its own proposals; writing knowledge outside a proposal; writing memory ([D104](decisions.md)) |
| sources and connectors | Change detection, permission mirroring, indexed-copy and live modes; mounted external MCP servers as the federation path across vendor systems | Copying content the caller is not allowed to see |
| Evaluation harness | Seeded queries with unanswerables, recall and ranking metrics, logged result ids, a calibrated judge | Replacing human review of content |
| Retrieval benchmark | `umbel-bench` ([#3697](https://github.com/lushly-dev/afd/issues/3697), [README](../bench/README.md)): public datasets pinned by SHA-256 and never in the tree, dev and held-out splits cut once and committed, writes and asks only through a built binary's served commands, retrieval recall at k | Linking an Umbel crate (a test and the `client` sublayer hold that); answer accuracy; a gate in CI |
| Distribution | Per-platform binaries, a bundle for desktop hosts, an OCI image, a registry entry, a server card | A hosted service; deployers host it |

### Host services catalog

Every grant is scoped to the spaces a plugin is enabled for and the caller
may read; isolation between spaces is enforced here, not by plugins.

| Grant | The host provides | Rule |
| --- | --- | --- |
| config | The plugin instance's validated configuration | Read-only; phase 1 ([D42](decisions.md)) |
| log | Lines into the host log, tagged with the instance | Capped per call; never into the journal; phase 1 |
| packs | The plugin's own packs, the call's space's effective copy | Only its own packs; phase 1 |
| content, content_write | Read, and replace by rename, files under the space's collection roots | Confined to each root; the write side needs an `allow` list; phase 2 ([D54](decisions.md)) |
| documents, documents_write | Read and write the document store | Writes without the provenance envelope are refused; the write side needs an `allow` list; phase 2 |
| records, records_write | Read and write the plugin's own records (proposals, sync state) in the document store. *Decided 2026-11-11 with the [records host specification](plugins/ideas/host-records.spec.md) ([D159](decisions.md) to [D169](decisions.md)), under the owner's direction of that date; he has not yet read it:* for a kind a compiled plugin's manifest declares, also find it by key, standing and text, match texts against it by words and, where an instance's own eval admits a model, by meaning, read each record with its standing label, and, inside a call a person decided, affirm a record or mark as the person's own a document in a collection that no command writes files into | Namespaced by plugin instance; phase 2. *From D159 to D169:* a declared kind is indexed in the same store and transaction as the record; the reader filter is a clause of every statement and statistics count only what the reader may read; the host sets a declared record's access set (private by default) and, for a standing kind, its authority; text is scanned at put, and the host's services write none of it to the journal; a standing record's wording never changes; compiled plugins only |
| index, index_write | Query and update the search index | Queries are filtered by the caller's principal; the write side needs an `allow` list and may make derivation reads; phase 2 |
| graph, graph_write | Query and update the graph | Traversal returns only nodes the caller may read; as the index; phase 2 |
| memory, memory_write | Read memory records, and write, invalidate, confirm, forget and sweep them | Reads are filtered by the caller's reader filter inside the query; the host fills the scope's identity and the authority, scans the text, checks access, ownership and authority from the grant's own policy keys, and passes the quota; the write side needs an `allow` list; compiled plugins only; phase 3 ([D74](decisions.md)) |
| events | Read the event log by cursor | Events are appended by journaled commands, never through this grant |
| http | Outbound HTTP to hosts the manifest declares | No caller credentials are attached |
| secrets | Named deployer secrets | Never the caller's tokens |
| clock, random | Time and randomness from the command context | Required so the journal can replay a call |

Phase 1 provides config, log, packs, events, clock and random; phase 2 adds
the content, document, record, index and graph grants for compiled plugins
([D54](decisions.md)); phase 3 adds the memory grants ([D74](decisions.md)); the others are named and refused until their phase. The journal is not a grant: the host
journals every call itself. Enabling a plugin instance consents to its
declared grants, minus those the deployer denies ([D42](decisions.md)).
In the plugin SDK each grant family is a trait of its own, a read grant
apart from its write grant, so an implementor writes the methods of the
families it serves and a one-line empty impl of each other; the SDK's
[README](../sdk/README.md) lists them and its version policy
([D218](decisions.md)).

Each command also declares its effects and capabilities in the shape of
Botcore's command policy, so a deployer can see what a plugin may do before
enabling it. Phase 1 fixes the effects as `inspect`, `plugin-state` and
`external`, with the grants as the capabilities ([D42](decisions.md)); phase
2's manifest version 2 admits `store-write` and `workspace-write` for
plugins ([D54](decisions.md)).

How a plugin reaches the registry. Every edge goes to the host; there is no
edge between plugins.

```mermaid
flowchart TB
    W["Workspace plugin list"] --> L
    subgraph Umbel
        direction TB
        L["Loader<br/>manifest and protocol version check"]
        G["Capability grants<br/>documents, index, graph, memory, events, HTTP, secrets"]
        R["Registry<br/>commands, connectors, backends, packs, skills, contexts"]
        G --> R
    end
    subgraph Plugins
        direction LR
        P1["knowledge<br/>compiled-in crate"]
        P2["content-design<br/>WebAssembly component"]
        P3["tickets<br/>mounted MCP server"]
    end
    L -->|loads| P1 & P2 & P3
    P1 & P2 & P3 -->|declared capabilities| G
```

## 5. Interfaces

Described by invariants and minimum contents; each phase specifies the exact
shapes. One request end to end, the same across every surface:

```mermaid
sequenceDiagram
    participant C as Caller
    participant S as Surface MCP or CLI
    participant A as Auth middleware
    participant R as Registry
    participant P as Plugin command
    participant B as Host services and stores
    participant J as Journal and event log
    C->>S: knowledge-search, or afd-call
    S->>A: request with credentials
    A-->>S: actor and credentials, or 401 and 403
    S->>R: command, input, command context
    R->>R: validate input, check scopes, approval and confirmation
    R->>P: execute with granted capabilities
    P->>B: query filtered by principal
    B-->>P: records with provenance
    P-->>R: CommandResult with data, sources, warnings, confidence
    R->>J: journal entry, and an event for a mutation
    R-->>S: CommandResult
    S-->>C: structuredContent and the same JSON as text
    Note over C,B: No language model anywhere on this path
```

- **Command names.** Every command follows AFD's `domain-action` rule, for
  example `knowledge-search`, `knowledge-open`, `context-bundle` and
  `memory-remember`. A mounted server's tools are renamed into the rule under
  the mount's prefix, and the original tool name is kept in `_meta`.
- **Spaces.** Every command that reads or writes content takes a space, or
  the default space a session or AFD context binds. A query may name several
  spaces only when the caller can read each; results are labeled by space,
  fused for display and never written back across spaces. Proposals, memory
  records, events and cursors each belong to exactly one space.
- **MCP surface.** A small fixed set of first-class tools for the hot path,
  such as the four above, with lazy discovery for the rest; this hybrid
  strategy is decision [D27](decisions.md) and an AFD feature for every
  language before Umbel uses it, in the
  [hybrid tool strategy proposal](../../../docs/features/complete/hybrid-tool-strategy/hybrid-tool-strategy.proposal.md).
  Documents are also resources; workflows are prompts. Tool lists carry cache hints and a stable
  order.
- **Skills.** Plugins contribute skills, and the host delivers them three
  ways: through the Skills over MCP extension where the client supports it,
  as resources, and exported by the CLI into harness skill directories.
  Skills over MCP is not yet supported by Claude, Claude Code, Cursor or
  VS Code, so the other two paths are not optional.
- **Results.** Every result is an AFD `CommandResult`. Its `structuredContent`
  is the whole result and its text is the same JSON, as the spec requires.
  Hits are AFD sources with a location and relevance; stale, unverified or
  omitted material appears as warnings; the index version and content hashes
  go in the result metadata. Audience tags, for the assistant, the user or a
  program, are carried inside the result. Resources are content-addressed,
  with digest, size and cache hints.
- **CLI.** The same registry as commands and subcommands, JSON out, the AFD
  CLI's exit codes, the workspace doctor, reindex, backup and restore, plugin
  new and plugin check. Harness adapters are thin scripts over the CLI; they
  run while a server serves the same workspace ([D29](decisions.md)).
- **Plugin manifest.** At least identity, version, protocol version,
  contributions (commands, connectors, backends, packs, skills, AFD contexts),
  required grants with declared effects, and a configuration schema. It
  follows the [Plugin Discovery](../../../docs/features/proposed/plugin-discovery/plugin-discovery.spec.md)
  fields where they apply. Settled as `umbel-plugin.toml`, manifest version 1
  ([D37](decisions.md)); connectors and backends are reserved keys until
  their phases. *Approved 2026-11-09 with the [phase 6 specification](phases/6-backends/spec.md):* backends are host
  build features, never plugin contributions, so `backends` stays reserved
  ([D132](decisions.md)). Manifest version 4 adds a pipeline's `expose` and
  `result` ([D105](decisions.md)) and a command's `confirm_preview`
  ([D97](decisions.md)).
  *Decided 2026-11-11 ([D159](decisions.md), under the owner's direction;
  he has not yet read it):* manifest version 6 adds `[[records]]`, a
  compiled plugin's declared record kinds.
  *Decided 2026-11-26 ([D211](decisions.md)):* manifest version 7 adds
  `instructions`, a paragraph the host adds after AFD's default server
  instructions unless the deployer's `mcp.instructions` replaces them.
- **Host WIT world.** The imports a component may use, each gated by a grant,
  including clock and random from the command context, and the exports a
  component provides. Versioned with the manifest. Settled as
  `umbel:plugin/plugin@1.0.0` on WASI 0.2, with WASI 0.3 reserved for world
  2.0.0 ([D38](decisions.md)). World 1.1.0 adds the output budget and four
  error cases, and the host serves both ([D189, D190](decisions.md)).
  *Planned 2026-11-23 ([#1805](https://github.com/lushly-dev/afd/issues/1805);
  no decision yet, nothing built):* world 2.0.0 on WASI 0.3 is added beside the
  1.x worlds on WASI 0.2, not in place of them. The host links both WASI
  implementations and picks one by the component's export and import versions,
  as D38 already identifies a world, so a 1.x component keeps loading
  unchanged and its author chooses when to rebuild. Of D38's two
  preconditions, the Rust target is met: `wasm32-wasip3` is Tier 2 from Rust
  1.100, the repository's pinned toolchain since #1805. The runtime is not:
  Umbel stays on wasmtime's 48 long-term line ([D39](decisions.md), #1851),
  whose `component-model-async` is unsupported and whose WASI 0.3 is only the
  opt-in `p3` feature. The work starts when a wasmtime long-term line supports
  the async component model (expected with the 60 line, about 2027-08, but the
  support is the condition, not the number), or earlier only on an owner
  decision to leave the long-term line (watch row W17). It then needs a specification for the 2.0.0 world itself
  (async `execute`, streams, and which of the six grants change shape), the
  `p3` feature beside `p2`, `plugin check` accepting WASI 0.3.x for a 2.x
  component (it now refuses any WASI other than 0.2.x), the `wasm32-wasip3`
  target in Umbel's `rust-toolchain.toml`, and every fixture built for both
  worlds. Retiring the 0.2 worlds is a later owner decision, not part of this
  plan.
- **Store traits.** Document store, index, graph, memory store, each with a
  conformance suite; the embedded backend is the reference implementation.
  Version 1 of the first three, per space and synchronous, with the suite in
  `umbel-store`, is settled by phase 2 ([D51](decisions.md)); version 2 adds
  the memory store, phase 3's ([D70](decisions.md)). *Approved 2026-11-09
  with the [phase 6 specification](phases/6-backends/spec.md):* version 3 adds `Backend`, `StoreAdmin` and the
  host-state traits, makes phase 5's exactness an obligation of every
  backend, and certifies a backend by a suite run with no failure and no skip
  ([D133](decisions.md), [D134](decisions.md)).
  *Decided 2026-11-11 ([D170](decisions.md), under the owner's direction;
  he has not yet read it):* the document store gains the record lane's eleven
  methods and the suite three groups, also as version 3; phase 6 names the
  same number, and whichever lands second takes the next.
- **Principal.** Projected onto AFD's command context: the `actor`, with the
  agent and the person it acts for as `onBehalfOf`, and the verified
  `credentials` that MCP Authorization proposes. Umbel's additions travel in
  an extension of the context and include at least the delegation chain,
  token binding, the human-presence flag and the policy decision with its
  version. A command that needs a present human uses AFD's confirmation
  prompt under the `require-human` mode. *Amended 2026-11-04 (phase 5, D106,
  D115):* that holds at the CLI only; over MCP, AFD's form
  answer is the client's, not a person's, so a person-gated command uses AFD's
  per-command host-verified confirmation mode, which never sends a form and
  defers to the host's person page. Enterprise-managed authorization is
  accepted on connections, as an extension of MCP Authorization. *Decided
  2026-11-04 with the [phase 5 specification](phases/5-auth-hosted/spec.md):* principal
  version 1 gives the reserved fields their meanings, with `authentication`
  `verified` and `gateway` (D110), an agent's reads narrowed to its token's
  spaces (D111), and a person proven either at the CLI's terminal or on the
  host's person page through a fresh login, with user verification required,
  at the deployer's identity provider (D115). Inbound
  enterprise-managed authorization needs no path of its own (D108).
- **Provenance envelope.** The one list of fields every stored record carries,
  at least: origin kind (user-stated, agent-inferred, document-derived), the
  principal and agent, the session, validity from and until, observation
  time, confidence and authority. Version 1, from phase 2, adds the plugin,
  sources and generated (OKF's), content hash, derived-from, access set and
  sensitivity ([D55](decisions.md)). Version 2, from phase 3, closes authority
  (what the host can vouch for, as origin is what the writer claims), gives
  `redactions` its meaning and adds `constraints` ([D71](decisions.md)).
- **Event and cursor.** Each mutation's event carries at least an id, the
  journal entry it came from, a per-principal cursor, the record reference and
  the provenance envelope; consumers poll, stream or receive signed webhooks.
- **Proposal record.** A proposal is a domain record owned by the knowledge
  plugin, not an AFD approval. It carries at least the diff, evidence with
  content hashes, provenance, rationale, target area, the policy applied and
  its version, any exception, state, approver, proposing agent and run,
  resulting state and any rejection reason, which makes it a decision trace
  about the knowledge itself. AFD approval gates only the command that applies
  it. Version 1 is phase 2's; version 2, from phase 4, adds the drafter (attested by
  the host's pipeline table), memory evidence carrying each source's authority,
  origin, constraints and access, conflict sets and the decision's channel
  ([D92](decisions.md)). Approval shows a preview of the change before its
  confirmation prompt ([D97](decisions.md)).
- **Context bundle.** A budgeted, deterministic assembly for a task from the
  stores, in sections rather than fused scores, with provenance and a
  verification label on every item and a list of what was left out and why
  ([D78](decisions.md)). A session-start bundle pushes `person` authority only by
  default; a person confirms an agent's note to admit it ([D84](decisions.md)), and
  at the CLI a person's own fact reaches `person` only through a terminal prompt
  ([D86](decisions.md)).
- **Capture and harness adapters.** What a harness hook sends at session end:
  episodes, decisions, artifacts, with scope and principal. Adapters share one
  JSON contract: session start returns a context bundle under the harness's
  injection cap, written as facts rather than instructions; tool-use and stop
  events capture; pre-compaction snapshots. Import and export cover the
  harness memory directories, so memory moves between harnesses. Settled as
  capture contract version 1 and the `umbel-hook` adapter, which fails open
  and captures user and assistant text on stop, pre-compaction and session end,
  always private, with no tool use, summaries or harness lines; a `generic`
  caller may send artifacts on the contract ([D79](decisions.md)).
- **Usage event.** Tool, principal, bytes and tokens served, per request, kept
  in the event log for metering. *Amended 2026-11-04 (phase 5, D122):* bytes
  only, since the host has no tokenizer, in a content-free usage stream of its
  own rather than the space streams. AFD telemetry records only the actor's kind,
  never its id, so metering is not telemetry.
- **Pack.** A directory with a manifest, data, reference material and
  declarative rules, selected per instance, overriding a plugin's default.
  Overrides are per space and replace a pack whole ([D46](decisions.md)).

A harness session end to end, with Umbel on the push side as well as the
pull side:

```mermaid
sequenceDiagram
    participant U as Person
    participant HN as Harness
    participant M as Model
    participant UM as Umbel
    U->>HN: start a task
    HN->>UM: context-bundle for the task, principal, budget
    UM-->>HN: bundle with sources and omissions
    HN->>M: prompt with the bundle
    loop while working
        M->>UM: knowledge-search, knowledge-open, memory-remember
        UM-->>M: results with provenance and locators
    end
    HN->>UM: memory-capture episodes, decisions, artifacts
    UM-->>HN: receipt
    Note over UM: Later: settling window, curator, proposals
```

## 6. Built on AFD

| Umbel needs | AFD mechanism | State on 2026-10-30 |
| --- | --- | --- |
| Command identity | `domain-action` names, validated at registration | Exists |
| Results, citations, degradation | `CommandResult`: `sources` (with location and relevance), `warnings`, `confidence`, `metadata` | Exists |
| Caller identity | `actor` with `onBehalfOf`; `credentials` | `actor` exists; `credentials` proposed in MCP Authorization; step 0 of the phase 5 plan (D106) |
| Per-command scopes | `scopes` command field | Proposed in MCP Authorization; Umbel resolves its scopes per call and keeps manifest `scopes` reserved (D112) |
| Human confirmation | `confirmPrompt` under `enforce` or `require-human` | Exists in the Rust server |
| Approval of consequential commands | Approval policies and signed, short-lived, single-use tokens | Exists in Rust, with the private in-process exchange (#460, closed by #518); the MCP approval relay is parity work |
| Record of calls and replay | Journal with `seq`, actor, context digest, clock and random tape, replay | Exists |
| Event log | A journal sink projecting mutation commands | New, built on the journal |
| Composition | `afd-batch`, `afd-pipe`, pipeline variables | Exists; Rust rejects parallel pipelines and streaming steps |
| Discovery | Bootstrap commands; lazy meta-tools; AFD contexts | Exist in Rust: bootstrap, and the strategies, meta-tools and contexts of parity D1 (#526) |
| Plugin contract | Plugin Discovery: protocol version, conflict policy, command origin, diagnostics | Proposed |
| Grants and effects | Botcore command policy: declared effects and capabilities | Exists in Botcore |
| Plugin check | Surface validation, including `afd validate --surface` against a server | Exists |
| Test kit | Scenario runner in `@lushly-dev/afd-testing`; journal replay | Exists |
| CLI exit codes | 0, 1, 2 and 130, as the AFD CLI defines them | Exists |
| Telemetry | `TelemetryEvent` and sinks, actor kind only | Exists |
| Long jobs | MCP Tasks; MCP Progress; handoff | Tasks and Progress proposed; handoff exists. The Rust Tasks runtime over a `TaskStore` is step 0e of the phase 5 plan (D106, D127) |
| Plugins in other languages | AFD's TypeScript, Python and C++ servers, mounted | Exists |
| Distribution and authoring | An `#[afd_command]` macro. Distribution is Umbel's own release route, not `cargo-dist` ([D258](decisions.md)) | Planned in Rust Support |
| Prior art for scoped memory | Botcore's memory store | Exists, in Python |

### Libraries and infrastructure

| Need | Choice, as of 2026-10-30 | Why | Constraint |
| --- | --- | --- | --- |
| Commands, results, approvals, journal, MCP server | the `afd` crate with its `server` feature on rmcp | One contract across four languages; stateless MCP implemented | `server` needs Rust 1.88; the crate requires rmcp 3.7, which admits the current 3.8.0, and commits no lock. A phase that needs something new in 3.8 raises the floor |
| HTTP | the SDK's tower service, mounted in an HTTP server | The auth layer composes there | |
| Lexical index | tantivy 0.27 (features `mmap`, `stopwords`, `stemmer`, `lz4-compression`) and `tantivy-query-grammar` 0.27 | Fielded BM25 with boolean, phrase, field, boost, range and bounded prefix syntax, embedded; Umbel builds queries from the grammar's AST, because tantivy's own parser refuses a bare `term*` and sets no limits ([D58](decisions.md)) | Rust 1.88; one writer per index across processes through its lock file, which the backend waits on and which serialises indexers ([D51](decisions.md)) |
| Embedded storage | SQLite through rusqlite 0.43 with `bundled` (SQLite 3.54.1), in WAL mode with `synchronous=FULL`, one database per space ([D51](decisions.md)), and a second per space for memory, with FTS5 and `secure_delete` ([D70](decisions.md)), and a key file beside it ([D83](decisions.md)) | Single-directory deployments, transactions, no service | Chosen in phase 2 as [D28](decisions.md) required: several host processes open one workspace, many readers and one writer at a time, waiting up to `store.lock_timeout_ms`; no daemon; a local filesystem, as the workspace lock already requires; MSRV 1.89 |
| Networked storage | *Approved 2026-11-09 with the [phase 6 specification](phases/6-backends/spec.md):* PostgreSQL 16, 17 and 18 through `tokio-postgres` 0.7 with `tokio-postgres-rustls` 0.14 (`aws-lc-rs`) and `deadpool-postgres` 0.14 ([D135](decisions.md)) | Every store trait and, for several machines, the host's state in one transactional, widely hosted database | TLS with `verify-full` checks and SCRAM with channel binding required; a runtime role without owner, superuser or `BYPASSRLS` rights |
| Memory sealing | XChaCha20-Poly1305 from RustCrypto's `chacha20poly1305` 0.11 ([D82](decisions.md)) | Per-record keys, so a forget also reaches `store-backup` copies of the database, though not file-level copies, which hold live text in clear; on macOS memory is excluded from Time Machine by default and backed up by `store-backup` ([D87](decisions.md)); pure Rust | MSRV 1.85; one NCC Group audit recorded in its README, predating 0.11 |
| Graph traversal | petgraph over the stored graph | Rebuildable from content; traversal in memory | |
| Embeddings and rerank, optional | fastembed 7.5 for local models, or an HTTP endpoint, behind a provider trait. *Amended 2026-11-11 ([D166](decisions.md), the [records host specification](plugins/ideas/host-records.spec.md), under the owner's direction of that date; he has not yet read it):* for record lanes the trait is `umbel-store`'s `Embedder`, with three providers in `umbel-embed`, each an optional feature and none a default: `model2vec-rs` 0.4 (a static model, no inference runtime), `fastembed` 7.7 without its download features (ONNX), or an HTTP endpoint through `reqwest` | Hybrid retrieval and cross-encoder rerank without a mandatory model. *From D166:* a meaning lane for short records, served only where the instance's own probes pass the gate ([D167](decisions.md)) | Rust 1.88; pins a pre-release ONNX runtime exactly (`ort` `=2.0.0-rc.15` on 2026-11-11); some models run on candle rather than ONNX. Model files are the deployer's, in the workspace, pinned by SHA-256; the host never downloads. The HTTP provider sends record text off the machine |
| Record lane | *Decided 2026-11-11 ([D163](decisions.md), [D165](decisions.md), under the owner's direction of that date; he has not yet read it):* ordinary SQLite tables in the space's document store (terms with frequencies, keys, vectors), scored in Rust in `umbel-store`; `unicode-normalization` 0.1.26 and `caseless` 0.2.2, pinned exactly, for the digest that finds identical text | A declared record is findable when its put returns, with statistics over what the reader may read; a second backend computes the same scores | No phrase or prefix search; an exact vector scan with a design bound of 100 000 records of a kind in a space |
| Plugin sandbox | wasmtime's 48 long-term line with the component model and WASI 0.2 ([D39](decisions.md)); wit-bindgen 0.63 for Rust guests | Language-agnostic plugins with fuel, epoch and memory limits | Rust 1.95 for wasmtime 48; amended 2026-11-01 from "50.0.1 or later with WASI 0.3": WASI 0.3 waits for world 2.0.0, which waits for a wasmtime long-term line that supports the async component model ([D38](decisions.md)) |
| MCP client for mounted plugins | `rmcp`'s client role with its child-process and Streamable HTTP client transports, and its `reqwest` feature for rustls ([D43](decisions.md)) | The `afd` crate has no Rust MCP client | Brings `reqwest` and `rustls` into Umbel's lock |
| Code structure | tree-sitter 0.27 with the Rust, Python and TypeScript grammars (JavaScript and JSX through TSX) | Deterministic symbol graph for repositories | Rust 1.90; behind the knowledge crate's `code` feature ([D60](decisions.md)) |
| Markdown structure | pulldown-cmark 0.13 | Headings, links, blocks and line offsets for chunking and the graph | Frontmatter is read with the `afd` crate's YAML 1.2 core-schema reader, public from phase 2's step 0 |
| Schemas | JSON Schema 2020-12 through serde and schemars | Matches the MCP revision | |
| Observability | OpenTelemetry GenAI semantic conventions: tool-execution spans, trace context from request metadata, agent and session baggage carried into stored records | Debuggable inside harness traces | The conventions are in development; the schema is pinned |

The Umbel workspace therefore declares Rust 1.97, above the `afd` crate's
1.85 (1.88 with `server`); the repository's pinned toolchain, 1.100, covers
both.

Deliberately absent from the host: any language-model client, any cloud
vendor SDK, any dynamic-library plugin loading, in-memory sessions.

## 7. Data and content

The two stores and the only path between them:

```mermaid
flowchart TD
    H["Harness hook at session end"] -->|memory-capture| M["Memory store<br/>episodic, semantic, procedural"]
    A["Agent memory-remember call"] --> M
    M --> W{"Settling window<br/>stable for N days?"}
    W -->|no, keep observing| M
    W -->|yes| K["Candidates and conflict sets<br/>curator, deterministic"]
    K --> U["Curator run<br/>scheduled, optional model"]
    U -->|grounds evidence through sources| X["External systems"]
    U -->|submits| P["Proposal<br/>diff, evidence, provenance"]
    P --> V{"Validation<br/>schema, caps, duplicates,<br/>provenance envelope"}
    V -->|rejected| U
    V -->|queued| R{"Approval per area<br/>policy or person"}
    R -->|rejected with reason| U
    R -->|approved| KB["Knowledge base and packs<br/>versioned, verified"]
    KB --> I["Index and graph"]
    M --> ML["Memory's own lexical lane<br/>in the memory store"]
    KB -. invalidates superseded facts .-> M
```

The diagram runs inside one space. Three levels of coupling separate
material, from loosest to strongest:

| Level | What is separate | When |
| --- | --- | --- |
| Collections in one space | Nothing: they share the space's index and graph and are filtered by metadata | Material that may mix |
| Spaces in one deployment | Content roots, stores, graph, memory, event stream, packs, curator policy and permissions; the host, plugin set and sign-in are shared | One owner, domains that must not mix by default |
| Separate deployments | Processes, stores, keys and sign-in, possibly machines; a harness connects to each as its own MCP server, and one deployment may mount another read-only through federation | Different owners, or content that must never share a process |

- The workspace holds content roots of markdown with frontmatter under a
  schema the workspace declares; a default schema ships. The on-disk container
  is compatible with the [Open Knowledge Format](https://github.com/GoogleCloudPlatform/knowledge-catalog/blob/main/okf/SPEC.md)
  v0.2: one concept per file, path as identity, `type` required, `title`,
  `description`, `resource` and `tags` recommended, provenance in `sources`
  and `generated`, and optional reserved `index.md` and `log.md` files.
- Knowledge entries carry a verification lifecycle in OKF's terms: an
  approved entry is `stable`; `verified` records each verification with who
  and when, and a person's verification is the owner tier; `stale_after` is
  the verify-by date, past which the curator schedules re-verification;
  `deprecated` entries stay readable and say what replaced them. The curator
  raises inconsistency proposals rather than choosing silently.
- Documents are chunked structure-aware; chunks carry title, heading path and
  metadata as context; hits are presented per document. Phase 2 fixes the
  rules ([D59](decisions.md)) and the container's identity, extension keys and
  change detection ([D56](decisions.md)).
- The graph is built deterministically from hierarchy, headings, links, tags,
  owners, timestamps, code symbols and co-citation; model-extracted entities
  are a per-collection opt-in with a budget and their own provenance layer.
  No edge crosses spaces.
- Memory records carry a class label: episodic records of runs and sessions,
  semantic facts that people or agents asserted, and procedural notes on how
  something is done. Nothing in memory is verified knowledge. Records are
  scoped by space, project, actor and session, bitemporal and expiring, and
  searched through the memory store's own lexical lane with provenance labels.
  Amended 2026-11-01 from "indexed by the same search and graph": agent writes
  must not move knowledge ranking, a forget must remove the text at once, and a
  one-shot hook must not wait on the index writer ([D70](decisions.md)). Only
  the space and the access set are boundaries; project, agent and session are
  labels that narrow a query, and a record is private to its principal by
  default ([D68](decisions.md)). Each record's text is sealed under its own key,
  which a forget destroys ([D82](decisions.md)). The curator
  proposes stable semantic memory as knowledge entries and stable procedural
  memory as skills in a pack, always through proposals.
- Every concept and chunk carries a reference to its source's access control
  and a sensitivity label; derived content whose source the reader cannot
  open is denied by default. Phase 2's access tokens, reader filter and
  space readers are [D53](decisions.md). Until phase 5 verifies callers,
  filtering is exact only for embedders and tests, and hidden counts
  (scores, revision gaps, totals) are not hidden; both are accepted for
  phase 2 by the owner and closed by a phase 5 prerequisite below. *Decided
  2026-11-04 with the [phase 5 specification](phases/5-auth-hosted/spec.md) (D125):*
  statistics per reader filter, memory recall scored over readable matches
  only, readable positions sealed deterministically, and readable-only totals, so that
  filtering is exact and a boundary in modes `oauth` and `gateway`.
- *Decided 2026-11-11 ([D157](decisions.md)), for the
  [Ideas plan](../../../docs/features/complete/ideas/ideas.proposal.md), under
  the owner's direction; he has not yet read the wording:* a third kind of
  durable content beside the two stores, **standing records**. They are a
  plugin's own records, of a kind its manifest declares, that an agent may
  write directly and that last. Each carries a standing, and the diagram above
  does not change: nothing reaches the knowledge base except by proposal, and a
  standing record is never knowledge. The rules:
  - A record is written `unverified`. Its wording gains standing in two ways
    only. A person *affirms* it, by a decision taken with the person assurance
    an approval needs ([D115](decisions.md)). Or the host's own deterministic
    check finds that the wording is whole sentences, word for word, of the
    person's own part of a source that is theirs and that did not reach the
    host as a command's input: *attested*. A clause lifted out of a sentence
    does not attest, and in a transcript only the person's own turns do. A
    source the host syncs from its own disk is the person's own when the
    deployer's configuration names its collection as theirs, and that
    configuration may name which part is theirs, such as the speaker in a
    transcript; it can do nothing else here. A source that arrives by upload
    is the person's own only when the person says so, by a decision of the
    same assurance, whatever collection it lands in: the agent that asked for
    an upload address holds it.
  - Nothing a call claims or passes decides standing: not what it says of a
    record, of a source or of whose a source is. An agent's write can be found
    attested, because the check is the host's and the source was already
    there. The host knows only how a source arrived, not who typed it. A shell
    on the host's machine can put a file in a synced collection, as a shell
    reaches memory's files ([D74](decisions.md)); keeping a collection named
    as the person's free of such files is the deployer's.
  - Every read labels each record as a standing record and with its standing.
    The label never uses `machine`, `human` or `owner`, the tiers of verified
    knowledge ([D63](decisions.md)), so an affirmed record cannot read as
    verified knowledge. An attested record's label carries the
    source's date: the person wrote it then, which is not that they hold it
    now.
  - Where verified content only is asked for, by a deployment's setting or by
    a call, only affirmed records are returned. A deployment's setting may
    also admit attested ones. A call never widens what the deployment set.
  - A change to wording that has standing is a new version, which is
    unverified and waits. Wording that has standing is displaced only by a
    person's decision. Labels on a record that are not its wording may change
    without one.
  - Such records carry the provenance envelope with the authority the host
    fills ([D71](decisions.md)), an access set that the caller's reader filter
    is applied to inside the query (principle 10, [D53](decisions.md)), and
    are private by default and scanned, as memory's are
    ([D68](decisions.md)). They add nothing to the index or the graph that
    knowledge search reads ([D70](decisions.md)'s reason, kept); whether a
    later change to the graph admits their edges is that change's to decide,
    and it must keep agent writes from moving knowledge ranking.
  - "The person" is the one person a space is configured for. Whose decision
    counts in a space several people share is not settled here, and a plugin
    that takes this path serves spaces of one person until it is.

  The declaration in the manifest, the label's values and the indexing are
  specified with indexed records before any plugin takes this path.
  *Specified 2026-11-11 in the
  [records host specification](plugins/ideas/host-records.spec.md)
  ([D159](decisions.md) to [D171](decisions.md)), under the owner's direction;
  he has not yet read it; revised the same day after an independent
  review and a focused pass.* Five points of it bear on the rules above,
  and the first, second and fourth refine them. "The host's own check" is
  code in the host's process, in two
  parts: the host core establishes whose the source is and how it arrived,
  and the compiled plugin's code establishes that the wording is whole units
  of it, recording what it compared ([D162](decisions.md)). A person's
  say-so covers any source that did not reach the host as a command's input:
  today a synced document in a collection nobody named as theirs, where no
  command writes files, and later an upload; not a document a command's
  input produced, as far as the configuration now tells the host, which
  keeps no history of where commands once wrote ([D162](decisions.md)). A
  standing record's wording never changes, so a new wording is a new record
  ([D160](decisions.md)). For "verified content only", the deployment sets
  what verified means, a space's `verified_admits`, and a consumer that
  wants verified content asks per call; no setting hides unverified records
  from every read, since a store that did could not be reviewed
  ([D161](decisions.md)). And the host holds no date on which a source was
  written, so an attested label carries the dates it does hold, named for
  what they are: when the host stored that content, and the file's own
  `generated` date when it has one ([D161](decisions.md)).
- Proposals, approvals and artifacts are records with idempotency keys and
  content hashes; every mutation appears in the event log.
- Every hit carries a stable locator: document id, section or line range,
  content hash and index version.

## 8. Cross-cutting rules

- **Security.** Sandboxed component plugins (only components are sandboxed;
  compiled-in plugins and stdio mounts are trusted code, the owner's decisions
  of 2026-11-01 and 2026-11-25, [D42](decisions.md), [D43](decisions.md) and [D205](decisions.md)); no token forwarding to plugins or mounted
  servers; untrusted content labeled on read and scanned on write; size caps,
  and rate limits per agent (memory writes from phase 3,
  [D74](decisions.md); read limits and verified agents from phase 5,
  [D128](decisions.md)); audit on
  every write (except compiled `secret` commands, which write no journal entry
  and produce no event until a plugin needs a secret mutation,
  [D205](decisions.md)), recording both the agent and
  the person on whose behalf it acted. Over MCP, a held result never carries
  an approval token: approval evidence comes from trusted application code,
  so the host turns token inclusion off on the MCP path, where the Rust
  default includes it.
- **Compatibility.** The host serves MCP 2026-07-28 and, through the SDK,
  2025-11-25 and earlier. Push paths keep the older revision while hosts such
  as Claude Code's channels require it.
- **Determinism and replay.** Every command journaled; results stamped with
  index version and content hash; evaluation replays a journal against a
  pinned index. WebAssembly plugins read time and randomness only from the
  command context, so replay restores them. Calls to mounted servers are
  recorded but cannot be replayed, and are marked so. Captured transcripts are
  redacted in the journal: from phase 3 a memory-bearing command is journaled
  as a digest, its metadata without its text or result data, so a forget can be
  true while the journal stays append-only ([D72](decisions.md),
  [D73](decisions.md), [D82](decisions.md)). Such an entry is recorded and is not replayed.
- **Scale profiles.** team, org, enterprise and beyond switch lanes and
  backends; nothing else changes.
- **Versioning.** The plugin protocol version, the plugin manifest, the WIT
  world, the pack schema, the store traits, the workspace configuration, the
  principal projection, the provenance envelope and the event shape are
  versioned under
  `endpoints/umbel/`, independently of the binary and of AFD's contract
  version; the host refuses what it cannot serve and names the upgrade. The
  shapes are closed JSON Schemas in `endpoints/umbel/schemas/`, with reserved
  fields named in advance ([D36](decisions.md)). Phase 2 adds the document
  record, the locator, the proposal record and the eval query set and report
  to that list; phase 4 adds proposal record version 2 and the curator's
  records and run report ([D92](decisions.md)); phase 5 adds principal version 1, workspace configuration version 5,
  manifest version 5, envelope version 3 with event version 3 (event version 4 under D233), memory record
  version 2 and proposal record version 3, cursor version 1, locator version 2,
  the task record, the usage event and the person decision; phase 6
  adds workspace configuration version 6 (version 9 under D170, amended
  2026-11-29), the space archive, the move record and the certification
  report, with store traits version 3. Phase 7's first step collapsed each
  shape to one version numbered after its highest (D259, 2026-12-09):
  workspace configuration version 10 and manifest version 9, which earlier
  versions read as with no change of meaning (save that a manifest version 1
  to 3 pipeline's exposure is checked at seal); `umbel workspace migrate` and
  `umbel plugin manifest-upgrade` move an older file
  ([#1931](https://github.com/lushly-dev/afd/issues/1931)). Then events,
  provenance envelopes and proposals version 5, memory records version 3 and
  store traits version 5, each holding every old value as written;
  `umbel workspace migrate` moves the journal, the event streams and the
  stores. Last, principals version 2 (version 1's shape), cursors version
  2 and locators version 3, each holding both of its old forms (a cursor `v2:`
  in the clear or `v2.` sealed), and cursor files version 1 (D234: version 0
  shipped in the preview); a cursor string a client kept from before is refused
  with `INVALID_CURSOR`, and the migrator moves the cursor files and event-line
  cursors a workspace keeps.
- **Repository placement.** Umbel lives in `endpoints/umbel/`, following
  Botcore's layout: the host runtime, plugin SDK, first-party plugins and
  binary are endpoint units, beside these documents. An engine with no AFD
  dependency, if one emerges, goes under `foundations/umbel/`. When the
  first manifest lands, its units join the release inventory
  (`scripts/release/inventory.json`) and every unit starts quarantined under
  the [platform migration](../../../docs/features/complete/platform-monorepo/)
  rules. Its `families` list in `architecture.json` does not change: it names
  foundation families only, and the boundary check classifies any manifest
  under `endpoints/umbel/`, `Cargo.toml` included, as an endpoint unit of the
  `umbel` family by its path. Each manifest still gets an explicit unit there
  with its `publicSurfaces`, as Botcore's and Health's do, so the coverage map
  names its surfaces ([D35](decisions.md)). Generic server features land in the `afd` crate first; section 9
  lists them. Authoring skills are declared in `skills/exports.json` and
  follow the repository's projection pipeline.
- **Changing a store operation.** Two backends written separately drift unless a difference fails
  something ([D245](decisions.md), from the
  [store backends review](review-store-backends-2026-12-06.md)). Whoever changes or reviews code under
  `store/`, `store-embedded/` or `store-postgres/` answers five questions:
  1. Does the answer depend on the storage engine? If not, the rule is a pure function in `umbel-store`
     with a test against both backends, and both backends call it. A backend owns storage, encryption
     and atomicity.
  2. Does the change add a default trait body that means "not supported"? It should not: a new optional
     capability is a method each backend writes out. The ones that exist are removed with conformance
     suite version 5 ([#4543](https://github.com/lushly-dev/afd/issues/4543)), not before.
  3. Does every refusal, and every order under a limit, have a case that runs against both backends?
     A new error path adds a row to its refusal table once [#4539](https://github.com/lushly-dev/afd/issues/4539) has made the tables,
     which join the suite at its next version; until then it is an ordinary test against both backends.
  4. Does the pull request say what the other backend does: it already behaves so, does not need it,
     or gets it in a named issue?
  5. Is a known difference recorded with its issue, or with the decision that makes it permanent, and
     not only in a comment? The place is the capability register once [#4547](https://github.com/lushly-dev/afd/issues/4547) has made it,
     and a row in [STATUS.md](STATUS.md)'s follow-ups until then.
- **Decisions.** Architecture decisions are dated entries in the
  [decision log](decisions.md); a phase specification cites the entries it
  depends on.

## 9. Phases

Each phase has one owning agent. Before implementation, the agent writes the
phase specification at `endpoints/umbel/docs/phases/<n>-<slug>/spec.md`. It
opens with the status block from [STATUS.md](STATUS.md), cites the principles
and decisions it serves, refreshes the [trajectory](trajectory.md) rows it
depends on, and is approved by the owner by pull request. A phase may amend
this document by pull request; it may not silently diverge from it. Order
and parallelism:

```mermaid
flowchart LR
    PR["AFD prerequisites"] --> P0
    P0["0 Host skeleton"] --> P1["1 Plugin contract"] --> P2["2 Knowledge"]
    P2 --> P3["3 Memory and context"] --> P4["4 Curator"]
    P2 --> P5["5 Auth and hosted"]
    P2 --> P6["6 Backends"]
    P4 & P5 & P6 --> P7["7 Distribution and guides"]
    O["Optional lanes<br/>vectors, rerank, extracted entities"] -. attach after .-> P2
    F["Further first-class plugins<br/>federation, content-design"] -. after .-> P2
```

| Phase | Goal | Exit criterion | The specification must settle |
| --- | --- | --- | --- |
| 0. Host skeleton | The empty host serves MCP and CLI from one registry with bootstrap discovery, the journal and its event log, and approvals, from a workspace with defaults | With zero plugins, the host's built-in commands pass the Rust server's protocol tests in both MCP eras, and the workspace doctor reports the workspace | Workspace layout and config schema, including spaces and the default space; CLI envelope; event and cursor shape; version 0 of the principal projection and the provenance envelope, with reserved fields; the Cargo workspace's dependency on `packages/rust`, its MSRV, CI workflow and inventory placement |
| 1. Plugin contract | Manifest, grants and the host services catalog, the WIT world, three loader kinds, skills on all three delivery paths, plugin new and plugin check, the test kit, the hello plugin | hello loads compiled, as a component and mounted; a second plugin lands with no host change; the 34-case todo conformance suite passes in legacy and modern modes with the todo example loaded as a plugin | Manifest format; WIT world v1 with clock and random; grant semantics; protocol versioning; mounted-tool renaming |
| 2. Knowledge | Sources from the filesystem, chunking, per-space lexical indexes and structural graphs, search, open, find, metadata, citations as AFD sources, the access field on every document and chunk, the eval harness | A thousand documents indexed across two spaces; no result crosses spaces without an explicit multi-space query; results filtered by principal; recall and ranking reported on a seeded query set | Frontmatter schema and the on-disk container; access field; chunking rules; query syntax; locator format; eval set shape |
| 3. Memory and context | Memory with class labels, scoped by space and bitemporal; capture through harness adapters on the shared contract; import and export of harness memory; context bundles; the provenance envelope enforced | A harness hook captures a session; a context call returns a budgeted bundle with omissions listed | Scope tuple; envelope version 2 (version 1 came with phase 2's stores, [D55](decisions.md)); adapter contract; bundle budget rules; hygiene and redaction policy |
| 4. Curator | Settling window, candidates and conflict sets per space, curator proposals as decision traces, deterministic auto-approval rules per area, scheduled re-verification and inconsistency proposals, rejection feedback, scheduled runs | A curator proposal approved from the CLI lands in the knowledge base with full provenance (amended 2026-11-01: phase 2 already lands person-written proposals, [D62](decisions.md)) | The curator's proposal fields on proposal record ~~version 1~~ version 2 (amended 2026-11-03: version 1, which phase 2 settles with the person rule and the CLI apply command, [D62](decisions.md), is closed with `rule` constant `person`, so the fields need a new version, [D92](decisions.md)); auto-approval rules; the MCP approval relay on the apply command; settling and re-verification defaults; the optional model configuration |
| 5. Auth and hosted | The MCP Authorization layer, the principal projected onto actor and credentials, enterprise-managed authorization, protected-resource metadata, gateway-trusted mode, the shared confirmation key and approval nonce store, Tasks for long jobs, usage events, the MCP approval relay on approve and reject (moved from phase 4, [D99](decisions.md)) | A hosted deployment behind an external identity provider returns results filtered for its users | Trait shapes; the principal's extension fields; scope mapping, including per-space scopes; audience rules; hosted profile. Written in the [phase 5 specification](phases/5-auth-hosted/spec.md) (approved 2026-11-04), with D106 to D130 |
| 6. Backends | Store traits finalized, conformance suite, embedded reference backend certified, a second backend selectable per space | The second backend passes the suite; a workspace moves one space to it by configuration while another stays embedded | Trait boundaries; suite contents; migration between backends. Written in the [phase 6 specification](phases/6-backends/spec.md) (written 2026-11-09, revised after its review the same day, approved 2026-11-09 with the owner's answers), deciding D131 to D149 |
| 7. Distribution and guides | Binaries, bundle, image, registry entry, server card and the well-known catalog file; authoring skills and guides for plugins, connectors and packs. One preview binary and image come before phase 6's exit ([D234](decisions.md), 2026-11-30) | A newcomer builds and loads a plugin from the guide alone | Artifact set; guide structure; which skills the host emits |

Phase specifications: [phase 0, host skeleton](phases/0-host-skeleton/spec.md)
(approved 2026-10-31 under the owner's delegation, after review; merged in #564);
[phase 1, plugin contract](phases/1-plugin-contract/spec.md) (approved, merged in #583);
[phase 2, knowledge](phases/2-knowledge/spec.md) (approved, merged in #625);
[phase 3, memory and context](phases/3-memory-context/spec.md) (approved 2026-11-02 under the owner's delegation, with the owner's answers; #685);
[phase 4, curator](phases/4-curator/spec.md) (approved 2026-11-03 under the owner's delegation, with the owner's answers of 2026-11-03, after an independent review and a revision);
[phase 5, auth and hosted](phases/5-auth-hosted/spec.md) (approved 2026-11-04 under the owner's delegation, with the owner's answers of 2026-11-04, after an independent review and a revision);
[phase 6, backends](phases/6-backends/spec.md) (approved 2026-11-09 with the owner's answers, after an independent review and a revision);
[phase 7, distribution and guides](phases/7-distribution-guides/spec.md) (approved 2026-12-10).

Sequencing: phases 0 and 1 are the core and come first. The knowledge plugin,
phase 2, is the first plugin, because every deployment needs it first and it
exercises every host service; phases 3 and 4 complete the first-party set.
Further first-class plugins, among them federation through mounted MCP
servers with indexed and live modes and the content-design pack exemplar,
come after phase 2, unnumbered, each with its own specification. Optional
lanes such as vectors, rerankers and model-extracted entities attach after
phase 2 as opt-ins gated by the eval harness; they never block an exit
criterion.

### AFD prerequisites

| Prerequisite | Needed by | Tracked in |
| --- | --- | --- |
| Rust lazy and grouped strategies, meta-tools and AFD contexts | Phase 0 | [Language parity](../../../docs/language-parity.md), D1; done in #526 |
| Rust `structuredContent` and top-level `outputSchema` | Phase 0 | #465; Rust done in #523 |
| A per-request context hook on the Rust MCP server, so middleware can set the actor and credentials | Phase 0, version 0; phase 5 | MCP Authorization's Rust layer; the hook landed in #523, and binding confirmations to the actor and credentials is #532, done 2026-11-07 in step 0c of the [phase 5 plan](phases/5-auth-hosted/spec.md#16-implementation-plan) |
| The hybrid tool strategy, a few first-class tools plus lazy discovery, for every language | Phase 0 (D27) | [Hybrid tool strategy proposal](../../../docs/features/complete/hybrid-tool-strategy/hybrid-tool-strategy.proposal.md); spec in #538; TypeScript #556, Python #555 and Rust #560 done; C++ waits on parity D2 and does not block Umbel |
| A process-shared mode for the Rust `FileJournalSink`, so several host processes append to one journal under one lock ([D29](decisions.md)) | Phase 0 | Step 0 of the [phase 0 plan](phases/0-host-skeleton/spec.md#step-0-the-afd-pull-request); not started |
| Interface selection on the Rust `DirectClient`, as TypeScript and Python have ([D34](decisions.md)) | Phase 0 | Step 0 of the phase 0 plan; not started |
| MCP resources, the Skills extension and per-command tool `_meta` in AFD servers, reconciled with the Skill Knowledge Layer ([D47](decisions.md)) | Phase 1 | Step 0 of the [phase 1 plan](phases/1-plugin-contract/spec.md#step-0-afd-first): the AFD feature proposal [MCP resources and skills](../../../docs/features/complete/mcp-resources-skills/mcp-resources-skills.proposal.md) and [`spec/mcp-resources.md`](../../../spec/mcp-resources.md), done 2026-11-01 (step 0a); the Rust implementation is step 0b. Shared with Loam, which also needs `ui://` resources for MCP Apps views. Prompts follow when a phase needs them |
| Output budgets per tool | Phase 2 | Step 0 of the [phase 2 plan](phases/2-knowledge/spec.md#step-0-afd-first-d25-d64): the AFD proposal and `spec/output-budgets.md` (0a), then the Rust implementation (0b) ([D64](decisions.md)). 0a done 2026-11-01: the [AFD proposal](../../../docs/features/complete/output-budgets/output-budgets.proposal.md) and [`spec/output-budgets.md`](../../../spec/output-budgets.md); 0b not started |
| A public frontmatter reader in the `afd` crate | Phase 2 | Step 0b of the phase 2 plan; not started |
| The Rust telemetry middleware; phase 0 has none, because its journal records command, timing, outcome and actor kind ([D33](decisions.md), dropped 2026-10-31) | Phase 5 (moved from phase 2 on 2026-11-01: phase 2 needs nothing the journal does not record; usage events and OpenTelemetry export wait for phase 5 and W12). Moved past phase 5 by the owner's decision of 2026-11-04 until W12 has a tagged release (D124) | [Language parity](../../../docs/language-parity.md), telemetry middleware; no issue yet |
| Partitioned BM25 statistics per access set, or coarsened scores, and no hidden counts in revisions, event sequence numbers or index-building totals, and the same for the order of memory recall under FTS5's global statistics (memory returns no score, [D70](decisions.md)); Umbel's own, not AFD's | Phase 5 (owner decision of 2026-11-01: accepted for phase 2, where every local caller is one principal) | [Phase 2 specification, section 6](phases/2-knowledge/spec.md#6-access-d53), [D53](decisions.md); STATUS.md follow-ups |
| `memory-erase`, a listed person removing anyone's memory records, on the conditions in [D85](decisions.md); Umbel's own, not AFD's | Phase 5 (owner decision of 2026-11-02) | [Phase 3 specification, section 13](phases/3-memory-context/spec.md#13-out-of-scope-and-the-seams-reserved) |
| The MCP approval relay in Rust | Phase 5 (moved from phase 4 by the owner's decision of 2026-11-03, with Umbel's use of it, [phase 4 specification](phases/4-curator/spec.md#16-for-the-owner) section 16, decision 2, [D99](decisions.md)): before phase 5 every MCP caller is an unverified agent, and only humans approve | [Language parity](../../../docs/language-parity.md); no issue yet. Step 0d of the [phase 5 plan](phases/5-auth-hosted/spec.md#16-implementation-plan), with a host-verified mode (D106) |
| The Rust token-verification layer, the `scopes` field and the `credentials` context field | Phase 5 | MCP Authorization proposal; steps 0a and 0b of the phase 5 plan (D106) |
| The MCP Tasks runtime in Rust | Phase 5 | MCP Tasks proposal; Umbel's ingestion and curator jobs are a natural Rust pilot. Step 0e of the phase 5 plan; the curator is never a task, because it is CLI only (D127) |

Progress is recorded in [STATUS.md](STATUS.md), not inferred from the
codebase. A session that changes Umbel updates the status before it ends.

## 10. Open decisions

Open decisions were numbered O1 to O5 in the
[decision log](decisions.md#open-decisions), and move into the log as dated
decisions when they close. O2, the execution model, closed as D27 on
2026-10-31. O5, tenancy, closed as D123 on
2026-11-04: a deployment is single-tenant.

## 11. Trajectory watch

The movements this design anticipates, what is reserved for each, the dated
watchlist and what is deliberately not chased are in the
[trajectory watch](trajectory.md). A phase's owning agent refreshes the rows
it depends on before writing its specification, and records any change this
document needs as an amendment.

## 12. Glossary

| Term | Meaning |
| --- | --- |
| Plugin | The unit that lands in the host. Plugin Discovery's term; the Agent Engine proposal calls the same idea a module |
| Manifest | A plugin's `umbel-plugin.toml`: identity, version, protocol version, contributions, grants and configuration schema |
| Plugin kind | How a plugin's code runs: `compiled`, `component`, `mounted` or `pack` (no code) |
| Plugin instance | One entry of `plugins.enabled`: a plugin, its source, configuration and spaces |
| Plugin protocol version | The manifest version, the WIT world's major version and the grant semantics, as one compatible set |
| Host domain | A first name segment the host owns and no plugin command may use: `workspace`, `space`, `event`, `plugin`, `skill`, `afd`, and from phase 2 `store` |
| Effect | What a command may change, declared per command: `inspect`, `plugin-state` or `external` in phase 1; plus `store-write` and `workspace-write` from manifest version 2 |
| Mount | A mounted plugin's connection to its MCP server, and the prefix its tools are renamed under |
| Pack override | A pack directory in a space that replaces a plugin's default pack of the same id there |
| Command | AFD's unit of capability, exposed to every surface from one registry |
| Surface | A way callers reach the registry: MCP over stdio or Streamable HTTP, the CLI, or in-process. Loam (`endpoints/loam/`) uses "surface" for a region of its shell UI; its glossary records the difference |
| Connector | A plugin's binding to an external system or source |
| Backend | A swappable implementation behind a store trait |
| Backend instance | One `[backends.<id>]` entry of `umbel.toml`, a kind (`embedded` or `postgres`) and its connection settings, named by spaces (phase 6) |
| Certification | A conformance suite run with no failure and no skip against one backend kind, recorded with what it ran against (phase 6) |
| Epoch | A period during which one key wraps a PostgreSQL space's data keys; retired epoch keys are destroyed after the recovery window (phase 6) |
| Keyring | The store of wrapped epoch keys and shared host keys, kept apart from the content database (phase 6) |
| Key service | A KMS or HSM that holds keys it never exports and can destroy them, which a shared deployment needs so that forget is final (phase 6) |
| Lookup value | An HMAC of a sealed value stored beside it, so SQL can find or filter by the value without seeing it (phase 6) |
| Space archive | The portable, backend-neutral copy of one space written by `store-backup` (phase 6) |
| Deployment mode | `single` (one machine) or `shared` (several machines behind one URL sharing a state backend) (phase 6) |
| Store-held collection | A collection whose documents live in the document store as their source, moved to and from files only at the CLI (phase 6) |
| Adapter | An infrastructure binding, such as auth or a harness adapter |
| Workspace | The deployer-owned directory for one deployment: configuration, spaces, plugin list, profile. Always Umbel's; the Rust one is the "Cargo workspace" |
| State directory | The workspace's `state/` directory, which only the host writes: the journal, event streams, cursors, keys and the workspace lock |
| Workspace lock | The file lock every host process of a workspace holds across one append to the journal and its event; any number of processes share a workspace ([D29](decisions.md)) |
| Built-in command | A command the host registers itself, such as `workspace-doctor` or `event-list` |
| Cursor | An opaque, versioned position in one space's event stream; each principal stores its own |
| Space | An isolated knowledge base inside a deployment; nothing crosses spaces by default |
| Collection | A content root inside a space; collections in one space share its index and graph. Declared as `[spaces.<id>.collections.<cid>]` from phase 2 |
| Document | One file of a collection as stored: bytes, frontmatter, identity `<collection>/<path>`, access set, sensitivity, envelope |
| Chunk | A contiguous, structure-aware part of a document that the index ranks; hits are presented per document |
| Access set | The access tokens that may read a record; everything derived from a document carries its set |
| Reader filter | The calling principal's access tokens in one space, built by the host and applied inside every store query |
| Revision | A space store's increasing change number, shared by documents, records and tombstones; the memory store has its own sequence |
| Area | The part of a space's knowledge base one approval policy governs: a collection, optionally narrowed by a document id prefix |
| Locator | The stable address of a hit: space, document, chunk, line range, content hash and index version |
| Derivation read | A read that ignores the caller's reader filter, allowed only inside a command that writes the index or graph |
| Memory record | One agent-writable statement in a space's memory store, with a class, a scope tuple, an access set, a provenance envelope and one or more versions |
| Scope tuple | `(space, project, principal, agent, session)`: where a memory record belongs. Only the space and the access set are boundaries; the rest are labels |
| Valid time, recorded time | When a statement holds in the world (`validFrom`, `validUntil`), and when the store believed a version of it (`recordedAt`, `recordedUntil`) |
| Invalidate | Close a memory record's validity by writing a new version; the earlier belief stays queryable until a purge or a forget |
| Expire | Pass a memory record's `expiresAt`: out of every default read, still stored until a sweep purges it |
| Forget | Destroy a memory record's key and remove its text and metadata from live state, leaving a tombstone; `memory-forget`, for the caller's own records |
| Sealed, key file | Encrypted under a memory record's own key; the keys live in the per-space key file `memory.keys`, never in a `store-backup` copy |
| Confirm | A person at a terminal vouching for a memory, setting its authority to `person` on a new version |
| Authority | What the host itself can vouch for about a record's source, as opposed to its origin, which is what the writer claims |
| Digest journaling | A command's journal entry keeps its metadata and named input fields, and neither its text nor its result data |
| Bundle section, omission | One part of a context bundle with its own budget share (`knowledge`, `semantic`, `procedural`, `episodic`), and an entry in its list of what was left out and why |
| Capture contract | The JSON a harness adapter sends `memory-capture`, version 1 |
| Curator run | One `curator-run` call for one space: plan, submit, read feedback, finish ([D91](decisions.md)) |
| Settling window | How long a memory record's current version must stand unchanged before it can be proposed as knowledge ([D93](decisions.md)) |
| Candidate | One caller's group of readable, settled memory records with one content hash and class, kept as a curator record with a content-free id |
| Conflict set | Candidates in one space whose subjects normalise to the same key and whose content differs; drafted as alternatives, never chosen by the curator |
| Drafter | The curator instance named on a drafted proposal, attested by the host's pipeline table |
| Pipeline attestation | The host's record, keyed by a step's random trace id, of the plugin, instance, pipeline and run the step belongs to ([D91](decisions.md)) |
| Promotion | A person consenting, at a terminal, to have their own memory record drafted for wider readers ([D94](decisions.md)) |
| Confirmation preview | Text a command's declared preview command returns, shown by the CLI before its confirmation prompt ([D97](decisions.md)) |
| Auto-approval rule | A deterministic predicate over a proposal that an area opts into, under which the knowledge plugin applies it without a person ([D98](decisions.md)) |
| Auth mode | *Phase 5, D107.* `auth.mode`: `none`, `oauth` (an OAuth 2.1 resource server) or `gateway` (a verified gateway assertion) |
| Canonical resource URI | *Phase 5, D108.* `http.public_url`: the token audience (RFC 8707) and the protected-resource metadata's `resource` (RFC 9728) |
| Issuer alias | *Phase 5, D110.* The deployer's name for one trusted authorization server, mapped into one identity namespace |
| Verified principal | *Phase 5.* A principal whose actor comes from a verified token or gateway assertion (`authentication` `verified` or `gateway`) |
| Space scope | *Phase 5, D112.* An OAuth scope narrowed to one space, `umbel:<verb>:<space>` |
| Gateway assertion | *Phase 5, D114.* A short-lived JWS a configured gateway signs for one request, naming the caller it authenticated |
| Person assurance | *Phase 5, D115.* How a person is proven for one decision: `terminal` (the CLI's check) or `verified` (a fresh login at the namespace's identity provider on the person page), set per surface |
| Person page | *Phase 5, D115.* The host's HTTPS page a URL-mode elicitation or the CLI sends a person to, to log in and decide one gated call |
| Operator | *Phase 5, D130.* A caller at the host's own CLI (transport `cli`, authentication `process`); library calls are treated by their actor |
| Identity namespace | *Phase 5, D110.* One population of people whose subjects are comparable, the prefix of their principal ids, with at most one person login |
| Host-verified confirmation | *Phase 5, D106.* AFD's per-command confirmation mode under which the server never sends a form and defers the decision to the host's relay |
| Task | *Phase 5, D127.* An MCP task running one command, bound to the principal that started it |
| Usage event | *Phase 5, D122.* One request's content-free metering record |
| Hosted profile | *Phase 5, D107.* The requirements the doctor enforces when `auth.mode` is not `none`; not a `profile` value |
| Pack | Content a plugin ships by default and an instance overrides |
| Skill | A guidance document a plugin contributes, in the Agent Skills format |
| AFD context | A named scope that changes which commands are visible, through `afd-context-*` |
| Command context | The per-call context AFD passes to a command: actor, credentials, trace, clock, random |
| context plugin, context bundle | The plugin that assembles a budgeted bundle for a task, and that bundle |
| Journal | AFD's append-only record of command calls, with replay |
| Event log | Umbel's projection of mutation entries in the journal, read by cursor |
| Grant | A host service a plugin declared and the host allowed |
| Standing record | *D157.* A plugin's durable record that an agent may write directly and that carries a standing: unverified until a person affirms it, or until the host's deterministic check finds its wording to be whole sentences of the person's own part of a source that is theirs and did not reach the host as a command's input. Labelled on every read, and never knowledge |
| Standing | *D157.* What a standing record's label says of its wording: unverified; attested, which is whole sentences, word for word, from the person's own source, with its date; or affirmed by a person |
| Declared record kind | *D159.* A record kind of a compiled plugin's own namespace that its manifest lists under `[[records]]`, with the body fields the host indexes by words, filters on and matches. A standing kind is one declared `standing = true` |
| Record lane | *D163.* The host's index of a declared kind's records in the space's document store: terms, keys, digests and vectors, written with the record. Not the knowledge index and not memory's lane |
| Wording | *D160.* The values at a standing kind's text fields, fixed by the first write |
| Evidence | *D161.* What a write may say of where a wording came from: a document, its content hash, unit numbers, the rule's version, the speaker, and whether the plugin found the wording to be exactly those units |
| The person, the person's own | *D161, D162.* The one person a space is configured for; and a document that lies in a collection configured `own`, or that this person marked where no command writes files, at the content hash stored now |
| Command-writable | *D161.* Said of a collection that a `content_write` allow covers, or whose root overlaps one that is covered, in any space, by the configuration as it is now. Such a collection cannot be `own`, and its documents cannot be marked. The host keeps no history of it: what was written there before is the deployer's to answer for |
| Verified content only | *D157, D161.* A read that returns only affirmed records, or affirmed and attested ones where the space's `verified_admits` says so. Asked for by the call; no setting asks for a whole space, since a store that hid unverified records from every reader could not be reviewed |
| Standing label | *D161.* What the host computes for a standing record at each read: `unverified`, `attested` or `affirmed`, with the decision or the source that backs it |
| Words, meaning, fused | *D165.* The three scores of a match: BM25 in both directions scaled to 1, the cosine of two embeddings, and their weighted sum |
| Meaning lane, probe | *D166, D167.* Matching by embeddings, served for a kind only where the instance's labelled probes (a text and the ids of its true duplicates) pass the gate, by counts of probes found |
| Proposal | A knowledge-plugin record that proposes a change to the knowledge base and, once decided, is its decision trace |
| Principal | The caller as the host sees it: AFD actor and credentials plus Umbel's extension fields |
| Provenance envelope | The fields every stored record carries, listed in section 5 |
| Release archive | *Phase 7.* The per-platform archive of one release, `umbel-<version>-<target>`, holding `umbel-first-party`, `umbel-hook`, the licence and the README |
| Host skill | *Phase 7.* A skill the binary itself ships, served beside plugins' skills |
| Guide | *Phase 7.* A page under `docs/guides/` whose every command block the guide-walk test runs |
| Discovery document | *Phase 7.* The server card or the well-known catalog file, served without a bearer token |
| Leaving preview | *Phase 7.* The first release whose maturity is not `preview` |
| Extension | Only in MCP's sense: an optional protocol extension such as Skills over MCP or Tasks |
