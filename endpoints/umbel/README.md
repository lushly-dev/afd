# Umbel

AFD Umbel is an empty host for capability plugins, reachable over MCP and as
a CLI. It ships with no capability of its own; knowledge, memory, context,
tools and connectors arrive as plugins, some built here as examples and
first-party defaults, most built by the people who deploy it for their own
stack. One deployment can hold several isolated knowledge bases, called
spaces, that never mix by default. The frontier model calling it does the
reasoning; Umbel keeps that model informed, remembered and connected, with
every answer traceable to its source.

An umbel is an inflorescence in which every flower stalk rises from a single
point and none depends on another. That is the architecture.

## Status

Phase 0, the host skeleton, is done: the empty host serves MCP over stdio and
Streamable HTTP and a CLI from one registry, with a workspace, the journal and
its per-space event log, approvals and confirmations, and no plugins. Phase 1,
the plugin contract, is done too (its
[specification](docs/phases/1-plugin-contract/spec.md) is met): the host loads
compiled, component and mounted plugins, serves their packs and skills, and
scaffolds and checks them with `plugin new` and `plugin check`; the hello
plugin answers alike built all three ways, and the todo example's conformance
suite passes against it. Phase 2, knowledge, is done (its
[specification](docs/phases/2-knowledge/spec.md) is met, with the exit criterion in
`plugins/knowledge/tests/exit_thousand.rs`): the embedded SQLite and tantivy stores, the host
services (store grants with allow lists, reader filters), the `sources` plugin that reads files into
the stores, and the `knowledge` plugin (search, open, the structural graph, code symbols, proposals
and verification, the eval harness) are in, behind the `umbel-knowledge` binary. Its fixture is
synthetic with planted terms, so its recall measures the pipeline and regressions, not quality on
real content. Phase 3, memory and context, is done (its
[specification](docs/phases/3-memory-context/spec.md) is met, with the exit criterion in
`first-party/tests/exit_memory.rs`): the `memory` and `context` plugins and the `umbel-hook` harness
adapter. Phase 4, the curator, is done (its [specification](docs/phases/4-curator/spec.md) is met,
with the exit criterion in `first-party/tests/exit_curator.rs`): settled memory drafted as knowledge
proposals that a person approves at a terminal ([below](#run-the-curator)). Both run in the
`umbel-first-party` binary. Phase 5, hosted auth and exact access filtering, exited on 2026-11-30
(see [below](#access-is-not-a-security-boundary-yet)). The `umbel-first-party` binary and OCI
image preview route (`github-release-oci`, `0.1.0-preview.0`) is admitted under the
[platform migration](../../docs/features/complete/platform-monorepo/) rules, and `umbel-store`
(`0.1.0`) and `umbel-sdk` (`0.2.0`) are admitted on `crates-tag` (`publish = ["crates-io"]`,
unpublished until Umbel leaves preview per [D269](docs/decisions.md)), while `umbel` and all
other Umbel crates stay `publish = false` and quarantined with no route.
[STATUS.md](docs/STATUS.md) says exactly what is done.

## Build and run

To set up a local instance on your own machine, the first way in is to ask your agent to follow
[the setup skill](src/skills/setup-umbel/SKILL.md). It writes a workspace with `memory` and `context`,
and [Ideas](plugins/ideas/README.md) if you want it, checks the doctor, adds the MCP server to the
harness and, if you choose capture, merges `umbel-hook`'s settings into the harness's, showing each
change and writing only on your yes. The rest of this section and [Capture sessions with umbel-hook](#capture-sessions-with-umbel-hook) are
the same steps by hand.

Umbel needs Rust 1.97 or later (`rust-toolchain.toml` pins 1.100.0) and builds
against the in-repository `afd` crate.

```sh
cd endpoints/umbel
cargo build --locked
cargo test --locked

# A workspace with one space, `main`.
./target/debug/umbel init ~/umbel-ws
cd ~/umbel-ws
umbel workspace doctor        # exits 0 with "healthy": true
umbel help                    # the commands the CLI can run
umbel workspace show

# MCP for a harness, over stdio (stdout carries only JSON-RPC).
umbel serve --stdio

# MCP over Streamable HTTP, loopback only. Every request needs the bearer
# token in state/keys/http.token; --print-token writes it to stdout.
umbel serve --http --bind 127.0.0.1:7410 --print-token
```

The workspace is found from `--workspace`, then `UMBEL_WORKSPACE`, then the
nearest `umbel.toml` upward. Several processes may use one workspace at once:
stdio servers from different harness sessions, an HTTP server and one-shot CLI
commands. The [phase 0 specification](docs/phases/0-host-skeleton/spec.md)
defines the configuration, commands, surfaces and shapes.

### Metrics and call logs

Metrics are off by default. `umbel serve --metrics-bind 127.0.0.1:9464` (or
`UMBEL_METRICS_BIND`), with either transport, serves `GET /metrics` in the
Prometheus text format: `umbel_command_calls_total` by command and outcome
(`ok`, `held` for a call waiting on an approval, `error`), and the
`umbel_command_duration_seconds` histogram by command. Each process counts its
own calls and needs its own address. The listener binds a loopback address
only, answers only a loopback `Host`, and has no authentication, so scrape it
from another machine through a proxy or tunnel you secure that sends a
loopback `Host` (such as `127.0.0.1:9464`). It names commands
and counts, never a principal, a space or content ([D217](docs/decisions.md)).

Each call writes one `command finished` line at `debug` on the target
`umbel::call`; turn it on with `--log umbel::call=debug`. Its `request_id` is the
W3C trace id of an MCP request's `_meta.traceparent`, so a line joins the
caller's trace; without one the host makes a new id, which a pipeline's steps
share.

The document, file, record and checkpoint services that `sources-sync` calls
write two lines at `debug` on the target `umbel::host_call`, for whichever
command calls them: `host service begin` as one starts and `host service call`
when it returns, with the plugin, the command, the call's `request_id`, the
service and, on the second, its `duration_ms` and whether it succeeded. A begin
with no call after it names a service that had not returned, such as one still
running when a compiled call passed `limits.compiled_timeout_ms`. Turn it on
with `--log info,umbel::host_call=debug`.

## Write a plugin

Start with the [Umbel guide](docs/guides/README.md) or go straight to the [quickstart](docs/guides/quickstart.md) to scaffold, build, check, enable, and call a WebAssembly component plugin from an empty directory.

| Kind | Guide | Summary |
| --- | --- | --- |
| `component` | [Component plugins](docs/guides/component-plugins.md) | Sandboxed Rust (or WASI 0.2) WebAssembly component loaded by `umbel-first-party` |
| `compiled` | [Compiled plugins](docs/guides/compiled-plugins.md) | Trusted Rust crate linked into your own `umbel-<id>` binary; required for store grants |
| `mounted` | [Mounted servers](docs/guides/mounted-servers.md) | External stdio or HTTP MCP server wrapped under a prefix (stdio refused in hosted modes, [D262](docs/decisions.md)) |
| `pack` | [Packs and skills](docs/guides/packs-and-skills.md) | Code-free packs and agent skills |

Generated references (kept in sync with the host binary):

- [Manifest reference (`umbel-plugin.toml`)](docs/guides/reference/manifest.md)
- [Grants reference](docs/guides/reference/grants.md) (all 18 grants, kinds, allow-list shapes, and `umbel-sdk` traits)
- [Error codes reference](docs/guides/reference/errors.md)
- [Connectors](docs/guides/connectors.md) (compiled and mounted patterns today)

Working examples in this repository: [`plugins/hello`](plugins/hello) (compiled, component, and mounted), [`plugins/sources-filesystem`](plugins/sources-filesystem), and [`plugins/knowledge`](plugins/knowledge). For AFD's TypeScript surface checks, run `afd validate --surface` against `umbel serve --http` with the plugin enabled.

## Run the knowledge plugin

`umbel-knowledge` is the `umbel` command line with the `sources` and `knowledge` plugins compiled in
(the stock `umbel` compiles in none). Enabling them is not enough: each plugin's write grants need an
explicit `allow` list in `umbel.toml`: a plugin whose required grant has none does not load
(`PLUGIN_GRANT_DENIED`, naming the grant and the line to add). The ones that matter, and who needs them:

| Grant | Plugin | Needed for | `allow` entries |
| --- | --- | --- | --- |
| `documents_write` | `sources` | `sources-sync` (reading files into the document store) | `<space>/<collection>` or `<space>/*` |
| `records_write` | `sources` | `sources-sync` (its bookkeeping records) | `<space>` or `*` |
| `index_write` | `knowledge` | `knowledge-index` | `<space>` or `*` |
| `graph_write` | `knowledge` | `knowledge-index` (the structural graph) | `<space>` or `*` |
| `records_write` | `knowledge` | `knowledge-propose` and every proposal state | `<space>` or `*` |
| `documents_write` | `knowledge` | applying a proposal with `knowledge-approve` | `<space>/<collection>` or `<space>/*` |
| `content_write` | `knowledge` | applying a proposal (it writes the file) | `<space>/<collection>` or `<space>/*` |

The first five are required. The last two are optional and only for applying proposals; without
them the workspace loads and an approval is recorded, then stops with `PROPOSAL_APPLY_UNAVAILABLE`.
`knowledge` also declares `memory`, read only and optional, to verify drafted proposals; a read grant
needs no `allow` entry, so the file below is unchanged by it. A proposal also needs an *area* that says who may approve changes to
a collection. This `umbel.toml` runs everything (a workspace made with `umbel-knowledge init
~/umbel-ws` starts with only `config_version = 10`; add the rest):

```toml
config_version = 10
default_space = "main"

# The person at this machine's command line is human:ada; their agents are agent:ada.
[principal]
local_id = "ada"
on_behalf_of = "ada"

[spaces.main.collections.handbook]
root = "spaces/main/handbook"          # inside the workspace, or an absolute path

[spaces.main.collections.code]
root = "spaces/main/src"
kind = "code"                           # indexed by symbol (Rust, Python, TypeScript, JavaScript)

[plugins]
enabled = ["sources", "knowledge"]

[plugins.sources]
source = "compiled:sources"

[plugins.sources.grants.documents_write]
allow = ["main/*"]
[plugins.sources.grants.records_write]
allow = ["main"]

[plugins.knowledge]
source = "compiled:knowledge"

[plugins.knowledge.grants.index_write]
allow = ["main"]
[plugins.knowledge.grants.graph_write]
allow = ["main"]
[plugins.knowledge.grants.records_write]
allow = ["main"]
[plugins.knowledge.grants.documents_write]
allow = ["main/*"]
[plugins.knowledge.grants.content_write]
allow = ["main/*"]

# Who may approve a change to the handbook.
[plugins.knowledge.config.areas.handbook]
space = "main"
collection = "handbook"
approvers = ["principal:human:ada"]
allow_self_approval = true              # a one-person workspace; leave it out otherwise

# Drafted proposals (phase 4): accept the curator's pipeline, and send its creates in the space
# main exactly to handbook/learned/<derived id>. The curator's own configuration names the same
# target; this one is enforced. Leave it out if you run no curator.
[plugins.knowledge.config.drafters.curator.targets.main]
collection = "handbook"
prefix = "learned"
```

Then put Markdown under `spaces/main/handbook` and source files under `spaces/main/src`, and:

```sh
cd ~/umbel-ws
umbel-knowledge workspace doctor                       # "healthy": true
umbel-knowledge call knowledge-refresh '{}'            # read the files, then build the index and graph
umbel-knowledge call knowledge-search '{"query": "deploy checklist"}'
umbel-knowledge call knowledge-open '{"doc": "handbook/deploy"}'
umbel-knowledge call knowledge-propose '{"idempotency_key": "k1", "rationale": "why",
  "evidence": [{"kind": "text", "ref": "where it came from"}],
  "change": {"op": "create", "doc": "handbook/monitoring", "content": "# Monitoring\n..."}}'
umbel-knowledge call knowledge-proposal-show '{"proposal": "p-..."}'   # the whole diff and the flags
umbel-knowledge call knowledge-approve '{"proposal": "p-..."}'         # a terminal: a preview, two prompts
umbel-knowledge call knowledge-refresh '{}'            # the approved file is searchable again
umbel-knowledge serve --stdio                          # the same commands to a harness over MCP
```

`knowledge-approve` asks twice at a terminal (the plugin's confirmation, then AFD's approval). Before
the first prompt it shows `knowledge-proposal-preview`: the proposal's id, op, document, area, change
hash, flags and evidence, and the first 80 lines of its diff, each line prefixed `> `
(`knowledge-reject` shows it too). `knowledge-proposal-show` has the whole diff. It refuses without a
terminal and to `--yes` or `--approve`, and refuses with `CONFIRMATION_PREVIEW_FAILED` when the
preview cannot be shown, such as for a proposal you may not read.

## Capture sessions with umbel-hook

`umbel-hook` connects an agent harness to a workspace's memory (the
[phase 3 specification](docs/phases/3-memory-context/spec.md#10-capture-contract-and-harness-adapters-d79),
section 10). The harness runs it on its own events, and it runs `umbel-first-party` as a child: at a
session's start, `context-bundle`, whose text the harness adds to the session; at a stop, before a
compaction and at the session's end, `memory-capture` with the session's user and assistant text. It
is opt-in: nothing is captured until you add its hooks to a harness's settings.

Install both binaries, from the repository's root:

```sh
cargo install --locked --path endpoints/umbel/first-party
cargo install --locked --path endpoints/umbel/adapters/hook
```

The workspace needs two plugins: `memory`, with its `memory_write` grant allowed for the space, to
store what is captured, and `context`, to build the session-start bundle. `init --plugins` writes
that workspace. Run it with `--dry-run` first: it prints the `umbel.toml` it would write, grants
included, and writes nothing. Then run it again without `--dry-run`:

```sh
umbel-first-party init ~/umbel-ws --plugins memory,context --dry-run
umbel-first-party init ~/umbel-ws --plugins memory,context
```

It writes `~/umbel-ws/umbel.toml`:

```toml
config_version = 10

[principal]
on_behalf_of = "local"

[plugins]
enabled = ["memory", "context"]

[plugins.memory]
source = "compiled:memory"

[plugins.memory.grants.memory_write]
allow = ["main"]

[plugins.context]
source = "compiled:context"
```

The workspace is for one person on one machine, so each plugin's write grants are allowed for the
default space, `main`, and `on_behalf_of` makes a local agent's records the person's own. A name
the binary doesn't compile in is refused with `PLUGIN_NOT_FOUND`, and the suggestion lists the
plugins it has. `init` never changes an existing `umbel.toml`, hosted or local: on a directory that
already holds one, it refuses with `ALREADY_EXISTS` and leaves the file as it is. To enable these
plugins in a workspace you already have, add the two tables above to its `[plugins]` by hand.

`init` also writes what a local instance of a plugin such as Ideas needs, each into the table it
names, so the order of `--plugins` never matters. `--grant-access <plugin>.<grant>=<access>`
(repeatable) sets `default_access` on a write grant of a plugin `--plugins` names; `--person
human:<id>` sets `[spaces.main] person`; `--person-page <loopback address>` enables
`[person.local]`; `--decision-ttl-s <seconds>` sets `[person] decision_ttl_s` (60 to 86400; 600
when absent); `--first-class-tools <list>` sets `[mcp] first_class_tools` to at most eight
commands, each one the host's own or one of a plugin `--plugins` names. Each is checked before
anything is written and refused with a suggestion when it breaks the rule, and `--dry-run` shows
the result. [The setup skill](src/skills/setup-umbel/SKILL.md) runs them for Ideas.

Without `context`, capture still works, and each session start fails open: the session starts with
no added context, and `umbel-hook status` reports the event `session-start` with the code
`COMMAND_NOT_FOUND`.

**The harness's settings.** `umbel-hook print-settings claude-code` prints the hooks for Claude
Code. It prints and never writes them: you add them yourself.

```sh
umbel-hook print-settings claude-code
```

It prints:

```json
{
  "hooks": {
    "PreCompact": [
      {
        "hooks": [
          {
            "command": "umbel-hook claude-code pre-compact",
            "timeout": 30,
            "type": "command"
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          {
            "command": "umbel-hook claude-code session-end",
            "timeout": 30,
            "type": "command"
          }
        ]
      }
    ],
    "SessionStart": [
      {
        "hooks": [
          {
            "command": "umbel-hook claude-code session-start",
            "timeout": 10,
            "type": "command"
          }
        ],
        "matcher": "startup|clear|compact"
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "async": true,
            "command": "umbel-hook claude-code stop",
            "type": "command"
          }
        ]
      }
    ]
  }
}
```

Merge its `hooks` into a Claude Code settings file: the one in your home directory for every
project, or a project's `.claude/settings.local.json`, which is yours alone (its
`.claude/settings.json` is shared and usually committed, and these hooks name your workspace).
Where the file already has hooks for one of these events, add these entries to that event's list.
`Stop` is `async`, so capture never runs in a turn's path, and the timeouts give a session's end
room to capture its last windows.

**Merging into a settings file, and naming the workspace.** `--merge` reads the settings file you
name and prints it with these hooks merged in; `--workspace` writes the workspace into each hook's
command, so the hook finds it without `UMBEL_WORKSPACE`:

```sh
umbel-hook print-settings claude-code --workspace ~/umbel-ws --merge ~/.claude/settings.json
```

It reads only that file and still writes nothing: you review what it prints and save it over the
file yourself. Every key and hook the file has is kept, in its order, and each hook above is added
to its event's list only where no hook there already runs the same `command`, so running it again on
what it printed prints the same text. The output is written afresh, indented with two spaces, so the
first merge can change the file's formatting but no value: whitespace, how a number or an escaped
character is spelt (`1e2` becomes `100.0`), and a key given twice, which is kept once with its last
value. The one exception is a number past what a 64-bit integer or a double holds, which is
rounded. A file that is not a JSON object, or whose `hooks` is not an object of lists, is refused
with `settings-invalid`, and one it cannot read with `settings-unreadable`; both exit 1, print
nothing and say what to do instead. A hook with another `--workspace`, or none, is another command,
so remove the old entries when you change the workspace.

The workspace must be an absolute path, since the harness runs a hook in a directory of its own
choosing. Claude Code runs each command through a shell, so a path holding anything other than
letters, digits and `/ . _ - + , : @ % =` (a space, for one) is single-quoted in the command, with a
`'` in it written `'\''`: `--workspace '/home/ada/My Umbel'`. Each hook event takes the same
`--workspace <dir>`, which takes precedence over `UMBEL_WORKSPACE`.

**Where the hook looks.** It reads its environment, which it inherits from the harness, so set these
where the harness starts (a shell profile, for one):

| Variable | What it is | When unset |
| --- | --- | --- |
| `UMBEL_WORKSPACE` | The workspace, passed to the child as `--workspace`, unless the event has its own `--workspace` | The child looks for the nearest `umbel.toml` upward from the directory the harness runs the hook in, which is usually none |
| `UMBEL_BIN` | The Umbel binary to run | `umbel-first-party`, found on `PATH` |
| `UMBEL_TASK` | A task for the session-start bundle | No task: the bundle leaves out knowledge |
| `XDG_STATE_HOME` | The hook's state is kept in `umbel-hook` under it | `~/.local/state` |

```sh
export UMBEL_WORKSPACE="$HOME/umbel-ws"
```

**What the session start adds.** The bundle holds what you told memory yourself, the facts and
procedures of authority `person` that bear on the session's project or on no project. Remember one
at a terminal, and the next session that starts, clears or compacts begins with it; a resumed or
forked session gets nothing, since its transcript already holds what it was given:

```sh
umbel-first-party --workspace ~/umbel-ws call memory-remember '{"class": "semantic", "subject": "Seed trays", "text": "Seed trays are watered from below."}'
```

The memory plugin asks first whether you are recording this as your own word; answer yes.

**What is captured, and what never is.** Only the user's and the assistant's text, in windows of 20
turns. Tool calls, tool output, thinking, summaries, the harness's own lines and the context the
session start added are always left out, with no setting to include them. A captured window is an
`episodic` record of authority `transcript`, always private to you, that expires after 30 days by
default. Its project is the name of the repository the session ran in; no path, email or account is
sent. Episodes are not added at session start: recall them, from any words of the session:

```sh
umbel-first-party --workspace ~/umbel-ws call memory-recall '{"query": "<words from the session>", "authorities": ["transcript"]}'
```

**How a failure shows.** The hook never blocks a session: whatever fails (no binary, no workspace, a
transcript it cannot read, a refused call), it exits 0, adds nothing and writes one line to stderr,
which the harness does not show. It also records the failure in its state directory, and the next
event that succeeds clears it. Two places show it:

```sh
umbel-hook status
umbel-first-party --workspace ~/umbel-ws workspace doctor
```

`status` prints the state directory and the last failure, never any text:

```json
{"lastError": {"at": "2026-11-02T09:00:00Z", "code": "COMMAND_NOT_FOUND", "count": 1, "event": "session-start", "profile": "claude-code"}, "stateDir": "/home/ada/.local/state/umbel-hook"}
```

The doctor's `stores.capture` check warns with the same profile, event and code while it is unresolved.
A window that failed is sent again at the next event, and resending one writes nothing twice.

**Turning capture off.** Remove the `Stop`, `PreCompact` and `SessionEnd` entries from the harness's
settings, and nothing more is captured; keep `SessionStart` to keep the bundle, or remove all four.
Nothing of the hook keeps running between events.

**Forgetting what was captured.** At a terminal, forget a session's records by its id (a recalled
episode's subject names it), or every record of a project:

```sh
umbel-first-party --workspace ~/umbel-ws call memory-forget '{"session": "<session id>"}'
umbel-first-party --workspace ~/umbel-ws call memory-forget '{"project": "<repository name>"}'
```

A forget destroys each record's key and removes its text from Umbel, and asks first; a
`store-backup` copy can no longer open it either. It does not reach the harness's own transcript,
file or machine backups of the store taken earlier, or exports: remove the transcript too, or a later
capture can bring the text back. The journal and events keep each record's id, project and session
labels, never its text.

**A harness with no profile of its own.** The `generic` profile takes the capture contract (the
specification's section 10.1) on stdin and passes it to `memory-capture` unchanged; you build the
windows and their keys yourself. `generic session-start` reads an optional JSON object with `space`,
`project`, `session` and `task`, and prints the bundle's text plainly. It has no settings to print:

```sh
umbel-hook generic session-start
umbel-hook generic session-end
```

[The setup skill](src/skills/setup-umbel/SKILL.md) runs these steps for Claude Code with an agent,
and `first-party/tests/it/setup_skill.rs` walks its commands the same way.
`first-party/tests/it/hook_readme.rs` walks this section as written: the settings above against
`print-settings`, the instance above, the synthetic session in
`adapters/hook/tests/fixtures/claude-code/session.jsonl` through every hook the settings name, and
every `umbel-first-party` and `umbel-hook` command in the section's `sh` blocks through the binaries'
own argument parsers.

## Run the curator

`umbel-first-party` is the `umbel` command line with all five first-party plugins compiled in:
`sources`, `knowledge`, `memory`, `context` and `curator`. The curator reads the memory you can read
(never anyone else's), finds the semantic and procedural records that have *settled* (unchanged for 7
days, 14 for procedural, observed in at least 2 sessions, and of authority `person` unless the space's
`settle` pack admits more), and drafts each as a knowledge proposal through a pipeline the host attests,
`curator-run`. The knowledge plugin verifies every draft against the memory store before it stores it,
and a person still approves each one at a terminal. The curator writes no memory and no knowledge, uses
no model, and runs only on the command line: no curator command is listed or callable over MCP.

Besides the knowledge plugin's grants above, the curator needs `records_write` allowed for the space
(its own candidates, consents, run reports and lock, each readable by the person it belongs to). It
reads memory and documents through read grants, which need no `allow` entry. Its target, the
collection and prefix it drafts into, must be named twice, once for each plugin, and the knowledge
plugin's entry is the one enforced. This `umbel.toml` runs everything (`umbel-first-party init
~/umbel-ws` writes only `config_version = 10` and `[principal]`; add the rest):

```toml
config_version = 10
default_space = "main"

# The person at this machine's command line is human:ada; their agents are agent:ada.
[principal]
local_id = "ada"
on_behalf_of = "ada"

[spaces.main.collections.handbook]
root = "spaces/main/handbook"

[plugins]
enabled = ["sources", "knowledge", "memory", "context", "curator"]

[plugins.sources]
source = "compiled:sources"
[plugins.sources.grants.documents_write]
allow = ["main/*"]
[plugins.sources.grants.records_write]
allow = ["main"]

[plugins.knowledge]
source = "compiled:knowledge"
[plugins.knowledge.grants.index_write]
allow = ["main"]
[plugins.knowledge.grants.graph_write]
allow = ["main"]
[plugins.knowledge.grants.records_write]
allow = ["main"]
[plugins.knowledge.grants.documents_write]
allow = ["main/*"]
[plugins.knowledge.grants.content_write]
allow = ["main/*"]

# Who may approve a change to the handbook. In a one-person workspace every draft of your own
# memory is self-approval, so allow it; it is recorded as the exception "self-approval".
[plugins.knowledge.config.areas.handbook]
space = "main"
collection = "handbook"
approvers = ["principal:human:ada"]
allow_self_approval = true
auto = ["deprecate-declared"]           # optional: the one rule knowledge-auto-approve applies

# The curator's drafts: accepted only from this instance, and its creates only at
# handbook/learned/<derived id>. This entry is the one enforced.
[plugins.knowledge.config.drafters.curator.targets.main]
collection = "handbook"
prefix = "learned"

[plugins.memory]
source = "compiled:memory"
[plugins.memory.grants.memory_write]
allow = ["main"]

[plugins.context]
source = "compiled:context"

[plugins.curator]
source = "compiled:curator"
[plugins.curator.grants.records_write]
allow = ["main"]

# Where the curator drafts in each space: the same target as the drafters entry above.
[plugins.curator.config.spaces.main]
collection = "handbook"
prefix = "learned"
```

Then:

```sh
cd ~/umbel-ws
umbel-first-party workspace doctor                         # "healthy": true
umbel-first-party call curator-candidates '{}'             # settling, ready, needs-promotion, ...
umbel-first-party call curator-run '{}'                    # drafts what is ready; ids and counts only
umbel-first-party call knowledge-proposal-list '{"state": "pending"}'
umbel-first-party call knowledge-approve '{"proposal": "p-..."}'   # a terminal: the preview, then the prompts
umbel-first-party call curator-run '{}'                    # reads the decision back
umbel-first-party call curator-status '{}'                 # the last run, overdue, what you may promote
```

A record only you can read is never drafted for a wider collection on its own: it is
`needs-promotion` until you consent, at a terminal, with `curator-promote '{"candidate": "c-...",
"contentHash": "sha256:..."}'` (the hash `curator-candidates` printed for it), and the next run drafts it.
A rejected draft is not drafted again for 90 days. When a record a draft cites is forgotten
(`memory-forget`), the next run withdraws the draft and redacts its text; a draft that was approved
stays in the knowledge base.

**Scheduling.** `curator-run` asks nothing, and its output holds only ids and counts, so cron, CI or a
session hook can run it and keep the log. `knowledge-auto-approve` is the only other command to run
unattended, with `--yes` answering its prompt, and it applies only drafted deprecations of an area that
lists `auto = ["deprecate-declared"]` (above); without that list it applies nothing. Never schedule an
approval: `knowledge-approve`, `knowledge-reject`, `knowledge-verify` and `curator-promote` need a person
at a terminal and refuse `--yes`.

```cron
# Every night: draft what has settled, then apply the declared deprecations the area allows.
0 2 * * *  cd "$HOME/umbel-ws" && umbel-first-party call curator-run '{}' >> state/curator-cron.log 2>&1
15 2 * * * cd "$HOME/umbel-ws" && umbel-first-party call knowledge-auto-approve '{}' --yes >> state/curator-cron.log 2>&1
```

## Deploy and operate

Deployment configuration, grant allow lists, journal modes, hosted authentication (`oauth` and `gateway`, including `better-auth` and `entra` presets), backups and restores, and upgrading older workspaces or manifests with `workspace migrate` and `plugin manifest-upgrade` are documented in the [deployment guide](docs/guides/deploy.md). Platform install notes (Linux, macOS quarantine, Windows Defender exclusions and DACLs, and the GHCR container image) are in the [install guide](docs/guides/install.md). For an end-to-end single-host OAuth walkthrough, see the [first hosted install guide](docs/first-hosted-install.md) and the [auth profiles specification](docs/phases/5-auth-hosted/auth-profiles.spec.md).

## Access is not a security boundary yet

Phase 2 gives every document, chunk, node and edge an access set and turns the caller's principal
into a reader filter that every store query applies before ranking; a space's `readers` decide who
may open it at all (`SPACE_NOT_READABLE`). That filtering is **exact only for embedders and
tests**, who set the principal themselves. Until phase 5 verifies callers, nothing vouches for who
is on the other end of stdio or loopback HTTP: every stdio caller is the one principal
`agent:<principal.local_id>` (acting for `principal.on_behalf_of` when you set it), every HTTP
caller is `agent:loopback`, and the CLI is always `human:<principal.local_id>`. So on those
surfaces access is a policy, not a boundary, and it protects nothing a local process could not
read from the files. To make one person's CLI and that person's agents line up, set
`principal.local_id` and `principal.on_behalf_of` to the same id. `workspace-show` reports this as
`access: { principals: "unverified", exact: ["library"] }` until phase 5 changes it. In a hosted
`auth.mode` it says `principals: "verified"`, and
any caller but the operator at the CLI sees no workspace name or path and only the spaces it reads;
`auth-show` tells any caller who it is to the host, and `umbel workspace doctor` adds the hosted
profile's `auth.*` checks and answers the operator alone. Every metered MCP HTTP request leaves one
content-free usage record in `state/usage/usage.sqlite3` (`[usage]`, kept `retention_days`);
`usage-list` shows each caller its own, and everyone's to `usage.readers` and the operator. Hidden
content and ids are never returned, but hidden counts are not fully hidden: scores, revision and
`seq` gaps, `store-show`'s head and the totals of index-building commands can reveal how many
hidden things exist (an accepted limit, listed in the specification's section 6).

A plugin's write grants (`content_write`, `documents_write`, `records_write`, `index_write`,
`graph_write`) are not given by enabling it: each needs `[plugins.<id>.grants.<grant>] allow =
[...]` in `umbel.toml` (`<space>/<collection>` or `<space>/*` for files and documents, `<space>`
or `*` for the rest). A compiled plugin's store grants are trusted code, not a sandbox, and a
command marked `confirm = "require-human"` runs only when a person answers its prompt at a
terminal: `--yes` and `--approve` do not count, and MCP and agents never reach it.

**Memory (phase 3) follows the same rules, and its own.** The `memory` grant reads a space's memory
store under the caller's reader filter; `memory_write` needs an allow list, and its table also takes
`default_access` (`private` unless you set `space`), `writers` and `agents_may_share`. Every record is
private to its principal unless a person, or a listed writer, shares it, and a captured transcript is
always private. The host, not the plugin, fills a record's owner, agent and **authority**: `person`
only for a human through the library, or for a person at a terminal who answered the command's
`authority_prompt` yes; `tool` for the CLI without that answer (a script, `--yes`, `--approve`, input
read with `@-`, or an agent variable such as `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `AI_AGENT` or one
you list in `principal.agent_env`); `agent` for every other caller. **That is a terminal check, not an
attestation**: a process that runs the CLI in a pseudo-terminal with those variables removed passes
it, and phase 5 replaces it. Session start pushes only `person` records by default, and that default
rests on this check. A stdio agent and its person are one principal only when `on_behalf_of` equals
`local_id`; streamable HTTP is `agent:loopback`, so a person mixing HTTP with the CLI shares
remembered facts with `default_access = "space"`, and captured episodes stay readable only from the
principal that captured them. Memory commands are journaled as digests (no text, no result data), so
the journal never holds what a forget removes; text an agent copies into another command is
journaled as it is. Each record is sealed under its own key in `memory.keys`: losing that file loses
all memory, `store-backup` never copies it (back it up yourself, after the database copy), a copy of
it taken before a forget brings the record back, and a file-level copy of `memory.sqlite3` holds
every live record's text in clear in its index. On macOS both files are kept out of Time Machine
unless `store.exclude_memory_from_machine_backup = false`. Before phase 5 all of this, like access
above, is exact only for embedders and tests, and local same-user processes can read everything.

See the [deployment guide](docs/guides/deploy.md) for backup, restore, and workspace/manifest migration procedures (`workspace backup`, `workspace restore`, `workspace migrate`, `plugin manifest-upgrade`).

## Documents

Read [STATUS.md](docs/STATUS.md) first: it says exactly what is done, what
is not, and what future sessions must know. No agent should have to scan the
codebase to learn what is current.

| Document | Purpose |
| --- | --- |
| [Guides](docs/guides/README.md) | Newcomer install, quickstart, plugin authoring, deployment, and generated reference pages |
| [Status](docs/STATUS.md) | Source of truth for progress: document and phase state, exact done and not-done lists, follow-ups not yet issues, session log |
| [Architecture](docs/architecture.md) | The through line: vision, principles, system shape, components, interfaces, libraries and phases. Each phase's owning agent writes a detailed specification against it |
| [Proposal](docs/proposal.md) | What Umbel is, the plugin contract, first-party plugins, scale profiles, open decisions and the first proof |
| [Decision log](docs/decisions.md) | Dated decisions each phase specification cites |
| [Trajectory watch](docs/trajectory.md) | Where the protocol, harnesses and enterprise context are heading, what Umbel reserves for each, and the dated watchlist |
| [Research](docs/research.md) | Synthesis of public sources on agent memory, retrieval and the MCP stack |
| [Sources](docs/sources.md) | Annotated source ledger with dates and inference limits |

The feature index in [docs/features](../../docs/features/README.md) lists Umbel
under active features and points here.
