# Hosted Violet: one token tree served to many repositories and to live themes

One Violet token tree, kept on a hosted instance, feeds many repositories at build time and live
themes in the browser, and each consumer reaches only its own part of the tree. This is the plan
for epic [#3629](https://github.com/lushly-dev/afd/issues/3629): what is already here, what its six
sub-issues cover, what they leave out, the order to do the work in, and the decisions that are the
owner's.

## Status

- **State:** proposed. Written 2026-11-30 against `main` at `fe586d3bc`. Nothing in it is built.
  [STATUS.md](STATUS.md) tracks progress.
- **Verified:** the claims in [What exists today](#2-what-exists-today) that carry no mark were
  read first-hand on 2026-11-30 at `fe586d3bc`. `npm view @lushly-dev/violet-cli dist-tags`
  was run the same day.
- **Not verified:**
  - The lines marked *surveyed* in section 2. Two reader agents read them the same day and cited
    each line; a sample was then checked first-hand, and the sample is what carries no mark.
  - The API application's source. It is in the private Violet repository and was not read. What
    this plan says about it comes from this repository's own references to it and from the
    public contract in `violet-core`.
  - Everything in [Direction](#5-direction). Nothing was built or run.
- **Jobs:** twenty, thirteen of them as scenario files in [`scenarios/`](scenarios/), against
  ten drafted commands and eight error codes (job 20, scenario `13` and `violet-tree-record`
  added on 2026-12-03 with phase E1). The scenario checks pass
  ([section 7](#7-what-writing-the-jobs-changed)), and readers who did not write them walked
  the paths twice ([section 8](#8-what-the-walks-changed)).
- **Next:** all six decisions in [section 11](#11-for-the-owner) are recorded in
  [STATUS.md](STATUS.md) (Decisions 1, 2 and 6 in [#3723](https://github.com/lushly-dev/afd/pull/3723);
  Decisions 3–5 in [#3724](https://github.com/lushly-dev/afd/pull/3724)). Phases A1
  ([#3630](https://github.com/lushly-dev/afd/issues/3630)), C1a
  ([#3717](https://github.com/lushly-dev/afd/issues/3717)) and F1
  ([#3634](https://github.com/lushly-dev/afd/issues/3634)) are unblocked.

| Field | Value |
| --- | --- |
| Epic | [#3629](https://github.com/lushly-dev/afd/issues/3629). Sub-issues: [#3630](https://github.com/lushly-dev/afd/issues/3630) (the applications), [#3631](https://github.com/lushly-dev/afd/issues/3631) (subtree keys), [#3632](https://github.com/lushly-dev/afd/issues/3632) (a proved deployment), [#3633](https://github.com/lushly-dev/afd/issues/3633) (review before a change applies), [#3634](https://github.com/lushly-dev/afd/issues/3634) (several `--from` directories), [#3714](https://github.com/lushly-dev/afd/issues/3714) (A2 e2e gate), [#3715](https://github.com/lushly-dev/afd/issues/3715) (A3 command route/CLI), [#3716](https://github.com/lushly-dev/afd/issues/3716) (B1 key store/list/revoke), [#3717](https://github.com/lushly-dev/afd/issues/3717) (C1a sync schedule/notes), [#3718](https://github.com/lushly-dev/afd/issues/3718) (C1b webhooks), [#3719](https://github.com/lushly-dev/afd/issues/3719) (C2 ETag revalidation). Detached 2026-12-01 (Decision 4): [#3635](https://github.com/lushly-dev/afd/issues/3635) (a print export) |
| Units likely touched | A new `endpoints/violet-service`; `foundations/violet/packages/core` and `packages/runtime`; `integrations/violet-afd`; `endpoints/violet-cli`; `.github/workflows/violet.yml`; `scripts/release/inventory.json`; `docs/operations/` |
| Related | [#1781](https://github.com/lushly-dev/afd/issues/1781) (commands on `defineCommand`), [#502](https://github.com/lushly-dev/afd/issues/502) (generated workflows proved in a consumer), [#463](https://github.com/lushly-dev/afd/issues/463) (the platform migration), [#3635](https://github.com/lushly-dev/afd/issues/3635) (print export, detached from #3629), lushly-dev/violet#140 (the evaluation of the applications), [Violet in Loam](../../complete/violet-app/STATUS.md) |

## 1. The outcome, by who is served

An agency keeps one tree: a shared `base`, and under it `client-a` and `client-b`, each with its
own brands and products. Three kinds of caller use it.

- **A repository at build time.** `client-a`'s web application runs the generated `tokens-sync`
  workflow, which fetches an export of its node and opens a pull request when the values change.
  Its key sits in a repository secret.
- **A page at run time.** A theme switcher loads a node with `violet-runtime` and switches to
  another without a deployment. Its key is in the page, where anyone can read it.
- **An author.** A person or an agent changes a token on `base`. Every descendant in both
  clients' branches takes the new value unless it overrides it.

The outcome has three parts. A deployer can run the instance from this repository's packages.
`client-a`'s keys cannot read, count or name anything in `client-b`'s branch, beyond the three
one-bit disclosures [section 10](#10-risks-and-open-points) accepts. A change to `base`
is seen, with its effect on every descendant, by someone other than its author before a consumer
receives it.

## 2. What exists today

### The contract and its two clients are here

| Piece | State | Where |
| --- | --- | --- |
| The hosted API's contract | An OpenAPI document for `/api/v1`: 16 paths, key auth in an `X-API-Key` header, a shared rate-limit response on every authenticated operation, `/api/v1/health` public | `foundations/violet/packages/core/src/openapi/index.ts` |
| The browser client | `violet-runtime` in HTTP mode requests `GET {apiUrl}/api/v1/nodes/{id}/tokens` and sends `X-API-Key` when a key is set. `switchNode` loads another node and drops a stale result | `foundations/violet/packages/runtime/src/client.ts:686-695` |
| The build-time client | `violet cicd setup --templates sync` writes `tokens-sync.yml`: `curl` to `/api/v1/export/$NODE_ID/$format` with `X-API-Key`, a commit to `violet/tokens-$NODE_ID`, a pull request. It needs the variable `VIOLET_API_URL` and the secret `VIOLET_API_KEY` with the `export:read` scope | `endpoints/violet-cli/src/cicd-templates.ts` (`syncWorkflow`) |
| Postgres and Neon storage | `violet-core` has both adapters. `violet.yml`'s `stores` job runs them on a `postgres:17` service, the Neon leg through an in-process proxy; "hosted Neon is not exercised" | `foundations/violet/packages/core/src/db/`, [the foundation's README](../../../../foundations/violet/README.md#gates) |
| Published packages | The five Violet packages are one admitted unit, `violet-npm`, on the `npm-prerelease` route. npm's `preview` tag is `0.3.0-preview.7`; `latest` is the `0.0.0-bootstrap.0` placeholder | `scripts/release/inventory.json`, `npm view` on 2026-11-30 |

### The service is not here

No code in this repository serves `/api/v1`. The OpenAPI module's header says the document is
"shared by the API (`packages/api`) and `violet api spec` so the two cannot drift", and
`packages/api` is the application the import left out: "The Violet API, web, Figma applications,
the test workspace and the patched FAST archives stay in the Violet repository until Phase 4"
([the foundation's README](../../../../foundations/violet/README.md)). The
[transition notes](../../complete/platform-monorepo/violet-transition.md) leave the
`violet-service` directory "for the Phase 4 API and web applications".

`endpoints/violet-server` is a different thing and cannot stand in for it:

- It serves `GET /api/health`, `GET /api/commands` and `POST /api/command`, and no `/api/v1`
  route.
- It opens an in-memory or a SQLite database (`api.ts:207`), never Postgres.
- Its auth is one shared secret, `VIOLET_API_TOKEN`. It has no keys and no scopes.

Two tests wait for the application: "upgrades a database made by the hosted migrations, rows and
all" in `foundations/violet/packages/core/src/db/audit-sequence.test.ts` and
`integrations/violet-afd/src/db/lens-follow-ups-upgrade.test.ts`. Each skips while
`packages/api/migrations` is absent.

### Keys

- `violet-afd` has two key commands, `violet-key-seed` and `violet-key-check`. Both are offline:
  "Neither command connects to a database" (`commands/apikeys/index.ts`). `violet-key-seed`
  returns a seed entry and SQL for someone to run.
- The scopes are the eight in `API_KEY_SCOPES` (`nodes:read`, `nodes:write`, `tokens:read`,
  `tokens:write`, `export:read`, `analyze:read`, `analyze:write`, `audit:read`) and the broad
  `read`, `write` and `*`.
- A key record has an id, a name, scopes and an optional rate limit. It has no field that ties it
  to a node. *Surveyed.*
- Nothing in this repository checks a scope. The `Database` interface in `violet-core` has no
  key methods; the `api_keys` table and the check on each route belong to the application.
  *Surveyed.*

### Parts a review step can be built from

- `violet-change-impact` takes a node and up to 50 changes (add, override, subtract, reset), applies
  them to a read-only overlay of the database, and returns what happens at every affected
  node: `changes`, `added`, `removed`, `shielded`, `unaffected` or `unresolved`, the rule
  violations introduced and resolved, and `apply`, "the commands that would apply the previewed
  changes, in order". It is `mutation: false`. The contract serves it as
  `POST /api/v1/analyze/impact`. It refuses a change that reaches more than 200 nodes
  (`MAX_MATRIX_NODES`): "Preview the change on a node lower in the hierarchy".
- `violet-audit-list` reads recorded events by node, with its descendants if asked, and by token, type,
  actor and time. *Surveyed.*
- `violet-export-tree` writes a tree as one file per node and lists what a round trip loses. It
  refuses a tree that holds a subtract, a reset or a copy: "A file holds adds and overrides
  only".
- `violet-import-tree` creates a tree from files, all or nothing, and refuses when any node it plans
  already exists: "Import into an empty database, or delete … first". It cannot update a tree.
- "Snapshots" (`violet-analyze-snapshot`) store the open rule issues of a tree at a time. They are not
  copies of the tree, and nothing restores one. *Surveyed.*
- AFD's approval holds (`approval` on a command, `createApprovalMiddleware`,
  `APPROVAL_REQUIRED` with a token the approver sends back) are in `packages/core` and
  `packages/server`. `violet-afd` uses none of it: it has its own `CommandDefinition` and
  registry, which [#1781](https://github.com/lushly-dev/afd/issues/1781) replaces. *Surveyed.*

## 3. What the sub-issues leave out

Reading the code for this plan found eight things no sub-issue names. The first five decide
whether the outcome in section 1 is reached; [section 6](#6-phases) gives each a place.

1. **An author has no path to a hosted tree.** The CLI opens SQLite, memory or files
   (`getDatabase` in `endpoints/violet-cli/src/cli.ts`) and has no option for Postgres or for an
   instance's address. The contract's writes are: create, update and delete a node, add a
   token, set the specimen map and store a rule snapshot. It has no route to override, subtract,
   reset or remove a token, to import a tree, or to manage keys. So step 2 of
   [#3632](https://github.com/lushly-dev/afd/issues/3632), "a tree imported with `violet-import-tree`",
   has no way to run against a deployment except a script that connects to the database itself,
   past every key.
2. **Keys cannot be listed or revoked by command.** A hosted tree with many consumers needs
   both, and a bound key ([#3631](https://github.com/lushly-dev/afd/issues/3631)) needs
   somewhere to keep its node.
3. **Nothing tells a consumer that the tree changed.** `tokens-sync.yml` runs on a manual
   dispatch and on `repository_dispatch` of type `violet_tokens_updated`. No code here sends
   that event. `WebhookDispatcher.dispatch` exists in `violet-afd` and no command calls it; only
   `violet-webhook-test` sends anything. The dispatcher's node filter is also not a test of descent:
   it matches an event whose node id is the filter or starts with the filter and a hyphen
   (`matchesNodeFilter`), so a change on `base` matches no filter for `client-a`. Whether the
   application sends either event is a question for lushly-dev/violet#140.
4. **A page cannot tell that its theme is out of date.** The runtime caches a node for
   `cacheTtl` seconds (3600 by default) and has no revalidation: no `ETag`, no polling, no
   event stream. *Surveyed.* A "live" theme is as old as its cache entry.
5. **The page's key.** The runtime's key is public by construction. The contract rate-limits
   every authenticated operation, but a key suited to a page (read-only, the resolved
   values of its node and the nodes under it, an allowed origin) is not defined. [#3631](https://github.com/lushly-dev/afd/issues/3631)
   lists it as an open question.
6. **The hosted formats are a subset.** `HOSTED_EXPORT_FORMATS` is json, css, scss, typescript,
   swift, kotlin and dart. Tailwind and Lua are exported by the CLI and not served.
7. **A build-time consumer already has a review step, and a page has none.** `tokens-sync.yml`
   opens a pull request in the consumer's repository, so a changed value is seen there before
   it ships. That narrows [#3633](https://github.com/lushly-dev/afd/issues/3633): what is
   missing is review at the source, where one person sees every descendant at once, and any
   review at all for pages.
8. **Three statements are out of date.** `CLI_NOT_PUBLISHED_NOTE` in `cicd-templates.ts` says
   the CLI "is not on npm yet". [#502](https://github.com/lushly-dev/afd/issues/502) says
   `npm view @lushly-dev/violet-cli` returns 404. The transition notes say "nothing was
   published". The previews were published on 2026-11-16
   ([handoff record](../../complete/platform-monorepo/violet-handoff.md)).

## 4. Jobs

A first list, for the owner to cut, add to and rank ([section 11](#11-for-the-owner)). A job with
a file name is written as a scenario in [`scenarios/`](scenarios/); the others cannot be, and
[section 9](#9-what-a-scenario-cannot-show) says why.

**The deployer**

1. When I want a hosted tree, I want to build and start the service from this repository
   against a Postgres database, so that I depend on no private source.
2. When I upgrade the service, I want my database brought up to date with it, so that an
   upgrade never needs hand-written SQL and cannot stop half way.
3. When I move a tree kept as files onto the instance, I want to load it in one step through the
   instance, so that I never hold the database's own credentials on a laptop.

**The person who gives out access**

4. When a client's team needs the tree, I want to make a key bound to that client's node, so
   that the team reaches its branch and nothing beside it. `01-bind-a-key-to-a-branch`
5. When a key leaks or a contract ends, I want to list keys, put a new one beside the old and
   revoke the old, so that access stops at once and I can see that it did.
   `02-list-and-revoke-keys`
6. When a page needs a theme, I want a key that reads the resolved values of its node and the
   nodes under it and nothing else, so that publishing it in the page gives away nothing more.
   `06-a-key-for-a-page`
7. When a client leaves, I want removing its branch to end every key bound inside it, so that
   no key outlives the branch it was made for. `12-offboard-a-client`

**The consumer**

8. When my node's resolved values change, I want my repository to receive a pull request without
   my asking, so that I learn of the change from the diff.
9. When a person switches theme on my page, I want the new node's values to load and apply, and
   to be current, so that the page shows what the tree holds now.

**The author and the reviewer**

10. When I change a shared node, I want to see the effect on every descendant before anything
   changes, so that I do not break a brand I was not looking at.
   `07-see-a-shared-change-first`
11. When a change to a shared node is proposed, I want it to wait until someone other than its
    author approves it, so that no consumer receives a change only its author looked at. `08-approve-a-shared-change`
12. When a proposed change to a shared node is wrong, I want to decline it with a reason, so
    that it can never be applied and its author learns why. `10-decline-a-proposal`
13. When a change turns out wrong after it applied, I want to put the node back as it was, so
    that consumers return to the earlier values on their next sync. `11-put-a-change-back`
20. When a hosted tree changes by command, I want its changes kept in a repository with what they
    did to each node, so that I can see afterwards who changed what and what each consumer
    received. Added on 2026-12-03 with phase E1. `13-keep-a-record-of-the-tree`

**What it must refuse, and stay quiet about**

14. When a key bound to one branch asks for a node in another, the answer is the same as for a
    node that does not exist, so that the shape of the tree does not leak.
    `03-another-branch-does-not-exist`
15. When a key bound to a branch lists, counts or searches, it gets only its own branch, so that
    a count does not reveal a sibling. `04-lists-stay-in-my-branch`
16. When a bound key reads its own node, inherited values resolve as for any caller, so that
    binding a key changes what it can address and never what its tokens are.
    `05-inherited-values-still-resolve`
17. When the tree has changed since a change was proposed, so that applying it would do
    something other than what the reviewer saw, I want the apply refused, so that nobody
    approves one effect and gets another. `09-refuse-a-stale-proposal`

**Beside the hosted tree**

18. When my project keeps its nodes as files and their parent comes from an installed package,
    I want my tree to build with the package's nodes as its parents, so that I do not copy the
    package's files into mine
    ([#3634](https://github.com/lushly-dev/afd/issues/3634)).
19. When a brand goes to print, I want an export with the print values the tree holds, so that
    print does not drift from the tree ([#3635](https://github.com/lushly-dev/afd/issues/3635)).

## 5. Direction

### 5.1 The service comes in as `endpoints/violet-service`

Import the API application with its migrations, under the platform migration's provenance rules
([gates.md](../../../../.claude/skills/prepare-pr/references/gates.md)), into the directory the
transition notes kept for it. It is the implementation of a contract that three things here
already target (the OpenAPI document, the runtime and the sync workflow), and two tests wait for
its migrations. Writing a second implementation from the contract would produce the same routes
with none of the application's history.

The import depends on the owner's licence decision, and on the secret and history audit
lushly-dev/violet#140 asks for, because this repository is public.

If the application stays private, the same phase is built here instead: `/api/v1` served from the
public contract, over `violet-core`'s Postgres adapter, with a key store. That is more work, and
is the fallback.

Three things are added to what comes in, each as its own change after the import:

- **A local end-to-end gate.** In `violet.yml`'s `stores` job, start the service on the
  `postgres:17` service, then run the real runtime client and the sync workflow's fetch against
  it. Today the runtime's tests stub `fetch`, and nothing runs the workflow's request at all.
  It is the check that catches a drift between the contract and its clients.
- **Authoring by command.** The service gains a command route for the whole `violet-afd`
  surface, as `endpoints/violet-server` already has in `POST /api/command`, under the same keys
  and scopes, so an author or an agent changes a hosted tree with
  the commands they use locally, and `violet-import-tree` can load a tree through the instance (jobs 3
  and 10). The CLI gains a way to send a command to an instance. This follows AFD's rule that a
  capability is a command before it is anything else; `/api/v1` stays the read contract for
  consumers.
- **A release unit.** A new unit in `scripts/release/inventory.json`, quarantined until the
  owner admits it.

The web application stays out. [Violet in Loam](../../complete/violet-app/STATUS.md) already
edits token trees in this repository, each kept as a Loam document. Whether it can edit a
hosted tree through the command route, and at what cost, has not been looked at; this plan does
not depend on an editor. The Figma application stays out as well: no part of this outcome needs
it.

### 5.2 A key bound to a node

The service turns the caller's key into a scope for the call: the key's id, the node it is bound
to, if any, and its scopes. The command layer enforces it. A rule checked only on the `/api/v1`
routes would be passed by the command route of 5.1, so the rule lives where every surface meets.

Drafted commands. Where Loam's Violet app already has a command over the same `violet-afd`
command, the scenarios use its name and the shape of its result (`violet-token-resolve`,
`violet-node-get`, `violet-change-preview`, `violet-change-list` for history), because
[#1781](https://github.com/lushly-dev/afd/issues/1781) will move `violet-afd` to names of that
kind and has not fixed them yet. Today's name is in brackets where there is one.

| Command | Does | Refuses with |
| --- | --- | --- |
| `violet-key-create` (`violet-key-seed`) | Takes `id`, `name` and `scopes` as today, and `node` and, for a page's key, `origins`. Writes the key to the store and returns the token once, with no hash. The offline seed and SQL stay for a deployment's root key | `NODE_NOT_FOUND` when `node` names no live node; `ALREADY_EXISTS` for an id in use, a revoked key's included; `VALIDATION_ERROR` for a key with the `*` scope, or one that would both write and approve (5.3); `INSUFFICIENT_SCOPE` to any key but the root key |
| `violet-key-list` | Lists keys, all or those bound to `node` or under it, a page at a time: id, name, scopes, bound node, origins, created, revoked. Never a token or its hash | `INSUFFICIENT_SCOPE` to any key but the root key |
| `violet-key-revoke` | Marks a key revoked and returns the time. A revoked key stays revoked; its replacement is a new key | `NOT_FOUND` for an unknown key id; `INSUFFICIENT_SCOPE` to any key but the root key |
| `violet-node-delete` (`violet-node-delete`), changed | Also revokes every key bound to the node or to a descendant removed with it, and returns their ids as `revokedKeys` | As today |

**The root key** is the unbound key with the `*` scope that a deployment is seeded with. It is
the only key that makes, lists or revokes keys, and no command makes another: `violet-key-create`
refuses the `*` scope. It can do everything, so it stands outside the guarantees below and in
5.3, which are about every other key. A deployment uses it to set up and to give out keys, and
keeps it away from daily work.

Rules, each held by a scenario unless marked:

- A bound key addresses its node and that node's descendants. Any other node id, an ancestor's
  included, answers `NODE_NOT_FOUND` as a node that does not exist does (job 14). That the two
  answers are word for word the same is the registry-wide test's to hold, below.
- That covers every input that names a node: a bound key with a write scope cannot write outside
  its branch, and cannot name an outside node as the source of a copy or an include. *The
  include case has no scenario.*
- An input that names a node and is left out means the key's own node, never the whole tree. A
  webhook registered by a bound key filters to its branch. *No scenario.*
- A record tied to a node, such as a proposal, a webhook, a delivery or a history event, is in a
  bound key's reach only when its node is. Asked for by its own id from outside, it answers
  `NOT_FOUND` as an id that does not exist does (job 12's scenario shows it for a proposal).
  A proposal's stored impact covers the whole tree, which the comparison at apply needs; what a
  bound key is shown of it is cut to its branch like a preview.
- A record kept on the tree's root belongs to the root. The specimen map is one: `violet-specimen-set`
  takes any node of the tree, checks token ids against the whole tree and writes the map on the
  root. For a key bound below the root that is a write outside its branch and is refused, the
  map it reads is cut to tokens its branch resolves, and when the root is protected the write
  goes the way of any write to a protected node. *No scenario.*
- Lists, counts, graphs, history and previews are cut to the subtree, totals included (job
  15). A preview by a bound key shows its own branch and no count of what the change reaches
  outside it (job 10).
- Resolution is unchanged: values inherited from ancestors, and values that reach the node
  through `includes` or a `copy` from another branch, resolve as they do for any caller (job
  16). The key gets the values. It cannot open the node they came from.
- Where a result names the source of a value, an ancestor is named by its id, and a node in
  another branch is reported as outside the key's scope with no id (job 16).
- The key's scopes are checked first, before any node is looked up. A call they do not cover
  answers `INSUFFICIENT_SCOPE`, the shared code for it, and names the scope it lacks. That is a
  different answer from `NODE_NOT_FOUND` on purpose, and because it comes first it says nothing
  about the tree: it is the same whether the node exists or not. One command cannot check
  first: `violet-proposal-decline` is open to the proposing key without the scope, so it finds
  the proposal, answers `NOT_FOUND` when that is out of reach, and only then asks for the scope.
- A refusal's suggestion names a scope or a command the caller could use, never a command its
  scopes forbid.
- An unbound key behaves as today.
- A node a bound key creates, with `violet-node-create` or `violet-import-tree`, takes an id
  that starts with the bound node's id and a `.`: a key bound to `client-a` makes
  `client-a.web`. `violet-node-create` makes an id left out that way from the name; an import
  takes it from the file name as it is, so the file name or `$extensions` node must carry the
  prefix already. Any other id is refused with `VALIDATION_ERROR` before the id is looked up
  (what is read first is only the caller's own subtree, its ancestors and its input), so the answer is the same
  whether a node with that id exists elsewhere or not, and two branches never compete for a short name.
  Node ids stay one flat set (`nodes.id`); the prefix is a rule on new ids, not a namespace in
  the schema. `.` because a generated id never holds one (they use `-`, which would let a key
  bound to `client` own `client-b`), the service's routes already carry dotted token ids in a
  path segment, and export file names keep it (`client-a.web.tokens.json` imports back as
  `client-a.web`). Decided by the owner on 2026-12-05 in
  [#3858](https://github.com/lushly-dev/afd/issues/3858).

**How the rule is enforced** is the main design question, because most of the 49 commands take
a node (one reviewer counted 39), under at least sixteen input names: `nodeId`, `id`,
`parentId`, `rootId`, `nodeIds`, `nodes`, `baseline`, `fromNode`, `fromAncestor`, `toAncestor`,
`nodeA`, `nodeB`, `targetNode`, `nodeFilter`, `includes` and `replacedBy`, and the node and
parent ids inside the files `violet-import-tree` takes. *Surveyed; phase B2's specification lists them
from the code.* Two ways:

- **Declared inputs.** Each command declares which inputs are node references, and the registry
  checks them before the handler. A command that declares nothing must be refused to a bound
  key, or a new command is a leak. AFD has the shape of this already: a host's `ScopeResolver`
  decides each call from the command, its validated input and the caller's credentials
  ([`spec/authorization.md`](../../../../spec/authorization.md)).
- **A scoped view of the database.** The command runs against a wrapper that hides everything
  outside the subtree, as `OverlayDatabase` already wraps a database to refuse writes. Inputs
  need no declaration, and a command not yet written is covered for what it reads. The wrapper
  has to let the resolver read ancestors, and other branches through includes and copies, while
  refusing the same reads to the caller.

Under either, what a result says about other nodes is cut command by command: the source of a
value in a lineage, the nodes a preview names as reached or shielding. Neither option removes
that work.

Umbel's hosted phase solved the same problem for spaces, "one answer for an absent or
unreadable space", and tests it by comparing the two answers
([its specification, section 5.4](../../../../endpoints/umbel/docs/phases/5-auth-hosted/spec.md#54-one-answer-for-an-absent-or-unreadable-space),
`endpoints/umbel/first-party/tests/it/hosted_leaks/`). Phase B2's specification starts from it.

Whichever is chosen, the acceptance test is a table over the whole registry, with webhooks
seeded in both branches, and proposals too once phase E2 adds them, so a command added later is
tested without anyone remembering to: two sibling keys, every command, and no result that contains the other branch's node ids,
token ids, record ids or counts, and no refusal that differs from the one for a missing node or
record. The disclosures section 10 accepts are the exemption, and the test names them.

**The page's key** (job 6) is a bound key with one scope and a list of allowed origins. The
scope is new, `theme:read`, and covers one read: the resolved tokens of the key's node or of a
node under it, which is what the runtime asks for at `/api/v1/nodes/{id}/tokens` and what a
theme switcher needs to change node. `tokens:read` would also give it lineage, which names
ancestors, the catalog, the matrix and comparisons. The origin is checked by the service, on
the request, before any command runs. A page's key is shared by every visitor, so the per-key
rate limit (100 requests a minute by default) cannot be its limit; B3 settles what is, together
with the caching of C2.

**Not drafted**, and left to phase B1's specification:

- An expiry time and a last-used time on a key. Both are set or read by the service on a
  request, which no scenario here can show. Without a last-used time, job 5 cannot tell its
  reader that a consumer has moved to the new key before the old one is revoked.
- Finding which key a leaked token belongs to. The list never returns a token or a hash.

### 5.3 Review before a change applies

Recommendation: **proposals**, built on `violet-change-impact`, with a scheduled export for the
record as a first step.

The preview half exists. `violet-change-impact` already answers "what would this do to every
descendant" and returns the commands that would apply it. What is missing is a place to keep a
proposal, a second party's decision on it, and the rule that a protected node takes changes only
that way.

The drafted commands are named for the proposal, not the change, because Loam's Violet app
already has a `violet-change-apply` that writes at once and a `violet-change-list` that reads
history.

| Command (draft) | Does | Refuses with |
| --- | --- | --- |
| `violet-proposal-create` | Stores a change set for a node, with a reason, who proposed it and the impact computed at that moment. Returns its id and the impact's summary; the proposal is `open`. Needs the scope a direct write to the node would | `INSUFFICIENT_SCOPE`; `NODE_NOT_FOUND`; `VALIDATION_ERROR` when the change reaches more nodes than the impact can compute (Size, below) |
| `violet-proposal-list` | Lists proposals a page at a time, by `status`, `node` or `proposedBy`, with a declined one's reason. Needs `nodes:read`, which a page's key does not have | `INSUFFICIENT_SCOPE` |
| `violet-proposal-get` | One proposal: its state (`open`, `applied`, `declined`, `stale`), its summary, who proposed and who decided, and its effect on each node, a page at a time. Needs `nodes:read` | `INSUFFICIENT_SCOPE`; `NOT_FOUND` for an unknown id |
| `violet-proposal-apply` | Recomputes the impact and, if every node's effect is what was stored, applies the steps, marks the proposal `applied` and records the approver, all in one transaction | `INSUFFICIENT_SCOPE` without `changes:approve`; `NOT_FOUND` for an unknown id; `FORBIDDEN` to the key that proposed it, and to a bound key when the change reaches outside its branch; `CONFLICT` when the impact differs (the proposal becomes `stale`) or the proposal is not `open` |
| `violet-proposal-decline` | Closes an open proposal with a reason and records who declined: a key with `changes:approve`, or the proposing key withdrawing its own | `INSUFFICIENT_SCOPE` to any other key; `NOT_FOUND` for an unknown id; `CONFLICT` when it is not `open` |
| `violet-proposal-revert` | Proposes the inverse of an applied proposal, pointing at it (job 13). The inverse is applied like any other proposal. Needs the scope `violet-proposal-create` does | `INSUFFICIENT_SCOPE`; `NOT_FOUND` for an unknown id; `CONFLICT` when the proposal never applied |
| `violet-node-update` (`violet-node-update`), changed | Takes `protected`. A call that sets or clears it and nothing else needs `changes:approve` and no write scope; a call that changes anything else needs `nodes:write` as today | `INSUFFICIENT_SCOPE` |
| Every command that writes to a node, changed | Refused when the write would change what a protected node resolves, or would remove a protected node, alone or with an ancestor | `OPERATION_NOT_ALLOWED`, with a suggestion naming `violet-proposal-create` or, for a removal, the `changes:approve` scope |

**Who approves.** Access is by key ([section 12](#12-out-of-scope) leaves sign-in out), so the
commands cannot know that a caller is a person. What they hold, for every key but the root key
(5.2), is that the approver is not the author:

- `violet-proposal-apply` needs a new scope, `changes:approve`, which the broad `write` does
  not include.
- A key cannot hold `changes:approve` together with a write scope. `violet-key-create` refuses
  one.
- The key that made a proposal cannot apply it. That holds for the root key too, though the
  root key has other ways round and is outside the guarantee.

A bound key may hold `changes:approve`, and then approves within its branch only: the proposal
has to be on a node in its branch (5.2), and everything the stored impact reaches has to be in
its branch too. A change that reaches further, through a copy or an include, needs an approver
whose branch covers the whole reach, since a bound key is shown only its own part. Giving an
approving key to a person and not to an agent is the deployer's part. AFD's approval hold,
where a host shows the held call to a person, can be added to `violet-proposal-apply` once a
host that can answer it sits in front of the service; it is not part of this draft, and
decision 3 asks whether a second key is enough.

**Protected nodes.** A node can be marked protected (`violet-node-update`, `protected: true`).
Protection covers what the node resolves, not only what is written on it: a direct write is
refused, with `OPERATION_NOT_ALLOWED` and a suggestion naming `violet-proposal-create`, when it
is to a protected node or would change a protected node's resolved values from an ancestor, an
include or the source of a copy. The reach is the one `violet-change-impact` computes. Setting or
clearing `protected` needs `changes:approve` and no write scope, so an approving key can do
it and nothing else to the node. A write that reaches no protected node goes
straight through, so a team working in its own branch is not slowed, and any change can still
be proposed.

**What a proposal can carry** is what `violet-change-impact` previews: add, override, subtract and
reset of a token. Removing a protected node, changing its includes or its rules, and copying
into it have no preview today, so they cannot be proposed. They take two keys all the
same: an approving key takes the protection off, a writing key makes the change, and the
approving key puts the protection back, with the audit log recording all three. While the
protection is off the node takes direct writes from any key with the scope, which is the cost
of that route.

**Reverting.** The inverse of an override is the earlier value when the node had set the token
itself, and a reset when it had only inherited it; an override with the inherited value would
pin the node and stop later changes above from reaching it. The inverses of the other three
operations are not settled: Loam's Violet app defines one for add and for its own reset
([its specification, section 5.7](../../../../endpoints/loam/plugins/violet/docs/spec.md#57-undo)),
none for subtract, and `violet-token-remove`, the undo of an add, is refused while other nodes read
the token. `violet-proposal-revert` is therefore drafted for proposals of overrides, which the
scenario shows, and phase E2's specification defines the rest or refuses them.

**Stale proposals.** `violet-proposal-apply` refuses on any difference between the stored impact
and the recomputed one, node by node, a narrower effect included (job 17): the reviewer approved
one effect, and a different one is a different change. The comparison, the writes and the move
from `open` to `applied` share one transaction, so no write can land between them and a
proposal cannot be applied twice. The way forward is a new proposal by the
author, whom `violet-proposal-get` names.

**Size.** `violet-change-impact` refuses a change that reaches more than 200 nodes with
`VALIDATION_ERROR` and the suggestion "Preview the change on a node lower in the hierarchy",
which is no way forward for a change to a shared base. A base under a few dozen clients exceeds
the limit, and below it the command returns every node's effect at once. Phase E2 therefore
starts by making the impact computable for a whole tree and readable a page at a time:
`violet-proposal-create` returns the summary, and `violet-proposal-get` pages the per-node
effects. Until that is done, a proposal on a node that reaches more than 200 is refused as the
preview is. No scenario shows it; it needs a tree of 201 nodes.

**The scheduled export** has its own first step. `violet-export-tree` refuses a tree that holds a
subtract, a reset or a copy, and proposals carry the first two. Phase E1 either makes the export
able to write any tree or records something else, such as each node's resolved export beside
the audit log. Its specification chooses.

Chosen on 2026-12-03 ([#3633](https://github.com/lushly-dev/afd/issues/3633)): another record.
Writing any tree as files `violet-import-tree` reads back is the restore that
[section 12](#12-out-of-scope) leaves out, and a record needs none of it. `violet-tree-record`
(`violet-export-record`) writes one JSON file per node with the node's settings, every operation it
stores in order with its author and time, its constraints and the values it resolves to. It
refuses no tree and carries no time of export, so an unchanged tree gives the same bytes. A key
bound to a node records its branch and is told a cross-branch copy's target, never its source.
`violet cicd setup --templates record` writes the workflow that commits the files daily, and on a
manual run, to a `violet-record` branch: one commit per run that finds the tree changed, so
changes between two runs share a commit. The operations are the writes the tree still stores: a
token removed with `violet-token-remove` loses its operations, and node settings and constraints are
recorded as they are, so their earlier states and the removals are in the audit log, not the
record.

A file, `<node>.record.json`, holds `format` (1; raised when a field changes meaning), `node`
(id, name, parent, type, status, owner, deprecation plan, includes, tags, times), `operations`
(in sequence: type, token, value, metadata, `fromNode`, `asTokenId`, `toAncestor`, reason, author,
time, and `outsideScope: true` where a bound key may not see a copy's source), `constraints`, and
`tokens`, the values the node resolves to. A node whose values cannot be resolved has
`tokens: null` and `unresolved`, the reason. A removed node's file is deleted. For a bound key, a
value that still holds a reference it could not follow is written `{ "unresolvedReference": true }`,
whatever its origin, since a value copied from another branch can name that branch's tokens; the
raw value of one the branch set itself is in that node's own operation.

The two other options from [#3633](https://github.com/lushly-dev/afd/issues/3633):

- **Files as the source.** Review stays in pull requests and the instance only serves. It needs
  an `violet-import-tree` that updates an existing tree, which does not exist, and it ends authoring by
  command on a hosted tree, including by agents.
- **Export for the record.** A scheduled export committed to a repository. It stops nothing,
  but it gives every hosted tree a history, and it is useful under either other option. Do it
  first.

### 5.4 Consumers that stay current

- **Repositories.** `tokens-sync.yml` gets a `schedule` trigger first, so a consumer is at most
  a day behind with nothing else built; that step waits on nothing. Then, when a change applies, the service delivers an
  event to the webhooks registered for the affected nodes (`violet-webhook-register` exists), and the
  consumer turns that into a run of its workflow. Affected nodes come from the tree, as
  `violet-change-impact` computes them, and not from the dispatcher's id-prefix filter. The service
  does not hold a consumer's GitHub credential: sending `repository_dispatch` itself would mean
  keeping a token for every consumer repository.
- **Pages.** The node-tokens route returns an `ETag` and cache headers, and the runtime
  revalidates a cached node with `If-None-Match` when it loads or switches. A push channel is
  out of scope ([section 12](#12-out-of-scope)).

### 5.5 A shared base as a package

[#3634](https://github.com/lushly-dev/afd/issues/3634) is the file-driven counterpart: `--from`
given more than once. `violet-import-tree` already refuses a node id defined twice and names both files
(`NODE_ALREADY_EXISTS`), so the work is in the CLI option, file names that stay unique across
directories, and the `validate` and `release` templates. It depends on nothing else here.

### 5.6 Print

[#3635](https://github.com/lushly-dev/afd/issues/3635) is independent of hosting. The exporters
for Swift, Kotlin and Dart read hex colours, and lengths in px and rem with em or sp in some;
Lua also reads `rgb()` and `hsl()`; CSS and SCSS pass on any value the CSS check accepts. None
has CMYK, a spot colour, a millimetre or an inch, and `pt` is known only to the CSS value
check. *Surveyed.* A print export is therefore a change to the token model first (a second value
held beside the screen value) and an exporter second. It needs the owner's decision on whether
print is Violet's business before any design.

## 6. Phases

Each phase has its exit in the last column, and its row in [STATUS.md](STATUS.md) links the
evidence when it is met. The specification of a phase that adds or changes a command starts
from the scenario files here and moves them beside the code, where they run in the unit's
tests. "New" marks work that has no issue yet; it is filed under the epic once the owner has
decided the questions it depends on.

| Phase | Work | Issue | Waits on | Who | Done when |
| --- | --- | --- | --- | --- | --- |
| 0 | The owner's decisions ([section 11](#11-for-the-owner)) | this plan | | Owner | Each decision's row in [STATUS.md](STATUS.md) records the answer |
| A1 | Import the API application and its migrations as `endpoints/violet-service` | [#3630](https://github.com/lushly-dev/afd/issues/3630) | Nothing (Decision 1 settled in [#3723](https://github.com/lushly-dev/afd/pull/3723)) | Agent | The service builds and starts against `postgres:17` in CI, its provenance record passes, and the two hosted-migration cases run and no longer skip |
| A2 | The local end-to-end gate | [#3714](https://github.com/lushly-dev/afd/issues/3714) | A1 | Agent | In `violet.yml`, the runtime client loads and switches a node from the running service with no stubbed `fetch`, and the sync workflow's request returns an export; both fail when the service is stopped |
| A3 | A command route on the service and a CLI path to it | [#3715](https://github.com/lushly-dev/afd/issues/3715) | A1 | Agent | A test runs `violet-import-tree` and a token override against the running service through the CLI, with a key and no database credential |
| A4 | The release unit and its route | [#3630](https://github.com/lushly-dev/afd/issues/3630) | A1 (Decision 2 settled in [#3723](https://github.com/lushly-dev/afd/pull/3723)) | Agent, then the maintainer | The unit is in `scripts/release/inventory.json` in the state decision 2 names, and the release checks pass |
| B1 | Keys in the store, each with the node and origins it was made for recorded, and `violet-key-list` and `violet-key-revoke`. Only the root key runs the key commands | [#3716](https://github.com/lushly-dev/afd/issues/3716) | A1 | Agent | The scenario tagged `b1` passes, and a test of the service shows a revoked key's next request refused |
| B2 | A key bound to a node, enforced on every command and route | [#3631](https://github.com/lushly-dev/afd/issues/3631) | B1 | Agent | The scenarios tagged `b2` pass, and the registry-wide test of 5.2 passes over every command |
| B3 | The page's key: the `theme:read` scope, allowed origins and a limit that suits a key every visitor shares | [#3631](https://github.com/lushly-dev/afd/issues/3631) or new | B2 | Agent | The scenario tagged `b3` passes, and tests of the service show another origin refused and the limit applied |
| C1a | `tokens-sync.yml` on a schedule, and the three out-of-date statements of gap 8 | [#3717](https://github.com/lushly-dev/afd/issues/3717) | Nothing | Agent | The generated workflow has a `schedule` trigger, covered in `cli.test.ts`, and the three statements are corrected |
| C1b | An event delivered to registered webhooks when a change applies | [#3718](https://github.com/lushly-dev/afd/issues/3718) | A1 | Agent | A test shows a change to a node delivered to a webhook registered for a descendant and to none registered for a sibling |
| C2 | `ETag` and cache headers on node tokens, and revalidation in the runtime | [#3719](https://github.com/lushly-dev/afd/issues/3719) | A1 | Agent | In A2's gate, a second load of an unchanged node is answered `304`, and a load after a change returns the new values |
| D | A disposable deployment proved end to end | [#3632](https://github.com/lushly-dev/afd/issues/3632) | A1 to A3, B2, B3, C1b, C2 | Operator | The run is recorded under `docs/operations/` with what passed, what failed, what it cost and the readback after everything was deleted |
| E1 | A scheduled export of the tree to a repository | [#3633](https://github.com/lushly-dev/afd/issues/3633) | A3 | Agent | A generated workflow commits a record of a tree that holds a subtract, a reset and a copy, covered in `cli.test.ts` |
| E2 | Impact for a whole tree, read a page at a time; then proposals and protected nodes | [#3633](https://github.com/lushly-dev/afd/issues/3633) | B1 and B2 | Agent | A preview of a change reaching more than 200 nodes succeeds and pages, the scenarios tagged `e2` pass, and the registry-wide test of 5.2 passes again with proposals seeded in both branches |
| F1 | Several `--from` directories | [#3634](https://github.com/lushly-dev/afd/issues/3634) | Nothing | Agent | The test [#3634](https://github.com/lushly-dev/afd/issues/3634) names: a child in one directory inherits from a parent in another, and a duplicate id fails with both paths |
| F2 | A print export (detached from #3629 on 2026-12-01, Decision 4) | [#3635](https://github.com/lushly-dev/afd/issues/3635) | Detached; own deferred issue | Owner / Agent | Tracked outside #3629 on [#3635](https://github.com/lushly-dev/afd/issues/3635) |

Phase D runs last among A to C on purpose. A deployment proved before keys can be bound, or
before a page's key exists, would have to be proved again for the properties the epic's title
promises, and each round costs the operator accounts, credentials and money.

**[#1781](https://github.com/lushly-dev/afd/issues/1781) and the order.** It renames every
command and moves them onto `defineCommand`. B2 touches every command, so it is cheaper after
#1781, and the drafted names here assume it. Nothing in this plan needs it first: if #1781 is
not done when B2 is ready to start, B2 takes the scoped-view approach, which needs no input
declared on each command, though each command's result is still cut by hand (5.2), and the new
commands are added under today's naming and renamed with the rest.

**Scenarios by phase.** Each file carries its phase as a tag: `b1` for
`02-list-and-revoke-keys`; `b2` for `01`, `03`, `04`, `05`, `07` and `12`; `b3` for
`06-a-key-for-a-page`; `e1` for `13-keep-a-record-of-the-tree`; `e2` for `08` to `11`. The files tagged `slice` are the first slice, B1
and B2 together: keys that can be given out, taken back and bound to a branch. A phase is done
when the files with its tag pass.

**[#502](https://github.com/lushly-dev/afd/issues/502)** stays where it is. Its second half, the
generated workflows run in a real consumer repository, is the same kind of proof as phase D for
the file-driven workflows, and the two can share a consumer repository.

## 7. What writing the jobs changed

Twelve of the nineteen jobs are written as scenario files, 146 steps in all, against the nine
drafted commands of 5.2 and 5.3 and thirteen of today's commands under the names they are
expected to take. Checked on 2026-11-30 with `afd scenario validate` (12 of 12 valid), the
dry-run check (no errors) and the coverage report: 22 of 22 commands used, 8 of 8 error codes
shown, and no command called that the plan does not draft. The repository's own check of documented
scenarios, `scripts/check-doc-scenarios.mjs`, passes too; it did not know a step's `scope`
until the pull request that added this plan. Seven files are tagged `slice`
([section 6](#6-phases)).

On 2026-12-03 phase E1 added job 20 as `13-keep-a-record-of-the-tree` (tag `e1`), calling
`violet-tree-record` and `violet-tree-export` (`violet-export-tree`) besides commands already used:
13 of 13 valid and every drafted command used, checked the same way. A reviewer who did not
write it walked it from a consumer's and a bound agent's seat; that walk added the author to the
scenario's checks, a second record after a change to the base, and the record's fields and its
bound-key marker to section 5.3.

Writing them changed the plan in these places:

- **The rule moved under the commands.** The first draft bound a key "on every route". A
  scenario calls a command, not a route, and has to say who is calling. The service therefore
  turns a key into a scope for the call and the command layer enforces it (5.2), which is also
  what keeps the command route of 5.1 from passing the rule.
- **Two refusals, not one.** Writing the page's key showed that "your key lacks this scope" and
  "that node is not yours" must differ: the first names the scope, and the second has to look
  like a missing node.
- **A bound key cannot administer keys.** Job 6 could not be written until the plan said who may
  make a key. A bound key cannot make, list or revoke one.
- **An ancestor is as closed as a sibling.** The scenario for job 14 had to pick an answer for a
  bound key opening its own ancestor. It is `NODE_NOT_FOUND`; the key gets the ancestor's effect
  through resolution and its id as the source of a value, and no more.
- **Borrowed values.** Job 16 needed a value copied from another branch. The value resolves, and
  its source is reported as outside the key's scope with no id. A bound key cannot make such a
  copy itself.
- **A stale proposal became a job.** Writing job 11 raised what happens when the tree moves
  between the proposal and the approval. It is job 17, the proposal has a `stale` state, and the
  rule is refusal on any difference.
- **Declining became a job** apart from approving, with its own state, so that a declined
  proposal can be shown never to apply.
- **Putting a change back is a proposal.** `violet-proposal-revert` does not write. It proposes
  the inverse, which an approving key applies, so that a revert of a protected node is reviewed like
  any other change to it.
- **Unknown key ids use the shared `NOT_FOUND`**, not a new code.

## 8. What the walks changed

### The first walk

One reader who did not write the plan walked it on 2026-11-30 from three seats, as
[jobs first](../../../../.claude/skills/afd/references/jobs-first.md) describes: the job list,
drafted from the epic and its sub-issues before the plan was opened; the person, through a
first week, an ordinary day, many decisions in a row, a year in and things going wrong; and the
calling agent, against AFD's approval code and tool listing. Each finding below was checked
against the code before the plan was changed.

**Changed:**

- **Approval "by a person" had no source.** The first draft held the apply with
  AFD's approval unless the caller was a person. Access here is by key, the server's default
  actor is an agent, and an approval's record names no approver. The draft now holds what a key
  can show: a separate `changes:approve` scope and a refusal to the proposing key (5.3). That
  also removed the dependency of phase E2 on #1781.
- **A protected node could be unprotected by its author.** Setting or clearing `protected` now
  needs `changes:approve`.
- **A proposal carries four operations, and a protected node has more kinds of write.** 5.3 now
  says which changes can be proposed and how the others are made.
- **The 200-node limit.** `violet-change-impact` refuses a change reaching more than 200 nodes, and
  returns every node's effect at once below that. A shared base is exactly the node that
  exceeds it. E2 now starts there, and proposals page their per-node effects.
- **The webhook filter is not a test of descent.** The plan said a webhook's node filter
  "already describes" the affected nodes. It is an id-prefix match. C1 now takes affected nodes
  from the tree.
- **`repository_dispatch` needs a credential for every consumer.** C1 now delivers to a webhook
  the consumer registers, and the service holds no consumer's GitHub token.
- **The page's key had the wrong scope.** The scenario gave it `export:read`, and the runtime
  asks for a node's tokens. It has a scope of its own for that read now (5.2).
- **A key every visitor shares cannot be limited per key.** B3 settles a limit and C2 the
  caching.
- **Jobs that stopped short of their outcome.** The scenario for binding a key now uses the
  key; the one for declining shows the author reading the reason; the one for putting a change
  back ends at a consumer's export; the one for a preview now has a change that reaches another
  branch, so the cut to a bound key's branch is shown and not assumed.
- **Two jobs were missing.** Replacing a key without a gap is now part of job 5, and a client
  leaving is job 7: removing a node revokes the keys bound to it.
- **Lists had no filter and no pages.** `violet-key-list` and the list of proposals take one and
  return a page.
- **`violet-key-create` did not match today's command**, which takes an `id` and returns a hash.
  The draft keeps the `id` and drops the hash from the result.
- **A suggestion named a command the caller could not call.** The rule is now in 5.2.
- **Two jobs were features in disguise** (2 and 18) and were reworded to the outcome.

**Declined, and why:**

- **Undo of a direct write to an unprotected node, and restoring a whole tree.** A hosted tree
  has no way back from a direct or bulk write except further writes: snapshots restore nothing
  and `violet-import-tree` cannot update. That is true of every Violet database today and is larger
  than this epic. The scheduled export of phase E1 gives the record a restore would start from;
  the restore itself is listed in [section 12](#12-out-of-scope) and wants its own issue.
- **Key expiry and last-used times.** Left to phase B1's specification (5.2).
- **The size of the tool list over MCP** (about 58 tools if each command is listed). This plan
  drafts no MCP surface for the service. If A3 adds one it uses a lazy tool strategy.
- **A key's token passes through the agent that creates it.** True of `violet-key-seed` today.
  It is recorded as a risk in [section 10](#10-risks-and-open-points), with the remedy left to B1.

### The second walk

The first walk added jobs, so a second reader walked what it added, the same day: replacing a
key, a client leaving, and the proposals under approval by a second key, with the agent's seat
for the same commands and a check of the document against its own files.

**Changed:**

- **An approving key that could also write could change a protected node alone**, by taking the
  protection off, writing and putting it back. A key can no longer hold both
  (`violet-key-create` refuses one), so that route takes two keys as a proposal does.
- **A key with narrow scopes could make itself a wider one.** The key commands were refused to
  bound keys only. They now need the unbound `*` scope.
- **The commands were named for Loam's.** The first drafts were `violet-change-apply` and
  `violet-change-list`, which Loam's Violet app already uses for a direct write and for
  history. They are `violet-proposal-*` now.
- **An author could not withdraw its own proposal.** The proposing key may now decline it.
- **Suggestions pointed reviewers at a step only the author can take.** A stale or closed
  proposal now points at `violet-proposal-get`, which names the author.
- **The stored impact was called a summary.** A summary cannot tell two different effects with
  the same counts apart. The proposal stores each node's effect and returns the summary.
- **Reverting was overclaimed.** The plan said Loam's specification defines every inverse. It
  defines none for subtract. Revert is now drafted for overrides only.
- **The scheduled export would fail on such a tree.** `violet-export-tree` refuses a subtract, a reset
  or a copy. Phase E1 now starts there. (E1 chose a record that refuses nothing, 2026-12-03,
  section 5.3.)
- **Job 7's outcome could not happen.** It spoke of a node made later under a removed node's
  id; a removed node's id cannot be used again today. The job now ends at the keys.
- **Removing a node with its descendants.** Keys bound to a descendant removed with it are
  revoked too, and `violet-key-list` for a node includes the keys under it.
- **Four refusals in the tables had no step.** They have one now, and the over-200 refusal is
  in the table with the reason no scenario can show it.

**Declined, and why:**

- **Undoing a revoke, and restoring a removed node.** A revoked key stays revoked and is
  replaced; a removed node has no restore in `violet-afd` today. Both belong with putting a tree
  back ([section 12](#12-out-of-scope)).
- **Knowing that a consumer has moved to a new key, and finding the key behind a leaked token.**
  Both need what the service records on a request. Left to phase B1 (5.2).
- **A removed node that another branch copies from keeps resolving for the copier.** That is
  today's behaviour of delete and of the resolver, on any Violet database. It is recorded as a
  follow-up in [STATUS.md](STATUS.md) and is not this plan's to change.

These fixes added no job and no command, so the paths were not walked a third time.

## 9. What a scenario cannot show

- **Jobs 1 to 3, 8 and 9** are done by a deployment, a workflow run or a page, not by a call to
  a command. Phase A2's gate and phase D's run are their tests.
- **Job 18** is a CLI option, and **job 19** has no design until decision 4.
- **That a revoked key is refused.** A step's `scope` is what the service derives from a key, so
  the lookup that refuses a revoked key is outside the scenario (`02`). Phase B1's test of the
  service holds it.
- **That the answer for another branch's node is word for word the answer for a missing one**,
  on every command. One scenario shows the code on three commands (`03`); the registry-wide test
  of 5.2 holds the rest.
- **The allowed origins and the rate limit of a page's key**, which are properties of the HTTP
  request (`06`).
- **The specimen map kept on the tree's root.** No scenario calls the specimen commands; the
  registry-wide test covers them.
- **A node input left out, and an include from outside the branch.** The first needs a command
  with such an input, such as registering a webhook, which is not among the scenarios'
  commands; the second needs a node made with an include. The registry-wide test holds both.
- **That the approver is a person.** A scenario shows that the approving key is not the
  proposing one, carries the scope and cannot write (`08`).
- **A change that reaches more than 200 nodes**, which needs a tree of that size.
- **Scale and time:** a tree of more than 200 nodes, a cold start, connection limits, and how
  stale a page's theme is in practice. Phase E2's first step and phase D measure them.
- A step's `scope` applies only in process, so these scenarios run in the unit's tests and not
  against a server with `afd scenario run`.

## 10. Risks and open points

- **Publishing private source.** Importing the application publishes it. The audit in
  lushly-dev/violet#140 has to pass first, and it is the owner's.
- **The deployment target.** The contract's own notes name `vercel dev`, and the key seeding
  names Neon. Phase D should prove that pairing first, since it is what the code was written
  for. A plain Node entry point for someone who hosts on a container and any Postgres is a
  follow-up, not a condition of this epic.
- **Enforcement that depends on the caller.** A subtree rule checked on routes only would be
  bypassed by the command route of A3. This is why 5.2 puts the rule under the registry and
  tests it over every command.
- **A database credential is past every key.** Whoever holds the Postgres connection string can
  read and write the whole tree. A3 exists so that nobody outside the deployment needs it; the
  deployer's guide has to say so.
- **A proposal that goes stale often.** `violet-proposal-apply` refuses on any difference in
  impact (job 17). On a busy tree a proposal against a shared node could go stale again and
  again before a reviewer reaches it. Whether that happens is not known until a real tree is
  used this way; a narrower rule is the remedy if it does.
- **A second key is not a person.** 5.3 shows that the approver is not the author. It cannot
  show that anyone looked. A deployment that gives both keys to one agent has no review.
- **The root key is outside every guarantee here.** It can make any key but another root key,
  take protection off and write. The plan relies on a deployment keeping it out of daily use,
  and says so to the deployer; nothing enforces that.
- **Every direct write is checked against protected nodes.** The check uses the reach
  `violet-change-impact` computes, which has the 200-node limit of 5.3. E2's first step has to lift
  that for writes as well as for proposals.
- **Two refusals and one state tell a bound key one bit about another branch.** When one branch copies or
  includes from another, a change in the source reaches the other. A bound key's preview is cut
  to its own branch and gives no count of the rest (5.2), but two refusals and one state say
  something:
  - A direct write is refused when a protected node outside the branch would change (5.3). The
    caller learns that something outside its branch depends on the token and is protected.
  - A bound approving key is refused the apply when the change reaches outside its branch at
    all, protected or not (5.3). The caller learns that something outside its branch copies or
    includes from it.
  - A proposal goes `stale` when an apply finds any node's effect changed, and the stored
    impact covers the whole tree. A key bound to the proposal's branch that sees it stale with nothing
    changed in its own part learns that something outside depends on the token and has
    changed.

  None of them names a node or gives a count. The plan accepts all three, because the other
  choice is a protection that a write in another branch gets past, or an approver deciding an
  effect it was not shown. Only the root key, an unbound key, or a key bound to a node above
  both branches can make such a copy or include.
- **A node id outside the branch under the caller's prefix answers one bit.** A bound key may only
  create ids under its own node's prefix (5.2), and that refusal comes before the id is looked up, so it
  cannot probe another branch's ids. One case remains: a node outside the caller's branch whose id
  already starts with the caller's prefix. Creating that id answers `NODE_ALREADY_EXISTS` with a
  suggestion that names no command for the node, where a free id succeeds, so the caller learns
  that such a node exists. No bound key can make the first such node: it takes the root key or an
  unbound key giving a node outside `client-a`'s branch an id like `client-a.web` (or a key
  bound above both branches, when `client-a`'s own id starts with that key's prefix). A key later
  bound to such a node can extend it: one bound to an out-of-branch `client-a.x` makes
  `client-a.x.*`. The plan accepts it
  ([#3858](https://github.com/lushly-dev/afd/issues/3858)); a deployment avoids it by not giving
  nodes ids under another branch's prefix.
- **A key's token passes through whoever creates it.** `violet-key-create` returns the token
  once, as `violet-key-seed` does today. When an agent makes the call, the token is in the
  agent's context. Phase B1 decides whether the command can hand the token to a secret store
  instead of returning it.
- **Upstream has moved.** The import in Phase 3 was from `59b4bfa6`. The application may expect
  a newer `violet-core` than the one here; lushly-dev/violet#140 lists the re-sync.
- **Open in #3631, answered here only as recommendations:** whether a bound key may read an
  ancestor's own tokens (5.2 says it gets their effect and the ancestor's id, not the node), and
  whether values borrowed across branches are readable (5.2 says the values are, the source
  node is not).

## 11. For the owner

Each has a recommendation, the reason and how sure it is.

1. **Which applications come in, and under what licence.** Recommended: the API application,
   under MIT like the five Violet packages, after the secret and history audit; the web and
   Figma applications stay out. The API is the only one the outcome needs, and the plan depends
   on no editor. Confidence: high that the API is the one to bring; medium on the
   licence, which cannot be judged without reading the source.
2. **The release route for the service.** Recommended: a quarantined unit at first, admitted on
   the `npm-prerelease` route with the rest of Violet once phase D has passed. A service nobody
   has deployed should not be installable as if it had been. Confidence: medium.
3. **How a hosted change is reviewed** ([#3633](https://github.com/lushly-dev/afd/issues/3633)).
   Recommended: the scheduled export first, then proposed changes on protected nodes (5.3). It
   is the only option that keeps authoring by command and still stops a bad change to a shared
   node. Within it, approval is by a second key with the `changes:approve` scope, since access
   is by key and a key cannot show that a person is behind it; say if review must be by a signed
   in person, which needs sign-in in front of the service and AFD's approval hold. Confidence:
   medium on the option, since it is the largest of the three and E2 begins with the 200-node
   limit; medium that a second key is enough for a first version.
4. **Whether print is Violet's business** ([#3635](https://github.com/lushly-dev/afd/issues/3635)).
   Recommended: not in this epic. Take it out from under #3629 and keep it as its own deferred
   issue; it shares no code and no dependency with hosting. Confidence: high that it does not
   belong in this epic; no view on whether Violet should ever do it.
5. **The jobs.** Cut, add to and rank the nineteen in [section 4](#4-jobs). The ranking decides
   whether B (keys) or E (review) is built first after A. Recommended: B first, because the
   deployment proof waits on it. Confidence: medium.
6. **The eight gaps in section 3.** Recommended: file C1a now, since it waits on nothing, and
   A2, A3, B1, C1b and C2 as sub-issues once decision 1 is made. Confidence: high.

## 12. Out of scope

- A push channel to pages (server-sent events or a socket). Revalidation in C2 is enough for a
  theme; a channel can follow if a consumer needs it.
- Sign-in for people, organisations and roles. Access here is by key. A deployment that needs
  people signed in puts it in front of the service.
- Billing, quotas beyond the per-key rate limit, and a managed offering run by Lushly.
- Putting a tree back after a direct or bulk write: undo of a direct write to an unprotected
  node, and restoring a tree from an export. It needs an `violet-import-tree` that updates, and is not
  filed yet.
- Review by a signed-in person through AFD's approval hold (5.3).
- An MCP surface for the service.
- The Figma application, and the web application unless decision 1 says otherwise.
- Renaming commands. That is [#1781](https://github.com/lushly-dev/afd/issues/1781).
- Tailwind and Lua on the hosted export route (gap 6). It is small and can be taken with A1 or
  left; no job above needs it.
