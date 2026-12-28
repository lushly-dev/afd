# Loam architecture

| Field | Value |
| --- | --- |
| Status | Living document; the through line every phase implements against. Drafted 2026-10-30 and 2026-10-31, revised 2026-10-31 after three independent reviews; direction approved by the owner on 2026-11-01 |
| Owner | Repository owner; each phase's owning agent proposes amendments by pull request |
| Elevation | Infrastructure, libraries, interfaces, principles and phases. No code. Interfaces are described by their invariants and minimum contents; each phase's specification settles the exact shapes |
| Read first | [STATUS.md](STATUS.md) for what is done; then this document; then the [decision log](decisions.md) |
| Companion documents | [Proposal](proposal.md) (rationale), [Landscape](landscape.md), [Trajectory watch](trajectory.md), [Research](research.md), [Sources](sources.md) |

Where this document and the proposal differ, this document is current and the
proposal is corrected. Terms are defined in the [glossary](#12-glossary).

## 1. Vision

Loam is an application shell for AFD applications: one chrome that holds
many apps as plugins and provides everything every app would otherwise
build again. Sign-in, account, persona and agent members; workspaces,
projects and documents; multiplayer for every document; settings,
experiments and notifications; the palette, the copilot and the status bar;
overlays that stay with their app; a layout engine and shared UX
compositions; one component library; and a builder in which the copilot
makes and publishes apps. It ships empty. Capability arrives
as apps, some built here as examples and first-party defaults, most built by
the people who deploy it, without touching this codebase. Its state is
commands, so agents and people drive it the same way.

Every phase should be able to answer one question: does this bring a
deployment closer to running Loam with its own apps, its own identity
provider and its own hosts, on its own terms, with no app leaking into
another?

## 2. Principles

1. **Empty shell.** Loam owns the chrome and its parts, the surface
   catalog, the layout engine, scope, documents and the editor area,
   collaboration, identity, overlays, settings, experiments,
   notifications, the palette, the copilot, runs, the builder, the bus,
   the journal, the app loader and the kit. It owns no app and no domain.
   If a feature could be an app, it is an app; if it aggregates across
   apps, it is a shell section.
2. **Apps are the unit.** An app contributes commands, surfaces, a layout
   preset, settings, experiments, skills and AFD contexts under a manifest
   and declared grants. Apps do not depend on each other; the shell provides
   shared services through grants listed in the
   [host services catalog](#host-services-catalog).
3. **Everything is a command.** One registry serves the palette, the
   copilot, MCP, the CLI and other apps. Layout, scope, overlays, settings,
   experiments, identity and navigation are commands. No surface defines
   behavior the others lack. Command names follow AFD's `domain-action`
   rule, which Loam's kernel enforces at registration; AFD's TypeScript
   `defineCommand` only warns, where the Rust registry refuses.
4. **Opt-in surfaces, nothing inherited.** The shell renders only what a
   manifest declares. No app receives another app's views, inspector,
   panel, status items, overlays or settings. Shared behavior arrives only
   through named compositions an app opts into.
5. **Scope is shell-level.** A workspace, optionally narrowed to a project,
   is the context every command runs in. Apps declare the scopes they
   support. The active project narrows, never grants; it is explicit per
   request, never connection state.
6. **Overlays have owners.** Every toast, dialog, modal, popover and prompt
   belongs to the shell or to an app session, is opened through a shell
   command, and follows a lifetime policy when the app changes. One modal
   at a time, shell-wide.
7. **Identity once.** Sign-in, account, persona, sessions and memberships
   live in the shell on the AFD auth adapter. Apps receive the actor and the
   scope, never credentials. Persona is a lens, never a grant.
8. **Agents are first-class users of the shell.** The copilot and MCP agents
   use the registry people use, with AFD contexts that follow the active
   app, document and scope, confirmations and approvals from AFD, and MCP
   Apps views rendered as an app kind. Agents are workspace members with
   human sponsors (D40); agents, delegations, runs and sessions are Loam's
   records on AFD's actor and journal; every agent action follows the
   autonomy policy (D41); the model SDK is an adapter the copilot runtime
   can replace.
9. **Layout is data.** A parts model, constraints and persisted view-state;
   apps request parts and compositions, the shell decides positions and
   sizes. No app positions chrome.
10. **One library, scoped registries.** The kit is built on the FAST-AF
    component set with Violet tokens; apps get all of it and may bring their
    own elements under a scoped custom element registry. Tokens flow through;
    inherited styles do not.
11. **One kernel, three hosts, TypeScript first.** One TypeScript kernel
    runs in the browser, in Tauri's webview on the desktop and in a Node
    process on the hosted server. Rust enters only where a measurement shows
    it pays, as WebAssembly behind a TypeScript interface, and in Umbel,
    which Loam mounts. Nothing organization-specific in the kernel.
12. **Apps are web components, and the SDK is the whole contract.** An app
    author writes TypeScript, HTML and CSS as web components against the
    SDK and calls commands through its client. Transports, in-process,
    IPC, HTTP or MCP, and the kernel are the shell's concern and
    never appear in an app; nothing in an app changes between hosts.
13. **Deterministic core, judgment at the edges.** Layout, scope, policy,
    grants, search over the palette and replay are deterministic. Drafting,
    suggestion and review belong to models and people, outside the core.
14. **Every mutation is an event.** Shell and app mutations are journaled
    commands; the event stream is a projection of the journal with resource
    references and per-app cursors, aligned with Umbel's event log where the
    fields overlap (D10).
15. **AFD first.** Where AFD has or proposes a mechanism, Loam uses or
    extends it and records any divergence as a decision.
    [Section 6](#6-built-on-afd) is the map.
16. **Same shell for every consumer.** The first consumers are two
    deployments of the same build: a local, individual Loam on the desktop
    and a hosted collaboration Loam for the Lushly organization (D128,
    widening D19 on 2026-11-16). Nothing Lushly-specific lives in Loam, and
    a need either surfaces is recorded as a generic shell need.
17. **Documents are shell resources; types are contributions.** Any plugin
    may contribute document types; an instance is a shell resource in a
    scope with one model and any number of editors in the editor area; New,
    tabs, recents, search, trash and references are the shell's; documents
    reference each other through resource links and commands, never through
    each other's code.
18. **Design foundation before UI, one component set for many design
    systems.** Violet is the token engine; the shared FAST-AF components
    consume Violet themes, so Loam's theme and a consumer's theme feed the
    same components and nothing is forked. Loam's semantic layer, its
    themes, the components' move onto Violet, the design document and its
    skill come first, in phase 0. Components are built as they are needed,
    under a checklist, and consume semantic tokens only.
19. **Multiplayer is a shell service.** Sync, presence, sharing and threads
    are the shell's, bound by a contract every document type and run
    declares; the command journal is the system of record, a CRDT merges
    fine-grained content inside commands, share links carry generations,
    and live sessions revalidate authorization when membership changes.
20. **The shell builds its own apps.** A draft app is a workspace artifact;
    the console is its first stage; the builder agent works only through
    `app-*` commands and the store, never a terminal; drafts run as
    worker apps, sandboxed; publication is a versioned lifecycle with an owner's
    approval for the team; a repository is optional.

## 3. System shape

```mermaid
flowchart LR
    subgraph callers["People and agents"]
        P["People in a browser or on the desktop"]
        AG["Copilot, MCP agents, scripts"]
    end
    subgraph chrome["Loam chrome"]
        T["Parts: title bar, rail, sidebar, main, inspector, panel, status bar"]
        E["Editor area: tabs and splits over open documents"]
        O["Overlay layer and palette"]
        K["Kit on FAST-AF and Violet tokens"]
    end
    subgraph kernel["Loam kernel"]
        R["Registry, exposure, grants, bus"]
        S["Scope: workspace, project"]
        DOC["Documents: types, instances, references"]
        V["Layout and view-state"]
        OV["Overlay manager"]
        I["Identity: session, account, persona"]
        SE["Settings, experiments, notifications"]
        J["Journal and events"]
        COL["Collaboration: sync, presence, sharing, threads"]
        RUN["Runs, automations, autonomy policy"]
        BU["Builder: worker-app drafts, check, publish"]
        L["App loader: native, sandboxed view, mounted server"]
        ST["Stores: projects, documents, settings, experiments, notifications, view-state, journal"]
    end
    subgraph copilot["Copilot runtime"]
        CP["Orchestrator and specialists, delegations, sessions, model adapters"]
    end
    subgraph apps["Apps"]
        A1["hello, health: native"]
        A2["console"]
        A3["deployer apps"]
        A4["mounted servers: violet, specimen, umbel"]
    end
    subgraph hosts["Hosts"]
        B["Browser: kernel in the page"]
        D["Desktop: Tauri 2, kernel in the webview"]
        H["Hosted: Node server, MCP and REST"]
    end
    P --> T
    AG --> R
    T --> R
    O --> OV
    T --> E
    R --> S & DOC & V & OV & I & SE & J & L & COL & RUN & BU
    CP -->|tools| R
    MP["Model providers"] --> CP
    L --> A1 & A2 & A3 & A4
    A1 & A2 & A3 -->|grants| R
    A4 -->|MCP, HTTP| R
    ST --- J
    B & D & H -.-> R
    AU["Auth provider"] --> I
    UM["Umbel"] -.-> A4
```

Responsibilities, not deployment topology. The browser runs the kernel in
the page beside the chrome; the desktop runs it in Tauri's webview; the
hosted server runs it in a Node process and serves the chrome, MCP and REST.

## 4. Components

| Component | Responsibility | Not its job |
| --- | --- | --- |
| Chrome and parts | Title bar, rail, sidebar, main, inspector, panel, status bar, the overlay layer, the palette and the copilot panel, as FAST-AF elements; collapse, resize and responsive rules | Rendering anything an app did not declare |
| Surface registry | The [surface catalog](#surface-catalog): each surface's contract, ownership rule and lifecycle on app switch; validation of manifests against it | Inventing a surface per app |
| Layout engine | The parts model, constraints, layout presets, the composition library, persisted state per app and scope through the view-state commands, keybindings | Positioning decided by apps |
| Scope | The active workspace and project on every command; the project store; the projects section with `project-summary` contributions; the URL scheme | Granting access; that is membership and the provider |
| Documents | The document type registry, the instance store, the editor area (tabs, splits, pinned and preview tabs, dirty state, restore), the New menu, the documents section, the references index with backlinks, trash with undo | Reading a document's content; only the type's editor and commands do that |
| Collaboration | The sync endpoint on the hosted server; the presence channel per document and run; CRDT merge for bound models, carried as `document-apply-update`; per-property last-writer-wins for unbound fields; the share store with link generations; the threads store; authorization revalidation on membership change | Deciding a type's conflict semantics for it; that is the type's binding |
| Builder | The in-shell development environment: draft apps as workspace artifacts that run as worker apps (D190), the console as a draft's first stage, the builder agent as the copilot's `builder` profile with the SDK and design skills (D195), `app-check` in the shell, preview through the renderer frame with the kit delivered inside (D191), the publish lifecycle with versions, changelogs and owner approval (D196), the usage view (`app-usage-get`), export to a package and import (D197) | A terminal or file system for the agent; running a draft as a native app or in a frame: promotion is export, review and a deployment entry (D197) |
| Identity | Sign-in, account, persona, sessions and memberships on `@lushly-dev/afd-auth`; agent members with human sponsors, installed by owners and scoped to projects (D40); the actor on every command; Better Auth, Convex and Mock adapters; the TypeScript token-verification layer on the hosted server | Owning an identity provider; using persona as authorization |
| Overlay manager | Toasts, popovers, dialogs, modals, prompts and global overlays as owned resources with lifetimes; the top layer, inert and focus rules; the toast region and the inbox hand-off | Letting an app render its own overlay region |
| Settings | Sections with schemas at three levels, `person` ("You, everywhere"), `project` and `workspace`, resolved in that order and then the schema's default (a person's own value, then the project's, then the workspace's; D116, the [phase 4 specification](phases/4-settings/spec.md)'s 3.3); `setting-*` commands; search; the autonomy section (D41); persistence through the kernel store | Business configuration inside apps |
| Experiments | Flags with a lifecycle; per-person opt-in and workspace-wide enablement; gating of apps and surfaces; `experiment-*` commands | A/B measurement; that is telemetry's job if ever |
| Notifications | The persistent inbox with resource links and read state; sticky toasts land here | Push delivery to a disconnected person; consumers resume by cursor |
| Palette and copilot panel | All commands exposed to the palette, filtered by scope and ranked by the active app (phase 4's A-P0-1 and A-P1-1, since its step 6); quick picks; the copilot panel: chat, interrupts with the resolved action, the delegation trail, session history; agent-declared UI as MCP Apps views and, later, A2UI rendered from the kit (D43) | Defining commands of its own beyond the shell's |
| Copilot runtime | The orchestrator and contributed specialists as agent records, delegations, sessions and turns; agent packs from Agent Skills and plugin-shaped directories (D44); tools through the registry under `expose.agent`; confirmations and approvals mapped to interrupts; the AG-UI stream to the panel; a model adapter per provider, with an on-device provider only when the platform offers one (D45); a worker in the browser and in the desktop webview, in-process on the hosted server | Owning any app's prompt, model or policy; durable state outside the shell's stores |
| Autonomy and approvals | The autonomy policy, suggest, ask or act, inherited from workspace to project to app to command; approval of a plan or a capability within limits; the resolved action shown with every approval; approval volume, override and auto-approve rates as a control-health signal; untrusted labels on tool results and mounted content (D41) | Deciding what a command may do; that is its declaration and its grants |
| Runs and automations | Runs as resources: a copilot session with scope, isolation, plan, artifacts and status, which anyone with access may pause, redirect or stop, shareable in a project (D42); automations composed from app-declared triggers and actions, on a schedule or an event (D49) | Isolation beyond what the host provides: a sandbox, or a worktree for code |
| Registry, bus and grants | One registry; command names refused at registration when they break the rule; AFD exposure per interface; app-to-app calls under manifest grants; `shell-open` deep links; `event-list` by cursor; batch and pipe; MCP-exposed commands projected as WebMCP tools in the browser (D39) | Apps calling apps outside the registry |
| App loader | Three kinds: native ES modules under scoped registries, sandboxed views on the MCP Apps profile, mounted AFD servers rendered by the console; the Plugin Discovery protocol version, conflict policy, command origin and diagnostics | Discovery by scanning |
| Kit | Shell components on the FAST-AF component set: rail, sidebar, navigation, inspector, status items, empty states, command list, forms from schemas | A second design system; Violet is the token source |
| Design foundation | Loam's semantic token layer as a Violet theme (color roles, type ramp, spacing, radii, elevation, motion, density, focus and state) in light, dark and high contrast; the shared FAST-AF components fed by Violet themes as Violet's exported custom properties in place of their local theme registries, with baked-in defaults (D50); the design document and its authoring skill; the component checklist and the token-only lint | A second token engine; a forked component set; components built ahead of need |
| Journal and events | AFD's journal for every command; the event projection with resource references and per-app cursors | Guaranteeing delivery |
| Stores | Store interfaces for projects, documents, settings, experiments, notifications, runs, view-state and the journal, with a reference backend and a conformance suite; `@lushly-dev/local-db`'s `DataAdapter` as the adapter shape | Choosing a vendor for the deployer |
| Hosts | Browser, Tauri desktop, hosted server; the same chrome and the same kernel. The hosted server is `@lushly-dev/loam-host` (D101); the desktop is `local` identity only (D106) | Separate shells per host |
| Distribution | Static site, desktop installers, an OCI image, an MCP registry entry for the hosted server; each artifact is built and verified in CI and published only by the owner's release (D107, phase 6's Q1) | A hosted service; deployers host it |

### Surface catalog

Every surface has a contract an app's manifest fills, an owner, and a rule
for what happens when the active app changes.

| Surface | Contract, at least | Owner | On app switch |
| --- | --- | --- | --- |
| rail | id, label, icon, badge source, supported scopes, order hint | Shell | Stays; the active item changes |
| sidebar | Views: `list`, `tree` or `custom` with a mount; a project section when project-scoped; width preset | App | Parked and restored |
| header | Title, breadcrumbs, primary actions as commands | App | Replaced |
| main | The stage: routes under the app's base; a mount | App | Replaced |
| documents | Document types: id, title, icon, templates, content schema and version, editor kind, scopes, optional surfaces, instance commands | Shell | Stays |
| new | Creators beyond document types: title, icon, command | Shell | Filtered by scope |
| editor | The editor frame for an open document: mount, instance id, selection model, dirty, save and dispose hooks | The document's plugin | Tabs stay; the active editor changes |
| embed | A read-only preview of one document rendered inside another, access re-checked | The embedding document | Follows its editor |
| inspector | Selection model and a properties view | App | Cleared |
| panel | Views such as results, logs, terminal; height preset | App | Parked and restored |
| status | Left items (workspace and project) and right items (app and active item): text, icon, command, priority | Left: shell. Right: app | Right items removed |
| palette | Commands with `expose.palette`; quick picks with a schema | Shell | Filtered by scope, ranked by active app |
| settings | Sections: id, title, JSON Schema, scope | Shell | Stays |
| experiments | Flags: id, title, what may change, graduation date, audience | Shell | Stays |
| notifications | Items per person, filtered by scope: a source derived from the path that pushed it, a resource link, read and archived state, and an action, the source app's own palette command, never an agent's ([phase 4](phases/4-settings/spec.md), 10) | Shell | Stays |
| overlays | Opened through `toast-show`, `dialog-open`, `modal-open`, `popover-open`, `prompt-open` | App session or shell | Per the [overlay policy](#overlay-policy) |
| agent | AFD contexts, skills, prompts, specialist agent records, agent packs | Shell | Contexts follow the active app and document |
| automations | Triggers from the app's events and actions from its commands: event pattern or schedule, command, input mapping | Shell | Stays |
| keybindings | Chords and two-key sequences bound to commands; `when` conditions | Shell | App-local bindings deactivate |
| menus | Document-menu entries declared under `ui.menus` (manifest version 6, [menus specification](menus/spec.md), D245–D249): app instance commands in the documents-tree row and editor-tab menus; `when` conditions; the `menu` popover kind stays | Shell | An app's entries go when it is disabled or not discovered |
| project-summary | A command returning counts, recent items and links for a project | Shell, rendered in the projects section | Stays |
| account | Sections in the account area, as settings | Shell | Stays |

Catalog version 1 and what phase 1 serves of it are in the
[phase 1 specification](phases/1-app-contract/spec.md#4-surfaces-grants-and-compositions) (D67), and what phase 2 adds to that in its
[scope and projects](phases/2-scope-projects/spec.md#8-the-manifest-version-2-d76) and [documents](phases/2-documents/spec.md#2-the-document-type-registry) specifications.

### Overlay policy

| Kind | Lifetime | On app switch | Placement | Limit |
| --- | --- | --- | --- | --- |
| toast | transient, timed, 1 to 30 s; `sticky` never times out | dismissed; sticky ones, and those `loam.notifications.toastSticky` selects, also land in the inbox | the shell's toast region, an F6 stop while it holds one | 5 on screen, a sixth dismisses the oldest; an agent's never pushes off a shell or `danger` toast |
| popover | transient, light-dismiss | closed | anchored to a `data-loam-anchor` in the owner's surface, top layer | one per invoker |
| dialog | session | parked and restored with its app; `cancelOnLeave` cancels | non-modal (`show()`), above the parts at the inline end; text, up to 3 actions, a native app's own element | 3 per owner, parked ones counted (`OVERLAY_LIMIT`) |
| modal | session | cancelled, result reported to the owner | top layer, rest of the shell inert, `aria-modal`; text, up to 3 actions, a native app's own element | the slot: one modal or prompt shell-wide (`OVERLAY_MODAL_BUSY`, the palette too) |
| prompt | session | cancelled | as a modal, in the slot: a value of plain fields, checked by the kernel; the kernel's own carry `for: { command, caller }`: the palette's input prompt, a confirmation that replaces it (R15), and the close prompt's Save, Discard and Cancel (phase 4's 7.1 to 7.3) | the slot; confirmations from agents and background apps wait in the inbox, and the call returns at once (`CONFIRMATION_PENDING`) |
| global | until its condition ends | survives | a strip under the title bar, a polite status | one per id; the shell's alone (`overlay-global-set`, internal) |

Focus returns to the invoker; modals trap focus; every overlay carries its
owner id, and the overlay manager refuses an open from an app that is not
active unless the kind is `toast` or the call is a `global` from the shell.
**Agents open toasts only** (phase 4, D121, since its step 4): the agent
interface's toast is `agent:<id>`'s, at most 5 a minute for the agent
interface per person (the copilot apart), and its popover, dialog, modal and
prompt are `HUMAN_REQUIRED`, as is `palette-run` (since step 6). The agent
interface, or any path with no app of its own, cancels or dismisses an app's
overlay but never confirms or acts on one; another app's port touches none of
it (`OVERLAY_NOT_OWNER`, step 4's R1); the shell's own close only
by a person's gesture, or by the caller a kernel prompt names in its `for`,
whose cancel ends it `withdrawn` (F6). An app's or an
agent's overlay shows whose it is ("From <app>"; "From <agent>, for
<person>"), set by the kernel from the owner's kind, never its id; the shell's
own carries none, and no app title says "Loam".

How an app reaches the registry and the surfaces. Every edge goes to the
shell; there is no edge between apps.

```mermaid
flowchart TB
    W["Workspace app list"] --> L
    subgraph loam["Loam"]
        direction TB
        L["Loader<br/>manifest and protocol version check"]
        G["Grants<br/>store, projects, documents, settings, collaboration,<br/>events, calls, HTTP, secrets, clock and random"]
        SR["Surface registry<br/>the catalog above: rail, sidebar, main, documents,<br/>editor, inspector, panel, status, palette, settings and the rest"]
        R["Registry<br/>commands, contexts, skills"]
        G --> R
        SR --> R
    end
    subgraph kinds["Apps"]
        direction LR
        P1["hello<br/>native module"]
        P2["a dashboard<br/>sandboxed MCP Apps view"]
        P3["violet<br/>mounted AFD server"]
    end
    L -->|loads| P1 & P2 & P3
    P1 & P2 & P3 -->|declared surfaces| SR
    P1 & P2 & P3 -->|declared grants| G
```

### Host services catalog

Every grant is scoped to the workspaces and projects the app is enabled for
and the caller may read. Scoping is enforced here, not by apps; for a native
app, which is trusted code sharing the shell's realm and desktop IPC commands
while staying excluded from `host-setup` and raw secrets (D54, D165), it is a
contract rather than a boundary.

| Grant | The shell provides | Rule |
| --- | --- | --- |
| store | A namespaced key-value and document store per app, scoped by workspace and project | Writes carry the scope; reads are filtered by it |
| projects | Read the project list and the active project | Apps never create or delete projects; people do, through the shell |
| documents | Read metadata, references and backlinks of documents the caller may read; open one | Content is read only through the type's editor and commands, under `store` |
| settings | Read the app's own settings | Other apps' settings are not readable |
| collaboration | Presence, threads and share state of documents and runs the caller may read; the binding for the caller's own document types | Sync writes go through journaled commands, never through this grant |
| events | Read the event stream by cursor and pattern | Events are appended by journaled commands, never through this grant |
| calls | Call named commands of named apps | Both the caller's grant and the callee's exposure must allow it |
| http | Outbound HTTP to hosts the manifest declares, through the kernel | No caller credentials are attached |
| secrets | Named deployer secrets on the hosted server | Never the person's tokens |
| clock, random | Time and randomness from the command context | Required so the journal can replay a call |

Each command also declares its effects and capabilities in the shape of
Botcore's command policy, so a deployer can see what an app may do before
enabling it.

## 5. Interfaces

Described by invariants and minimum contents; each phase specifies the exact
shapes. One command end to end, the same whether a person, the copilot or
an MCP agent issued it:

```mermaid
sequenceDiagram
    participant C as Caller (palette, agent, MCP, app)
    participant R as Registry
    participant K as Kernel (scope, grants, policy)
    participant A as App command or shell command
    participant S as Stores
    participant J as Journal and events
    participant U as Chrome
    C->>R: tasks-create from a tasks app, with scope and actor
    R->>K: validate input, exposure for this interface, grant for this caller
    K-->>R: allowed, or a refusal with a suggestion
    R->>A: execute with the command context
    A->>S: write, scoped by workspace and project
    A-->>R: CommandResult with reasoning, warnings, undo
    R->>J: journal entry, and an event for a mutation
    R-->>C: CommandResult
    J-->>U: event, and the chrome re-renders the affected surfaces
```

- **Command names.** Every command follows AFD's `domain-action` rule with a
  singular domain and a verb, and the kernel refuses a name that breaks it.
  Shell domains include `shell`, `app`, `workspace`, `project`, `scope`, `section`, `document`, `editor`, `new`,
  `presence`, `thread`, `copilot`, `run`, `automation`, `autonomy`,
  `approval`, `agent`, `pack`, `view-state`, `layout`, `toast`, `dialog`,
  `modal`, `popover`, `prompt`, `overlay`, `appearance`, `palette`,
  `status`, `setting`, `experiment`,
  `notification`, `confirmation` (phase 4's step 6), `event`, `account`, `persona`, `session` and the `auth-*`
  commands from the auth adapter. An app's domain is its id. A mounted
  server's tools are renamed into the rule under the mount's prefix, with
  the original name kept in `_meta`.
- **Shell commands, minimum.** `app-list`, `app-get`, `app-open`, `app-close`,
  `app-command-list`, `app-instance-list`, `app-instance-refresh`,
  `app-selection-get`, `app-selection-set`; `status-item-set`; `project-create`,
  `project-list`, `project-work-list`, `project-review-get`, `project-get`, `project-update`, `project-archive`, `project-restore`, `project-summary-get`;
  `connection-list`, with `connection` among the shell's domains (phase 6's 10.8);
  `scope-get`, `scope-set`; `workspace-get`, `workspace-app-list`, `workspace-app-set`; `section-open`, `section-get`; `app-route-set`; `view-state-get`, `view-state-set`,
  `view-state-list`; `layout-get`, `layout-set`, `layout-reset`;
  `appearance-get`, `appearance-set`; `palette-open`, `palette-close`,
  `palette-search`, `palette-run`; `shell-info-get`;
  `toast-show`, `dialog-open`, `modal-open`, `popover-open`, `prompt-open`,
  `overlay-list`, `overlay-dismiss`; `setting-get`, `setting-set`,
  `setting-reset`, `setting-list`, `setting-schema-get`; `limit-usage-get`, with `limit` among the shell's
  domains (phase 4's section 11); `keybinding-list`, with `keybinding` among the shell's domains
  (phase 4's 8.5); `experiment-list`,
  `experiment-enable`, `experiment-disable`, `experiment-check`;
  `notification-list`, `notification-push`, `notification-read`, `notification-archive`,
  `notification-act`; `confirmation-get`, `confirmation-withdraw`, `confirmation-list` (D237, an app's port alone);
  phase 3's identity commands (its [specification](phases/3-identity/spec.md), sections 4 to 8:
  `auth-sign-in` with passkeys; `session-list`, `session-revoke`; `account-get`, `account-update`,
  `account-passkey-*`, `account-invitation-*`, `account-agent-list`, `account-agent-disconnect`, `account-agent-update`;
  `persona-list`, `persona-create`, `persona-update`, `persona-remove`, `persona-set`; `member-list`,
  `member-invite`, `member-invitation-list`, `member-invitation-cancel`, `member-remove`,
  `member-role-set`, `member-leave`; `agent-member-add`, `agent-member-list`, `agent-member-get`,
  `agent-member-update`, `agent-member-remove`, `agent-member-confirm`, `agent-member-decline`,
  `agent-member-withdraw`), with
  `member` among the shell's domains; `shell-open`, `event-list`; `document-type-list`, `new-list`, `document-create`,
  `document-open`, `document-list`, `document-get`, `document-sync`, `document-rename`, `document-update`,
  `document-move`, `document-trash`, `document-restore`,
  `document-link-add`, `document-link-remove`, `document-link-list`, `document-export`,
  `document-import`; `editor-get`, `editor-activate`, `editor-close`, `editor-pin`, `editor-move`,
  `editor-dirty-set`, `editor-selection-set`; and, with the collaboration service,
  `document-apply-update`, `document-share`,
  `document-share-revoke`; `presence-get`; `thread-create`, `thread-reply`,
  `thread-resolve`; `copilot-ask`, `copilot-delegate`,
  `copilot-session-list`, `copilot-session-open`, `copilot-session-resume`;
  `run-list`, `run-get`, `run-pause`, `run-resume`, `run-redirect`,
  `run-stop`, `run-share`; `automation-create`, `automation-list`,
  `automation-delete`; `autonomy-get`, `autonomy-list`, `autonomy-set`,
  `approval-metrics-get`; `pack-install`, `pack-list`, `pack-remove`;
  `app-create`, `app-import`, `app-kit-list`, `app-draft-read`,
  `app-draft-write`, `app-draft-log-list`, `app-check`, `app-preview`,
  `app-publish`, `app-artifact-get`, `app-artifact-list`,
  `app-artifact-delete`, `app-version-list`, `app-version-restore`,
  `app-export`, `app-usage-get`, and on the hosted lane (phase 7's milestone
  B) `app-publish-team`, `app-publish-approve`, `app-publish-decline`,
  `app-install`, `app-uninstall`, `app-revoke`.
  Mutations declare `mutation`, `undo` and, where consequential, an approval
  policy.
- **Scope.** Every command carries the scope: the workspace and, when one is
  active, the project. In process it is a field Loam adds to the command
  context (D31); over MCP it is explicit per-request input in a declared
  `_meta` key, because `tools/list` must not vary per connection, which
  needs AFD's MCP server to forward that key into the command context, a
  prerequisite; in the URL it is the path.
- **App manifest.** At least identity, version, protocol version,
  contributions (commands, surfaces, a layout preset, compositions used,
  settings sections, experiments, skills, AFD contexts), supported scopes,
  required grants with declared effects, exposure defaults, and a
  configuration schema. It follows the [Plugin
  Discovery](../../../docs/features/proposed/plugin-discovery/plugin-discovery.spec.md)
  fields where they apply and the manifest Umbel settles for everything that
  is not UI, once Umbel's open decision O3 closes; the UI contributions are
  an addition to it (D10).
- **Surface contracts.** Each surface in the catalog has a schema the
  manifest is validated against; a mount is a shell-provided element the app
  renders into, under its scoped registry; views declare their kind and
  their selection model so the inspector can follow it.
- **Layout preset and compositions.** A preset names the parts used, their
  default sizes and collapse rules; a composition is a named shape (list and
  detail, split, board, document, dashboard, wizard, console) with the parts
  it needs and the selection model it exposes. Persisted state is view-state
  keyed by app and scope.
- **Overlay commands.** Each returns an overlay id, records the owner, the
  kind and the lifetime, and resolves with the result when the overlay
  closes; the policy table above is enforced by the manager.
- **Settings and experiments records.** A setting has an id, a scope, a
  schema and a value; an experiment has an id, an owner app, a state that
  is its author's stage (hidden, visible, graduated, removed) plus its
  enablement for a person or the workspace (phase 4's 5.2), what may
  change, and an end date. A surface, a settings section or an app may
  require one (`requires_experiment`).
- **Identity.** The session and the actor come from the auth adapter; the
  account is a record with profile, credentials inventory, sessions,
  memberships and agent credentials; a persona is a record with
  presentation, defaults and emphasis, selected per person, never consulted
  by authorization. An agent member is a record with the agent's identity,
  its human sponsor, the owner who installed it, the projects it may enter
  and its guidance; it is not a seat and cannot sign in or administer; it
  calls as AFD's `agent` actor with `onBehalfOf` naming the person it acts
  for (D40). The command context carries the actor from AFD and, in Loam's
  context fields, the scope, the persona id and the hosted principal fields
  MCP Authorization proposes. Amended by the [phase 3 specification](phases/3-identity/spec.md)
  (D84 to D99):
  - **The actor on each path** (its 3.1): the palette and the chrome run as the session's person; the
    agent interface as `{ kind: 'agent', id, onBehalfOf: <the person> }`; an app's port, a surface's port
    and a nested call as the outer call's actor, copied; a token's call on the hosted server as its
    connected agent acting for the token's subject, never whoever the kernel has signed in.
  - **`decideAccess` version 2** (its 3.3; D86) decides for the person a call is for, `personKey(actor)`, a
    human's id or an agent's `onBehalfOf`: workspace membership (line 0, before every other line, for every
    command but the signed-out, member-exempt and kernel-internal lists), the project as phase 2 has it,
    and an agent member's own record with its sponsor in `onBehalfOf`, intersected. Neither the active
    scope, a persona nor the session's active organization is an input.
  - **Owner and human commands** (its 3.4; D87): owners are the provider's `owner` and `admin` (D96); a
    human command is one an agent never runs (`HUMAN_REQUIRED`); neither is served over MCP.
  - **Connected agents** (its 9.2; D98): an external MCP client a person connects for themselves is an
    agent member they sponsor, at most their own access, never an owner or human command; the hosted
    principal is `{ actor, person, membership, agent }`, built per request on the server.
- **Grants and calls.** A call from app A to app B's command succeeds only
  when A's manifest grants `calls` to that command or pattern and B's
  command carries the `apps` exposure flag (D30); the kernel checks both
  before execution and records the calling app on the journal entry, which
  needs AFD's journal to keep declared context fields, a prerequisite.
- **Events and cursors.** Each mutation's event carries at least an id, the
  journal entry it came from, a per-app cursor, the resource reference, the
  scope and the actor; apps read by cursor and pattern through `event-list`.
  Loam's cursors are per app and its events carry no provenance envelope,
  where Umbel's are per principal with one; the fields both have keep
  Umbel's names (D10).
- **Resource link.** A link that names an app, a resource and a scope, used
  by `shell-open`, notifications, the projects section and the copilot;
  rendered as a navigation, never executed as a command.
- **Document type contribution.** At least id, title, icon, templates for
  New, the content schema and its version, the editor kind (native view or
  `ui://` resource), supported scopes, the optional surfaces used
  (inspector, panel, embed), the commands that take an instance id, and
  export and import handlers.
- **Document record and editor contract.** A record carries at least id,
  type, title, scope, owner, timestamps, tags, status (active, archived,
  trashed) and content version; content lives under the `store` grant with
  the type's schema. One model per instance, any number of editors. The
  editor contract gives a view a mount, the instance id, a selection model
  to report, and dirty, save and dispose hooks; the shell owns tabs, splits,
  pinning, restore and the dirty indicator.
- **References.** A resource link from one document to another, recorded by
  `document-link-add` with the linking document, the target, an anchor and a
  kind; the shell keeps the index and serves backlinks; `embed` renders a
  target read-only with the reader's access re-checked at render time.
- **Collaboration binding.** A document type declares its binding: the model
  (`command`, or `crdt` with the library behind the store interface), the
  selection model presence is expressed in, the locator form threads anchor
  to, and conflict semantics for structured fields, per-property
  last-writer-wins by default. Runs declare the same with a fixed model once
  their records land in phase 5. A share link carries a generation; a
  session is bound to a membership epoch or a link generation and is
  revalidated when either changes.
- **App artifact and lifecycle.** A draft app is a record with id, a
  revision, two state fields, `draft` (editing, checked) and `publication`
  (none, self, team, revoked), the manifest, files, the latest `app-check`
  result, a changelog and immutable versions, each with its digest, audience,
  approval and revocation (D193). A draft runs as a worker app: its code in a
  dedicated worker, drawn by the first-party renderer frame from an
  allow-listed kit, with tokens as custom properties and the grants the
  manifest declares (D190, D191). No command promotes it to native or to a
  frame: promotion is `app-export`, review and a deployment entry, and
  `app-import` brings a package back (D197). `app-usage-get` reports calls per
  command per interface.
- **Agent record and delegation.** An agent carries at least id, title,
  instructions, the AFD contexts it may enter, skills, a tools filter, a
  model preference, an owner and budget defaults. `copilot-delegate` hands a
  turn to a named agent with typed input, a budget and a timeout; sessions
  are records with turns; every tool call is a journaled command carrying
  the session and turn on its entry, which needs the same journal
  prerequisite as the calling app. Delegation here is unrelated to AFD's
  handoff pattern, which bootstraps realtime collaboration sessions.
- **Copilot runtime boundary.** One adapter interface: a model call with
  streaming, the tool loop, interrupts for confirmations and approvals,
  subagent runs with budgets, and session persistence hooks. The shell owns
  agent records, delegations, runs, tools, approvals and sessions; the SDK
  behind the adapter owns nothing durable. The stream to the panel is AG-UI
  events. TanStack AI's stable core supplies subagents with typed input and
  limits, `decide()` and approval interrupts; its durable sessions and
  budgeted parallel agents live in its experimental harness, which Loam does
  not need because sessions and runs are Loam's records.
- **Autonomy policy.** A level, suggest, ask or act, set per workspace,
  project, app and command and inherited downward; an approval may cover one
  call, a plan or a capability within limits; every approval shows the
  resolved action; the shell reports approval volume, override and
  auto-approve rates per workflow (D41).
- **Run record.** A run carries at least id, scope, the agent and its
  sponsor, isolation (none, a sandbox, or a worktree for code), plan,
  artifacts, status, participants and an optional schedule or trigger; any
  participant with access may pause, redirect or stop it; a run is shared in
  a project like a document, with presence and a thread (D42).
- **Agent pack.** A directory in the Agent Skills format, or in the
  plugin-directory shape: skills, `.mcp.json` connectors mounted as servers,
  commands as palette entries, sub-agents as specialists; an app may be only
  a pack (D44).
- **WebMCP projection.** In the browser, each command exposed to MCP is
  registered with `document.modelContext.registerTool` behind feature
  detection and unregistered through its abort signal when the app or scope
  changes (D39).
- **SDK and kernel boundary.** The TypeScript SDK is the public contract for
  app authors: manifest types, surface contracts, the kit, a client for the
  registry, and the test kit. The kernel exposes one versioned interface the
  SDK wraps, in process in the browser and the desktop webview and over HTTP
  from the hosted server; apps never bind to the kernel directly. An app
  never sees a transport either: the SDK's client is the only way an app
  calls a command, and the shell chooses the transport per host. An app is
  TypeScript, HTML and CSS as web components, and its author needs no Rust,
  REST or MCP knowledge.
- **MCP Apps profile.** A sandboxed view is a `ui://` resource with the MCP
  Apps HTML profile rendered in a sandboxed iframe; the shell is the host,
  withholds data until the view reports ready, pushes tool input and
  results, and brokers the view's tool calls through the registry under the
  app's grants. As a web host, the shell renders each view through a sandbox
  proxy on a second origin (D62). A native Loam view may be exported as the
  same resource.
- **CLI.** The hosted server's registry as commands and subcommands, JSON
  out, the AFD CLI's exit codes, the workspace doctor, `app new` and `app
  check`.
- **Telemetry.** AFD telemetry with the actor's kind only; usage events for
  metering, if ever, are a separate stream in the journal.

A person's session end to end, with the copilot beside them:

```mermaid
sequenceDiagram
    participant U as Person
    participant L as Loam chrome
    participant K as Kernel
    participant A as Active app
    participant M as Copilot
    U->>L: sign in
    L->>K: auth-sign-in through the adapter
    K-->>L: session, actor, persona defaults, landing scope
    U->>L: pick project Atlas, open the notes app
    L->>K: scope-set, app-open
    K->>A: mount with scope and grants
    U->>M: "summarize what changed in Atlas this week"
    M->>K: afd-context-enter notes, event-list since the cursor, notes-list
    K-->>M: events and results, filtered by scope
    M-->>U: summary with sources and a toast through toast-show
    U->>L: switch to the health app
    K->>K: park notes' sidebar and panel, dismiss its toast, clear the inspector
    Note over U,M: Nothing of notes remains on screen, and its state returns when it is reopened
```

## 6. Built on AFD

| Loam needs | AFD mechanism | State on 2026-11-01 |
| --- | --- | --- |
| Command identity | `domain-action` names; `defineCommand` warns on a bad name | The warning exists; the refusal is Loam's kernel |
| Results, reasoning, degradation, undo | `CommandResult`: `reasoning`, `warnings`, `confidence`, `undoCommand`, `undoArgs` | Exists |
| Per-interface exposure | `expose`: palette, agent, MCP, CLI | Exists; the `apps` flag is D30, a new AFD feature |
| Caller identity | `actor` with `onBehalfOf`; `credentials` | `actor` exists; `credentials` proposed in MCP Authorization |
| Context fields for scope and persona | `CommandContext`'s index signature, typed by module augmentation as `afd-auth` does or by an extending interface as Lushly does | Exists |
| Human confirmation | `confirmPrompt` under `enforce` or `require-human` | Exists |
| Approval of consequential commands | Approval policies and tokens | Exists in TypeScript |
| Layout state | `view-state-get`, `view-state-set`, `view-state-list` on `ViewStateRegistry` | Exists |
| Store adapter shape | `@lushly-dev/local-db` `DataAdapter` | Exists |
| Sign-in and sessions | `@lushly-dev/afd-auth`: adapter, middleware, multi-tab sync, Better Auth and Convex adapters, auth commands | Exists |
| Rendering results generically | `@lushly-dev/afd-adapters` | Exists; the console extends it with forms from input schemas |
| Record of calls and replay | Journal with `seq`, actor, context digest, clock and random tape, replay | Exists; since #528 an entry keeps context fields declared `journal: true`, so scope, the calling app, session and turn can be recorded |
| Composition | `afd-batch`, `afd-pipe`, pipeline variables | Exists |
| Discovery for the agent | Bootstrap commands; lazy meta-tools; AFD contexts as explicit per-request input | Exists in the MCP server and, since #527 part 3, in the direct registry |
| Plugin contract | Plugin Discovery: protocol version, conflict policy, command origin, diagnostics | Proposed; shared with Umbel |
| Grants and effects | Botcore command policy: declared effects and capabilities | Exists in Botcore |
| App check | Surface validation, including `afd validate --surface` against a server | Exists |
| Test kit | Scenario runner in `@lushly-dev/afd-testing`; journal replay; Specimen for the chrome's geometry and ARIA | Exists |
| In-process registry | `DirectClient` and `createDirectRegistry` | Exists; `@lushly-dev/afd-server/direct` is browser-safe with the journal, replay and WebCrypto approvals since #527 |
| Copilot confirmations and approvals | `confirmPrompt` and approval tokens, mapped to the runtime's interrupts | Exists; the mapping is Loam's |
| Agents, delegations, runs and sessions as records | Agent Engine proposal | Proposed: it defines runs, events, schedules and a control lifecycle but not these records, and leaves its first host open; Loam proposes the records and offers itself as a host |
| Document undo | `undoCommand`, `undoArgs` and the journal | Exists |
| Hosted MCP | `createMcpHandler` on the official TypeScript SDK; 2026-07-28 served dual-era; a Node `(req, res)` handler | Exists |
| Hosted authorization | The token-verification layer, `scopes`, `credentials` | Proposed in MCP Authorization |
| Agent UI | Serving `ui://` resources from AFD servers | Specified in `spec/mcp-resources.md` (#588); Rust done (#608); TypeScript in progress |
| Chrome observation | Specimen | Exists, quarantined |
| Tokens and components | Violet and FAST-AF foundations | Exist, quarantined |

### Libraries and infrastructure

| Need | Choice, as of 2026-10-31 | Why | Constraint |
| --- | --- | --- | --- |
| Commands, registry, exposure, contexts, journal, confirmations, approvals | `@lushly-dev/afd-core` and `@lushly-dev/afd-server`: `createDirectRegistry` in the browser and the desktop webview, `createMcpHandler` hosted | One contract across surfaces; most of what the kernel needs exists in TypeScript, and the gaps are the AFD prerequisites | The server package's root entry is Node-only; the browser and the webview import `@lushly-dev/afd-server/direct`; Node 26 on the hosted server |
| Layout state | `@lushly-dev/afd-view-state` | The contract and the implementation | |
| Identity | `@lushly-dev/afd-auth` with Better Auth | Exists | |
| Stores | Store interfaces over IndexedDB in the browser, a SQLite file the Rust host owns on the desktop, SQLite or Postgres hosted; `@lushly-dev/local-db` as the adapter shape | Offline in the browser; one interface set | Chosen in phase 0, including whether the desktop adds SQLite through a Tauri plugin. Decided 2026-11-21 (D160): the desktop's store becomes a SQLite file the Rust host owns ([#1928](https://github.com/lushly-dev/afd/issues/1928)); built in phase 6's steps 11d and 11e, which move a profile's IndexedDB into it ([the guide](guides/desktop-store.md)) |
| Hosted server | `@lushly-dev/loam-host`: one Node 26 process on Hono 4.13 and `@hono/node-server` 2.1, serving the SPA, MCP through AFD's `createMcpHandler` mounted by the Node adapter, REST, the auth layer and the copilot runtime; its store on SQLite through `local-db`'s `SqliteAdapter` (D101, D102) | The owner's other applications already use Hono; mounting AFD's handler keeps its Host and Origin checks, contexts, confirmations and approval relay, which the SDK's own Hono package would bypass (D36) | The fetch-style AFD handler is not needed (D101); revisited if libraries extracted from Lushly assume another host |
| Desktop | Tauri 2, pinned at 2.12, with 3.0 in alpha and watched: Rust host process, TypeScript kernel in the webview, native plugins for menus, files, notifications, updates (D106) | Native integration and small installers without Rust for logic | Mobile is younger than desktop; responsive chrome first, Tauri mobile reserved (D33) |
| Measured accelerators | Rust compiled to WebAssembly through wasm-bindgen behind a TypeScript interface | Palette and reference index, journal replay and diff, content indexing, tree-sitter, when a measurement on a real workspace shows a need | Admitted only by the rule in D37; the TypeScript implementation ships first; `afd-loam` is reserved for such a unit |
| Chrome | `@lushly-dev/fast-element` 3 and `@lushly-dev/violet-elements` from `foundations/fast-af` | The platform's component runtime and set; scoped-registry aware | Both quarantined; nothing publishes from here yet |
| Tokens and the design foundation | Violet core and runtime, with Loam's semantic layer as a Violet theme | The platform's token engine | `violet-elements` keeps local theme registries today; phase 0 moves it onto Violet themes so one component set serves Loam, Lushly and others (D28) |
| Element isolation | Scoped custom element registries, native in Chromium 146, Safari 26 and Firefox 159, the browser floor for native apps; D34's polyfill only in the desktop app's webview, for WebKitGTK | Tag names never collide | Below the floor in a browser, a native app says why it cannot run (D174, amended) |
| Overlays | `<dialog>`, the popover attribute, `inert`, CSS anchor positioning | Top layer without z-index management; anchor positioning ships in Chromium 125, Firefox 147 and Safari 26 | A fallback only for older engines |
| Routing | Navigation API; view transitions where present. Five fixed path shapes need no URLPattern (D74) | Baseline since 2026-01; same-document transitions in all engines | Cross-document transitions not in Firefox |
| Palette index | A small in-kernel fuzzy index over commands and resources | Deterministic, no model | A WebAssembly module if measured |
| Copilot runtime | TanStack AI 1.0 behind the runtime adapter (D27) | Stable core: 23 provider adapters plus an OpenAI-compatible one, a headless client for any framework or none, isomorphic tools, subagents with typed input and limits, `decide()`, approvals as interrupts, the AG-UI stream; MIT | Released 2026-10-23; durable sessions and budgeted parallel agents are in the experimental harness, which Loam does not use; web components verified by the phase 5 spike |
| Copilot stream | AG-UI events | TanStack AI emits them natively and a dozen agent frameworks integrate, so another runtime can attach | No version or license stated on its introduction page |
| Schemas | JSON Schema 2020-12 through Zod | Matches the MCP revision | |
| Chrome observation | Specimen for geometry, styles and ARIA; axe in the Chromium suite in light, dark and high contrast | The bench and the checks for the kit and the checklist | Specimen is quarantined and does not run axe yet |
| Observability | OpenTelemetry GenAI conventions for agent turns; trace context in `_meta` | Debuggable beside harness traces | Conventions in development |

Deliberately absent from the kernel: any language-model client, any cloud
vendor SDK, any DOM dependency, in-memory sessions on the hosted server. The
model client lives only in the copilot runtime, behind its adapter.

## 7. Data and scope

The scope model and what each level owns:

```mermaid
flowchart TD
    O["Organization<br/>from the auth provider"] --> W["Workspace<br/>apps enabled, members, settings, experiments"]
    W --> P1["Project Atlas<br/>members, status, settings"]
    W --> P2["Project Beacon"]
    W --> WR["Workspace-scoped resources<br/>made by workspace apps and dual-scope apps"]
    P1 --> R1["Project-scoped resources<br/>made by project apps and dual-scope apps"]
    P2 --> R2["Project-scoped resources"]
    P1 --> D1["Documents in Atlas<br/>by type, with references"]
    W --> WD["Workspace documents"]
    P1 --> S1["project-summary from each app"]
    U["Person<br/>account, personas, sessions"] -->|member| W
    U -->|member| P1
```

- **Workspace.** Bound to an organization from the auth provider when one
  exists, otherwise personal. Holds the enabled app list, members, settings
  and experiments at workspace scope, and the projects.
- **Project.** A shell resource with id, slug, name, icon, status (active or
  archived), members, timestamps and settings at project scope. Apps attach
  resources by project id through the `store` grant; the shell never reads
  those resources, only the `project-summary` each app returns.
- **Resources.** Belong to exactly one scope. A dual-scope app keeps
  workspace resources and project resources apart; moving one is an app
  command with undo.
- **Documents.** A document belongs to exactly one scope like any resource;
  its record is the shell's, its content the type's under `store`; the
  references index is per workspace and never crosses workspaces; trash
  keeps a document restorable for a period the workspace sets.
- **Membership.** Project membership inherits from the workspace unless the
  project restricts it. The active project narrows what a member sees and
  may change, never widens it; a mutation naming a resource in another
  project is refused after the access decision, with a suggestion naming the
  right project.
- **URL scheme.** `/<workspace>/<app>/<route>` for workspace scope and
  `/<workspace>/p/<project>/<app>/<route>` for project scope; shell sections
  under `/<workspace>/~/<section>`; deep links are resource links. Each is
  relative to a deployment's `base_path`, and a workspace may not be a name a
  deployment's own files use (D74).
- **Persistence.** Projects, documents, settings, experiments,
  notifications, runs, tasks (`task` table: MCP Tasks records with 24-hour
  retention; upstream ids stay in the store and never enter results or the
  journal), view-state and the journal go through store
  interfaces with a reference backend and a conformance suite; the browser
  backs them with IndexedDB, the desktop with a SQLite file the Rust host owns
  (D160, phase 6's 10.5: a new profile from step 11d, and from step 11e a
  profile still in the webview's IndexedDB moves at its next start, checked
  before the old store is dropped), the hosted server with SQLite or
  Postgres. App resources use the `store` grant over the same interfaces.
- **Every record carries** its scope, the actor that wrote it, timestamps
  and, for app resources, the app id; the kernel refuses a write without
  them.

## 8. Cross-cutting rules

- **Building inside the shell.** The builder agent's capability is the
  registry and the grants, never a terminal; every build step is a
  journaled command under the autonomy policy; the builder agent is the
  copilot's `builder` profile (D195); drafts and every app from the workspace
  store run as worker apps (D190), and promotion to native or to a frame is
  export, review and a deployment entry (D197); team publication needs an
  owner's approval; a published artifact is versioned and revocable.
- **Where `provider` mode is enforced** (the [phase 3 specification](phases/3-identity/spec.md)'s
  2.5): the provider, the hosted server's MCP handler and its kernel, and the mount relay hold the
  authoritative records and refuse a call. A browser kernel's checks are right answers for honest people
  and separation between people sharing a profile, never a boundary against the person holding it.
- **Security.** Apps run under grants; no token forwarding to apps, sandboxed
  views or mounted servers; a sandboxed view gets only the data pushed to it
  and calls tools only through the registry under its grants; tool results
  and content from mounted servers are labeled untrusted; every agent
  action follows the autonomy policy (D41); audit records both the agent and
  the person on whose behalf it acted. Over MCP, approval evidence comes
  from trusted shell code, never from tool arguments.
- **Isolation.** Each app renders under its scoped registry and a root that
  resets inherited styles; tokens pass as custom properties. An overlay
  belongs to its owner. The `calls` grant is the only supported path between
  apps. Isolation is enforced for sandboxed views, worker apps and mounted
  apps; a worker app's code runs in a dedicated worker with no DOM and reaches
  the page only through the renderer frame's allow-list (D190, D191). Native
  apps share the shell's page, desktop IPC commands (`mount_*`, `model_*`,
  `inbound_reply`, and under D165 `setup_open`), and `loam:*` DOM events while
  staying excluded from `host-setup` (D165) and raw secrets, so they are
  trusted code and the rest of this bullet is a contract for them rather than a
  boundary (D54); `app check` and `host-setup` consent say "trusted, not
  sandboxed", and untrusted apps ship as views.
- **Accessibility.** Every part and overlay carries its role and name; focus
  order follows the parts model; modals trap and return focus; every command
  in the palette is reachable from the keyboard; the chrome passes axe WCAG
  2.2 AA checks in light, dark and high contrast in its Chromium suite, as
  the Health dashboard does in light and dark, and Specimen captures its
  geometry and ARIA snapshots.
- **Determinism and replay.** Every command journaled; layout and scope
  changes are commands; apps read time and randomness from the command
  context; a journal replays against a seeded store to reproduce a session.
  Calls to mounted servers are recorded but cannot be replayed, and are
  marked so.
- **Compatibility.** The hosted server serves MCP 2026-07-28 and, through
  the SDK, 2025-11-25 and earlier. The browser targets current Chromium,
  Safari and Firefox. Native apps need scoped registries, so their browser
  floor is Chromium 146, Firefox 159 and Safari 26, with nothing polyfilled;
  the desktop app keeps the polyfill for WebKitGTK (D174, amended). An
  anchor-positioning fallback for older engines is retired by the watchlist.
- **Versioning.** The manifest protocol version, the surface catalog, the
  SDK, the kernel interface, the store interfaces and the event shape are
  versioned under `endpoints/loam/`, independently of AFD's contract version;
  the shell refuses what it cannot serve and names the upgrade.
- **Repository placement.** Loam lives in `endpoints/loam/`, following
  Botcore's layout: the kernel, the hosted server, the desktop app, the
  chrome, the SDK, the kit and the first-party apps are endpoint units beside
  these documents. A layout engine or overlay manager with no AFD dependency,
  if one emerges, goes under `foundations/`. Loam's units are endpoint
  units by path, as Botcore's and Health's are; `architecture.json` lists
  foundation families only, so nothing is added there, while
  `pnpm-workspace.yaml` gains the globs `endpoints/loam/packages/*` and
  `endpoints/loam/apps/*` and
  the release inventory gains the units when the first manifest lands.
  Every unit starts quarantined under the
  [platform migration](../../../docs/features/complete/platform-monorepo/)
  rules. Generic features land in AFD first; section 9 lists them.
  Authoring skills are declared in `skills/exports.json`.
- **Decisions.** Architecture decisions are dated entries in the
  [decision log](decisions.md); a phase specification cites the entries it
  depends on.

## 9. Phases

Each phase has one owning agent. Before implementation, the agent writes the
phase specification at `endpoints/loam/docs/phases/<n>-<slug>/spec.md`;
phase 2's two are `2-scope-projects` and `2-documents`, and the
collaboration service's is `phases/collaboration/spec.md`. It
opens with the status block from [STATUS.md](STATUS.md), cites the
principles and decisions it serves, refreshes the [trajectory](trajectory.md)
rows it depends on, and is approved by the owner by pull request. A phase may
amend this document by pull request; it may not silently diverge from it.
Order and parallelism:

```mermaid
flowchart LR
    PR["AFD prerequisites"] --> P0
    P0["0 Kernel, chrome, design foundation"] --> P1["1 App contract"]
    P1 --> P2["2 Scope, projects, documents"]
    P1 --> P3["3 Identity"]
    P1 --> P6["6 Hosts and distribution"]
    P6 -. hosted lane .-> P3
    P6 -. hosted lane .-> P5
    P2 --> P4["4 Settings, experiments, notifications, overlays"]
    P2 & P3 --> P5["5 Bus, copilot, mounted servers"]
    P4 & P5 & P6 --> P7["7 Builder"] --> P8["8 Guides and the first consumer"]
    P5 -. then .-> F["Further first-party apps<br/>specimen, umbel"]
    P2 & P6 -. then .-> C["Collaboration service<br/>sync, presence, sharing, threads"]
```

| Phase | Goal | Exit criterion | The specification must settle |
| --- | --- | --- | --- |
| 0. Kernel, chrome and design foundation | The empty shell in the browser: every part with its responsive rules (D33), the palette, view-state and layout commands, the journal, sign-in through the Mock adapter; the design foundation: Loam's semantic token layer on Violet in light, dark and high contrast, the shared FAST-AF components fed by Violet themes in place of their local registries (D28, D50), the design document and its authoring skill, the kit's first components under the checklist | With no app installed, every layout change is a journaled command; a replayed journal reproduces the layout; the chrome references semantic tokens only, verified by a lint; Specimen captures the chrome and axe passes in light, dark and high contrast in its Chromium suite; a narrow viewport shows the bottom tab bar and the drawer | Parts model, constraints and responsive rules; kernel interface version 0; store interface version 0 and the desktop backend; the token layer's names and the components' token mapping, each edit to the imported components recorded in `foundations/fast-af/provenance/adaptations.json`; the packages' workspace glob, CI workflow and inventory entries; the bundle budget; the accelerator admission rule's operations and budgets (D37) |
| 1. App contract | Manifest, the surface catalog, grants, the three loader kinds, scoped registries, compositions, the minimal console (command list, forms from input schemas, results through the adapters) as the mounted kind's renderer and every new app's first UI (D48), `app new`, `app check`, the test kit, the hello app | hello loads native, as a sandboxed view and mounted; a second app lands with no shell change; a toast and a modal opened in hello leave nothing on screen after a switch; a manifest that declares an unknown surface is refused with a suggestion | Manifest format and its relation to Umbel's; surface schemas; mount contract; composition library version 1; the MCP Apps host profile; the console's minimal rendering rules; conflict policy |
| 2. Scope, projects and documents | Workspace and project scope, the project store, the projects section, rail bands, the URL scheme, scope on every command, `project-summary`; the document type registry, the instance store, the editor area, New, the documents section, references and the `notes` type | Two projects, a project-scoped app, a workspace-only app and a dual-scope app behave as the proposal describes; a cross-project mutation is refused after the access decision; the scope travels in `_meta` over MCP, through a test-only handler until the hosted lane; two `notes` documents open side by side, link to each other, show backlinks and restore after reload; a second document type lands with no shell change | The scope field Loam adds to the command context (D31) and its `_meta` key over MCP; the rail rule (D29); project record; membership inheritance; URL scheme; the store grant's scoping; the document record with its collaboration binding (D46), editor contract and reference index, in their own specification beside scope and projects (D35) |
| 3. Identity | Better Auth adapter in production, the account section, persona, sessions, memberships, agent member identities with human sponsors (D40), the workspace bound to an organization, the hosted token layer on the hosted lane of phase 6 | A person signs in with a passkey, switches persona and sees emphasis change with no change in what they may do; a revoked session signs out every tab; an agent member installed by an owner appears with its sponsor and cannot sign in; the hosted server refuses a token for the wrong audience; the local criterion through a test-only auth host and handler, the hosted criterion on phase 6's development profile (D84) | Account record; persona record; agent member record and sponsor rules; Loam's context fields; organization-to-workspace binding; hosted principal mapping |
| 4. Settings, experiments, notifications, overlays | Settings sections with schemas at three scopes, the autonomy section (D41), experiments with a lifecycle, the inbox, the overlay manager complete | An app's setting is searchable from the palette and scoped per project; an autonomy level set on a project is inherited by its apps and overridden for one command; an experiment gates a surface until a person opts in and a workspace owner can enable it for all; every overlay kind follows the policy table under test; the exit is local, and waits on phase 3's local exit and nothing of phase 6 (D126) | Settings storage and precedence; the autonomy policy record and inheritance; experiment states and audiences; inbox record; overlay manager state machine |
| 5. Bus, copilot and mounted servers | In three milestones (D141): **A**, the desktop copilot, which needs nothing hosted; **B**, the rest of the local criterion; **C**, the hosted criterion, after M1 and phase 3's step 10. `calls` grants, `shell-open`, `event-list`; the copilot panel with agent records, delegations, sessions and the runtime adapter (D24, D27); run records (D42); agent members taking delegated work with guidance (D40); autonomy enforcement and approval-health metrics (D41); agent packs (D44); MCP-exposed commands projected as WebMCP tools (D39); shell commands over MCP on the hosted lane of phase 6; the console complete; Violet through the console and Health as a native app | The copilot drives the shell, an app and a document through commands alone; a specialist contributed by an app takes a delegation under a budget; a provider is swapped by configuration; every approval shows its resolved action and its rate is reported; a call from one app to another is refused without a grant and journaled with it; Violet appears through the console with no Loam code of its own and Health as a native app built from the existing dashboard; a role plugin directory loads as an agent pack | The `apps` exposure flag landed in AFD (D30); event shape; the resource-link form, extending phase 2's `ResourceLinkV1` (D81); agent, delegation, run and session record shapes, proposed to the Agent Engine; the runtime adapter interface, starting with the TanStack AI spike (D27); where model keys live per host; console rendering rules; the WebMCP projection's feature detection |
| 6. Hosts and distribution | The hosted lane: one Node process on Hono serving the SPA, MCP through AFD's `createMcpHandler`, REST, the auth layer and the copilot runtime, reaching a development profile before phases 3 and 5 need it; the desktop lane: Tauri with native integrations; then static deployment, installers, an image, a registry entry and a server card. Four milestones (D100): M1, the development profile, meets phase 3's 10.2 minimum (a Better Auth provider from `createLoamAuthOptions`, the server kernel over `createServerKernel`, a store authoritative for the trust records, and a mount relay that enforces) and unblocks phase 3's hosted criterion and phase 5; M2, the production profile, the collaboration service; M3, the desktop lane, and M4, distribution, gate nothing before phase 7 | The same build runs in the browser, on the desktop and hosted; the hosted server serves the shell's exposed commands over MCP 2026-07-28 and the copilot from one process. The exit waits for phase 5's copilot runtime, served from the same process (D100) | The Hono host and the Node adapter mount (D36); Tauri native integrations and updates; hosted profile; artifact set; the server card and catalog entry, as Umbel plans them |
| 7. Builder | In three milestones (D198): **A**, the local builder; **B**, team publication on the hosted lane; **C**, the document type kit, automations and affordance tests. App from New, the console as the first stage, the builder agent with the SDK and design skills, `app-check` in the shell, preview as a worker app, the publish lifecycle with versions, changelogs and owner approval, the usage view (`app-usage-get`), export to a package, the document type kit, app-declared triggers and actions, affordance tests | A person with no repository describes an app to the copilot; the agent builds a draft that passes `app-check` and runs sandboxed on the console; an owner approves it for the team and a second person installs it; `app-export` yields a package the repository workflow accepts; an affordance test grades the app's commands | The artifact record and states; the worker app, the renderer frame and the kit it draws from; the builder agent's tools and skills; the publish approval policy; promotion to native by export, review and a deployment entry; the document type kit's editors; the triggers and actions contract; the affordance test harness |
| 8. Guides and the first consumer | Authoring skills and guides; the local, individual Loam on the desktop as the first consumer, the hosted collaboration Loam following when it starts (D128, D133; until 2026-11-16, the Lushly support application) | A newcomer builds and loads an app from the guide alone and from the builder alone; the local Loam runs with its own apps, mail first (D135), and no change to Loam | Guide structure; which skills the shell emits; the generic needs the first consumer surfaced, recorded in the status |

Sequencing: phases 0 and 1 are the core and come first. Scope and identity
proceed in parallel after the contract. Phase 6 has two lanes that start
after phase 1: the hosted lane must reach its development profile before
phase 3's hosted criterion and phase 5's MCP criterion, while the desktop
lane and distribution gate nothing before phase 7. Phase 5 is split so its
local parts wait on no hosted work (D129, D141): milestone A, the desktop
copilot, and milestone B run before M1; only milestone C, the hosted
criterion, needs it, and phase 7 waits for all three. `notes` is phase 2's
reference document type; Violet and Health are part of phase 5's exit;
Specimen attaches after phase 5 and the Umbel app after Umbel's phase 2;
phase 1 proves the mounted-server app kind against a real Umbel instance (D57),
through a test-only relay until the hosted lane serves that route (D64).
A2UI rendered from the kit (D43) follows the MCP Apps view, in phase 5 or
later. The collaboration service, sync, presence, sharing and threads for
every document type and run, has its own specification after phase 2 and
phase 6's M2, the production profile (D46, D100); the binding it needs is on the document record from phase 2, and
runs adopt it when their records land in phase 5.

### AFD prerequisites

| Prerequisite | Needed by | Tracked in |
| --- | --- | --- |
| A browser-safe entry for `createDirectRegistry`, the journal and the approval middleware, with WebCrypto in place of `node:crypto` | Phase 0 | [Browser-safe direct registry](../../../docs/features/complete/browser-direct-registry/proposal.md), parts 1 and 2; [#527](https://github.com/lushly-dev/afd/issues/527) |
| Command names refused at registration when they break `domain-action` | Phase 0 | Loam's kernel refuses them itself; AFD's Rust registry already refuses them, while the TypeScript `defineCommand` only warns, so matching TypeScript is an optional AFD change |
| A shared plugin manifest schema reconciled with Umbel and Plugin Discovery, UI contributions as an addition | Phase 1 | New AFD feature proposal, spec first; Umbel's open decision O3 |
| Serving MCP resources and `ui://` resources from AFD servers, reconciled with Umbel's resources prerequisite | Phase 1 for the sandboxed view | [MCP resources and skills](../../../docs/features/complete/mcp-resources-skills/mcp-resources-skills.proposal.md), shared with Umbel: specified 2026-11-01 in [`spec/mcp-resources.md`](../../../spec/mcp-resources.md), including MCP Apps' `_meta.ui.resourceUri` on tools and `_meta.ui` on `ui://` contents; the TypeScript step is done 2026-11-01 (`resources`, `skills` and `defineCommand({ toolMeta })` in `@lushly-dev/afd-server`, [#615](https://github.com/lushly-dev/afd/pull/615)); not in the in-process registry, which has no resources |
| The MCP server forwarding a declared `_meta` key into the command context, as it already reads its own `dev.afd/context` key | Phase 2 | [Declared context fields](../../../docs/features/complete/declared-context-fields/proposal.md); [#528](https://github.com/lushly-dev/afd/issues/528); the fallback is scope as command input |
| Journal entries that keep declared context fields, so scope, the calling app, session and turn survive into the journal and replay | Phase 2 for scope, phase 5 for the rest | [Declared context fields](../../../docs/features/complete/declared-context-fields/proposal.md); [#528](https://github.com/lushly-dev/afd/issues/528) |
| The TypeScript token-verification layer, `scopes` and `credentials` for `createMcpHandler` | Phase 3, hosted | MCP Authorization proposal |
| A lean path in `/define` and `/direct`, `defineCommandWithSchema`, with no run-time classic Zod or `toJSONSchema` (D70, #658); `ViewStateRegistry.hydrateOne` | Phase 2 | [Phase 2 specification](phases/2-scope-projects/spec.md#16-implementation-plan), steps 0a and 0b |
| AFD contexts and the lazy strategy in the direct registry, not only the MCP server | Phase 5 | [Browser-safe direct registry](../../../docs/features/complete/browser-direct-registry/proposal.md), part 3; [#527](https://github.com/lushly-dev/afd/issues/527) |
| An `apps` exposure flag, specified for every language | Phase 5 | D30; new AFD feature proposal |
| Agent, delegation, run and session record shapes, proposed to the Agent Engine proposal | Phase 5 | Agent Engine proposal |
| `SqliteAdapter` at `@lushly-dev/local-db/sqlite`, on `node:sqlite` | Phase 6, step 0a | [Phase 6 specification](phases/6-hosts/spec.md#4-the-servers-store-and-journal-d102), D102 |
| A fetch-style `createMcpHandler` on web-standard Request and Response | Phase 6, optional and unused | Not needed: Hono mounts the Node handler (D36, D101) |
| A CRDT library behind the document store interface, Yjs first for its deployment base with Automerge's Rust core considered | Collaboration specification | D46; watchlist W28 |

The shared components' move onto Violet themes (D28) is a phase 0
deliverable, not a prerequisite: the workspace already consumes
`foundations/fast-af` units, as the Health dashboard does.

Progress is recorded in [STATUS.md](STATUS.md), not inferred from the
codebase. A session that changes Loam updates the status before it ends.

## 10. Open decisions

No decision is open on 2026-10-31. The
[decision log](decisions.md#open-decisions) keeps the closed questions O1
to O17 with the decisions that closed them; a new open decision is numbered
there and moves into the log, dated, when it closes.

## 11. Trajectory watch

The movements this design anticipates, what is reserved for each, the dated
watchlist and what is deliberately not chased are in the
[trajectory watch](trajectory.md), and the AI-first shells and platforms of
2026 with their gaps are in the [landscape](landscape.md). A phase's owning
agent refreshes the rows it depends on before writing its specification, and
records any change this document needs as an amendment.

## 12. Glossary

| Term | Meaning |
| --- | --- |
| App | A plugin with a user interface: the unit that lands in the shell. Umbel calls the same unit, without UI, a plugin |
| Command | AFD's unit of capability, exposed to every interface from one registry |
| Interface | Who is calling, in AFD's `expose` sense: palette, agent, MCP, CLI, and the `apps` flag Loam proposes (D30) |
| Surface | A shell-owned region or section an app subscribes to through its manifest; the catalog is in section 4. Umbel uses the word for a transport |
| Part | A region of the layout engine's grid: title bar, rail, sidebar, main, inspector, panel, status bar |
| Section | A shell-owned area that aggregates across apps: projects, documents, runs, the builder, settings, experiments, account, notifications, the copilot |
| Composition | A named UX shape an app opts into: list and detail, split, board, document, dashboard, wizard, console |
| Layout preset | An app's declaration of the parts it uses and their defaults |
| Scope | The context a command runs in: a workspace, optionally narrowed to a project |
| Workspace | The top level of scope, bound to an organization when one exists |
| Project | A shell resource inside a workspace that groups resources apps make |
| Document | A shell resource with one model and any number of editors, in exactly one scope |
| Document type | A contribution that gives documents of that type a schema, an editor and instance commands |
| Editor area | The main part when documents are open: tabs, splits, pinned and preview editors |
| Editor | One view of a document's model, rendered by the type's plugin inside the shell's frame |
| New | The shell-owned menu of document types and creators the active scope allows |
| Menu place | A shell-owned menu an app may add entries to through `ui.menus` (D245–D246); version 1 has `document`, shared by the documents-tree row and editor-tab menus; an app's entries go when it is disabled or not discovered |
| Reference, embed | A recorded resource link between documents, and a read-only rendering of one document inside another |
| Collaboration service | The shell's sync, presence, sharing and threads for every document type and run, bound by a declared contract |
| Binding | A document type's declaration of its model, selection model, locator form and conflict semantics for collaboration |
| Presence | The ephemeral record of who is in a document or run, with selections in the type's selection model |
| Share link generation | The version of a share link; revoking it ends every session bound to it |
| Thread | A comment thread anchored to a locator in a document or to a run |
| Resource link | A link naming an app, a resource and a scope; navigation, never execution |
| Overlay | A toast, popover, dialog, modal, prompt or global overlay, owned by the shell or an app session |
| Owner | The shell or the app session that opened an overlay or holds a parked surface |
| Experiment | A flag with a lifecycle a person opts into; a workspace owner may enable it for all |
| Setting level | Where a setting's value is set: `person` ("You, everywhere"), `project` or `workspace`; a key resolves person, project, workspace, then its default (phase 4's 3.3, D116) |
| Shared value | A setting's value at `workspace` or `project` level, which every member reads |
| Autonomy mode | `suggest`, `ask` or `act` (D41), set at workspace or project level and narrowed to an app or a command; a project's is bounded by its ceiling (phase 4's 4.2, D118) |
| Stage | An experiment's lifecycle stage, its author's: hidden, visible, graduated or removed; its state is the stage plus its enablement (phase 4's 5.1) |
| Enablement | Whether an experiment is on, for one person or for the workspace (phase 4's 5.2) |
| Gate | `requires_experiment`: the gated app, surface or section is present only while its experiment is on for the person (phase 4's 5.3) |
| Inbox | The shell's notifications section, per person, filtered by scope (phase 4's section 10, D120) |
| Overlay slot | The one place a modal or a prompt occupies, shell-wide (phase 4's 6.1) |
| Human gesture | A call through the chrome or the palette with no `caller`, whose actor is not an agent, signed out in `local` mode included; the only answer that confirms (phase 4's R7, D121) |
| Confirmation | A request the kernel raises to run one command with one input, which only a human gesture confirms; one an agent or a background app raised waits in the inbox, pending (phase 4's 7.2, D122) |
| Persona | A person's presentation, defaults and emphasis in the shell; a lens, never a grant |
| Account | The person's identity record: profile, credentials, sessions, memberships |
| Actor | AFD's principal on every command: human, agent, service, script or test, with `onBehalfOf` |
| Grant | A host service an app declared and the shell allowed |
| Kit | The shell's own components, built on the FAST-AF component set |
| Design foundation | Loam's semantic token layer as a Violet theme, its themes, the shared components fed by Violet, the design document, its authoring skill and the component checklist |
| Kernel | The TypeScript package that owns shell state, policy and persistence in every host |
| SDK | The TypeScript contract app authors build against |
| Console | The first-party app that renders any mounted AFD server, and every new app's first stage |
| Builder | The shell section where an app is created, built by the copilot, checked, previewed, published and exported |
| App artifact | A draft or published app stored in the workspace with its manifest, files, check result, versions and approvals |
| Builder agent | The copilot's `builder` profile (D195), which builds apps through `app-*` commands with the SDK and design skills, never a terminal |
| Worker app | An app whose code runs in a dedicated worker and draws through the renderer frame; every app from the workspace store is one (D190) |
| Renderer frame | The first-party frame that draws a worker app's view from Loam's remote-DOM protocol and an allow-listed kit (D191) |
| Copilot | The shell's chat panel and its TypeScript runtime: agents, delegations, sessions, tools through the registry |
| Agent record | The shell's description of an agent: instructions, AFD contexts, skills, tools filter, model preference, owner, budgets |
| Delegation | A journaled command, `copilot-delegate`, that hands a turn to a named agent with typed input, a budget and a timeout; unrelated to AFD's handoff pattern for realtime sessions |
| Agent member | An agent admitted to the workspace with a human sponsor, scoped to projects, not a seat, unable to sign in or administer |
| Sponsor | The person accountable for an agent member and named in its `onBehalfOf` |
| Owner (workspace) | A workspace member whose role in the bound organization is `owner` or `admin` (D96); in `local` mode, every actor. Not an overlay's owner |
| Identity mode | A deployment's `local` (a personal store, every actor a member and an owner) or `provider` (Better Auth on the deployment's origin, bound to one organization) (D85) |
| Connected agent | An agent member that is an external MCP client, sponsored by the person who connected it (D98) |
| Enforcement point | A place that holds the authoritative record and refuses a call: the provider, the hosted server's kernel, the mount relay |
| Autonomy policy | Suggest, ask or act, inherited from workspace to project to app to command, with approvals of calls, plans or capabilities |
| Run | A unit of agent work with scope, isolation, plan, artifacts and status, shareable in a project |
| Automation | A trigger from an app's events or a schedule composed with actions from its commands |
| Agent pack | A directory of skills, connectors, commands and sub-agents in the Agent Skills or plugin-directory shape |
| WebMCP projection | Commands exposed to MCP registered as browser agent tools through `document.modelContext` |
| Runtime adapter | The interface behind which a model SDK does model calls, streaming, the tool loop and interrupts |
| Measured accelerator | A Rust WebAssembly module behind a TypeScript interface, added only when a measurement on a real workspace shows the need |
| Journal | AFD's append-only record of command calls, with replay |
| Events | The projection of mutation entries in the journal, read by cursor |
| AFD context | A named scope that changes which commands the agent sees, through `afd-context-*` |
| Command context | The per-call context AFD passes to a command: actor, trace, clock, random, and Loam's context fields with scope and persona |
| Extension | Only in MCP's sense: an optional protocol extension such as Apps or Tasks |
| Hosted server | `@lushly-dev/loam-host`: one Node process serving a deployment's shell, provider, MCP route, trust-record transport and mount relay (D101) |
| Server configuration | `loam.server.toml`: what only the hosted server reads, never served: its origin, listener, TLS, data directory, secrets, mail and single sign-on |
| Development profile | The hosted server on `https://localhost` with a generated certificate and a mail sink, started by one command |
| Trust-record command | A command whose records the hosted server holds authoritatively, run there from a browser in a hosted `provider` deployment (D103) |
| Milestone (phase) | A named exit point inside a phase that unblocks something on its own, such as phase 6's M1 to M4 (D100) |
| Shell skill | An internal collector classification for a skill shipped by Loam itself (e.g. `use-loam`), emitted on authenticated MCP endpoints beside installed apps' skills (phase 8 §2.2, D241; not a wire field in `spec/mcp-resources.md`) |
| App skill | An internal collector classification for a skill declared under `[[skills]]` in a deployer-installed app manifest (path `<plugin.id>/<skill-name>`), emitted by the shell (phase 8 §2.2, D241; not a wire field in `spec/mcp-resources.md`) |
| Guide | A page under `endpoints/loam/docs/guides/` whose runnable command blocks are executed by the guide-walk test (phase 8 §3, D242) |
| Newcomer trial | A scripted, read-only-bounded test in which two fresh agents build and load an app using only the guide (Trial A) or only a running Loam builder (Trial B), with no access to Loam's source code (phase 8 §6.2, D242) |
