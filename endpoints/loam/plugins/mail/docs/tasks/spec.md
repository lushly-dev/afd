# Mail: long-running commands over MCP Tasks (step F8, the proposal's L3)

## Status

- **Approved, 2026-12-09: the specification step of F8** ([#4075](https://github.com/lushly-dev/afd/issues/4075)),
  merged in [#4723](https://github.com/lushly-dev/afd/pull/4723). Nothing here is built. The owner's approval of the step
  (2026-12-08): "write a specification step first that settles how a long-running Mail command
  resumes by task ID across Loam's mount and relay. Keep the MCP Tasks surface in the mount minimal
  and list the options in the spec."
- **Revised the same day** after two independent reviews of `e5a937bb2` (Claude Opus 5.5 and
  Gemini 4 Neon, each at `high`): 32 findings, all checked against the code and valid, four of
  them found by both. Section 15 maps each to its fix. A focused re-check of that revision,
  `f950ea227` (Claude Opus 5.5, `high`), which also walked the nine jobs as a fresh reader, found
  12 more, all checked and valid; 15.2 maps them.
- **Decided, 2026-12-08 and 2026-12-09: Q1 to Q13.** The owner decided Q13 on 2026-12-08
  (exposing `mail-sync` to the agent and the palette, as recommended, 7.4) and confirmed Q1 to Q12
  as recommended on 2026-12-09. All questions of section 14 are decided.
- **What it settles.** How a command that runs for minutes or hours is started from Loam, read by
  its task's id, cancelled, and found again after a reload, on the desktop mount, the browser mount
  and the hosted relay; what Loam keeps and for how long; and how the engine's
  [section 11](../engine.spec.md#11-commands) changes. Section 4 lists the options for the mount's
  surface and recommends one; section 14 holds the owner's questions.
- **Why it lives here.** The owner gave L3 to the Mail feature (2026-12-04, #3572), Mail's
  [status](../../../../../../docs/features/active/mail/STATUS.md) tracks it as step F8, Mail's import
  is its first user, and it amends the engine's specification beside it. Most of what it builds
  is Loam's (the kernel, both mount transports, the relay, a shell surface), and the deck and video
  apps will use it, so it is written for every mounted app and names Mail only where Mail is the
  example. Loam's phase specifications are closed documents with their own ledger, which a Mail
  step does not edit; section 12 lists the lines each build step adds to Loam's documents. The jobs
  are in `scenarios/` beside this file rather than in `../scenarios/`, which `loam-plugins.yml`
  watches and would rebuild the engine for: their commands are Loam's, and they run in Loam's
  runner once built.

## Terms

- **Task**: an MCP task under the Tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663,
  revision 2026-07-28), as AFD's [`spec/tasks.md`](../../../../../../spec/tasks.md) serves it.
- **Upstream id**: the id the instance gave its task. **Loam's id**: the id Loam gives its own record
  of that task (`tsk_…`), the only one a person, an agent or an app sees.
- **Lane**: how the kernel reaches an instance: the desktop mount (the Rust host carries each
  message), the browser mount on a static deployment (the same-origin route, D64), or the hosted
  relay (phase 6's 8.1).
- **The starter**: the person, agent or app instance whose call started a task (6.2).
- **Running**: a record in `starting`, `working` or `input_required`. **Finished**: `completed`,
  `failed` or `cancelled`. **Unreadable**: Loam can no longer read the task and never saw it finish
  (6.5).

## 1. What was checked

Read on 2026-12-08, after F8's line in Mail's status listed what to settle on 2026-12-07.

| Part | What it does today | Source |
| --- | --- | --- |
| The tasks profile | 1.0 serves `tasks/get`, `tasks/cancel` and `tasks/update`, the last an acknowledgement, since no 1.0 task waits for input; 1.1 adds `input_required` and answers a question through `tasks/update`. No `tasks/list`. A request gets a task only when its own `_meta` client capabilities declare the extension on MCP 2026-07-28; a 2025 request never does, and a `required` command called without it is `-32021`. Owner is the call's principal binding; anyone else's id, an expired id and an unknown id get the same `-32602`. A finished task is kept for the retention period and then gone, and a store may drop a finished task sooner to make room. No progress notification: `statusMessage` and `lastUpdatedAt` are read by `tasks/get` | `spec/tasks.md` |
| The Rust crate | In-memory store by default, at most 32 tasks an owner and 256 in all, an owner's 33rd dropping that owner's oldest finished task; `pollIntervalMs` 1 s; run budget 1 h, kept 1 h after; profile 1.1 by default with that store; `with_inline_gated_tasks` serves a held `optional` command inline (#4050); a handler has `is_task()`, `report_progress()` and `cancellation()`; a task's run keeps a timeout its context hook set | `packages/rust/src/server/tasks.rs`, `router.rs`, `inline_tasks.rs`, `commands/context.rs` |
| `McpClient` | `getTask`, `cancelTask`, `updateTask` are public; polling an existing id (`pollTask`) is private | `packages/client/src/client.ts` |
| `BrowserMcpClient` | No tasks | `browser-client.ts` |
| `StreamableHttpTransport` | `tasks: true` declares the extension on every modern request of that transport and passes `tasks/*` through; the declaration is per transport, not per request | `streamable-http-transport.ts` |
| Browser mount | One `StreamableHttpTransport` without `tasks`, `mode: 'auto'`; every JSON-RPC error becomes `MOUNT_RESULT_INVALID`, its code unread | `web/src/mount.ts` |
| Desktop mount | Opens MCP 2026-07-28 only for `era: 'modern'`, which an entry with `approvals = "shell"` sets, and that era is also the lane's word that it carries a person's approval (`approvals: true`); `clientCapabilities: {}` on each request; every JSON-RPC error becomes `MOUNT_RESULT_INVALID`; the Rust host is a transport only and already mirrors `taskId` into `Mcp-Name` for `tasks/*`; closing a `stdio` mount stops its process | `web/src/mount-desktop.ts`, `desktop/src-tauri/src/era.rs`, `mounts.rs` |
| The kernel's mounts | `MountTransport` (kernel interface 7, `MountTransportV3`) has `connect`, `listTools`, `callTool`, `close` and the optional resource reads. Discovery reads `afd-help` and `afd-detail`; `CatalogCommandV1` keeps no `task`, though `afd-detail` gives one in all three languages. Each mounted call has 60 s (`MOUNTED_CALL_DEADLINE_MS`) and is parsed as a `CommandResult`, so a `CreateTaskResult` would be `MOUNT_RESULT_INVALID` | `kernel/src/types.ts`, `apps/mounted.ts`; `meta_tools.rs`, `lazy-tools.ts`, `lazy_tools.py` |
| The kernel's surfaces | Every shell command is `SHELL_EXPOSE`: palette and agent, never `apps`, `mcp` or `cli`; a person's call is the palette's. An app reaches a shell command only through its port's list (`appCallable`, `APP_CALLABLE_SHELL_COMMANDS_V3`); the desktop's inbound endpoint only through `DESKTOP_MCP_COMMANDS`. `CommandSummary` has no `task`. A worker app may not take a domain in `SHELL_DOMAINS_V1`, mirrored in the desktop's Rust | `kernel/src/commands.ts`, `apps/port-callable.ts`, `inbound/index.ts`, `manifest/src/catalogs.ts`, `plugin_validate.rs` |
| The kernel's events | `mount-mutated` is projected from journal entries, for a journaled command an instance owns (`projectEntry`); an internal command such as `run-settle` is journaled for state that changes outside a call | `kernel/src/late/events.ts`, `kernel.ts`, `commands.ts` |
| The hosted page | Its kernel runs over the browser's IndexedDB; only the server's own commands write to `loam-host`'s SQLite, and the server's kernel mounts nothing | `web/src/host.ts`, `main.ts`, `host/src/mcp.ts` |
| The hosted relay | Accepts six methods (two more with `views = true`); a `tasks/*` method is `400 MOUNT_METHOD_REFUSED`; the rebuilt request carries `clientCapabilities: {}`; a streamed answer's `200` is written before its events are read; the approval rewrite reads tokens in the answer's own result only; `relay_timeout_ms` defaults to 60 s; the instance sees the deployer's one bearer for every person (D55) | `host/src/relay/message.ts`, `rebuild.ts`, `route.ts`, `rewrite.ts`, phase 6's 8.1 |
| The plugin manifest | `[engine.mount]` admits a fixed list of keys (`PLUGIN_ADMITTED_KEYS_V1`), mirrored by the desktop's schema; Mail's live mount comes from its `loam-plugin.toml`. A command named in no table takes the instance's `expose`, except a mutation or a destructive one, which is exposed to nothing; a named command takes its table's `expose` alone. `mail-sync`, a mutation in no table, is exposed to neither the palette nor the agent | `manifest/src/read-plugin.ts`, `plugin_schema.rs`, `plugins/mail/loam-plugin.toml`, `kernel/src/apps/mounted.ts` (`flagsOf`), `engine/src/commands.rs` |
| Mail's engine | No command declares a task and no `TaskOptions` is set (3.3 names `with_callers_identified_by_hook`, not yet in the code); every command a server runs has 60 s, set in the context hook (`serve.rs`); long work is the server's and is read by its state: `mail-sync` asks for a pass and returns at once, requests merge into one pass, `mail-status` reports `work.sync.running` and `work.sync.last`, and a large change is an operation with its own id, `mail-operation-show`, `-cancel` and `-resume`, kept in the store | `engine.spec.md` 3.2, 9.1, 11; `engine/src/serve.rs`, `work.rs` |

What follows from it:

- **The 60 seconds are not in the way of Loam.** A task's creating `tools/call` is answered as soon
  as the task is recorded, and each `tasks/get` and `tasks/cancel` is its own short request. Every
  request on every lane stays inside the kernel's 60 s and the relay's `relay_timeout_ms`; only the
  instance's handler runs longer, under its run budget. Mail's engine has to move its own 60 s out
  of its context hook for that (8.1).
- **The client is enough.** Loam's mounts do not use `McpClient`, so its private `pollTask` does
  not matter: the kernel reads a task by sending `tasks/get` itself. No change to AFD's client is
  needed (5.2).
- **The instance cannot tell Loam's callers apart.** On the desktop every Loam caller reaches the
  engine with the one token the entry names; on the relay every person reaches a team instance with
  the deployer's bearer. The instance's owner check protects a task from other tokens, not from
  another Loam caller, and its per-owner bound is shared by all of them. Loam has to keep who started
  each task, and bound each starter, itself (6.2, 6.4, 7.3).
- **`-32602` does not say why.** An instance answers it for a task that finished more than its
  retention ago, one its store dropped to make room, and every task after a restart; Mail's engine
  keeps its tasks in memory. Loam cannot tell these apart, so it claims none of them (6.5), keeps
  the finished state it did read (6.4), and points to the work's own state, which stays the
  engine's.

## 2. Decisions

1. **The mount forwards two methods.** A mounted call may ask for a task, and the mount sends
   `tasks/get` and `tasks/cancel`; nothing else of the extension (option A, section 4).
2. **A caller asks for a task with a shell command,** `task-start { command, input }`. A direct
   call of a command never becomes a task, so no command's result changes shape (4.2). A person
   starts one at the palette, with `task-start`'s form, and from F8e with a "Run as a task" action
   on a command that can be one (9.1).
3. **Loam keeps a record of each task it starts**, under its own id, with the starter, the
   instance, the command, the upstream id and the last state read, written before the call is sent.
   Only the starter and the person it acts for read or cancel it (6.2). It is in the kernel's own
   store, so it outlives a reload in the same browser or desktop, and it is kept 24 hours after
   `task-start`, longer than the instance keeps the task, so a finished state Loam read is not lost
   with it; the result is not kept (6.4, Q8).
4. **State is read, never pushed.** The shell reads a running task while the page is visible, no
   faster than the instance's `pollIntervalMs` and never under 2 s; an agent reads it with
   `task-get` (6.6).
5. **On the relay, the relay keeps the owner and decides again.** Its row holds the person, the
   decided scope, the command and the calling app, and each `tasks/get` and `tasks/cancel` is
   decided as a call of that command now would be; anyone else is answered as an unknown task
   without forwarding (7.3).
6. **An instance opts in** with `tasks = true` in its entry, over `http` only, and on a static
   deployment only for `audience = "person"` (7.4).
7. **Mail's first task is `mail-sync`.** As a task it waits for the pass it asked for and reports
   counts; called directly it is unchanged. Its entry exposes it to the palette and the agent, which
   it does not today (7.4, Q13). The engine serves the tasks profile at 1.0, no held
   command is a task, and cancelling withdraws the task's request without stopping work another
   request waits on (section 8).
8. **No change to `spec/` or to any language's library** (section 10). Loam's interfaces move to
   their next versions (12.1).

## 3. Jobs

Each job is a scenario file in [`scenarios/`](scenarios/), written before the commands below.
They run in Loam's runner (tag `loam-runner`) on a seed the build adds, `f8-base`, which mounts
`mail` over an in-process fixture serving Tasks on the scenario's clock, with the crate's run budget
and retention of one hour each; the hosted one runs on `f8-hosted`. A step with no caller directive
is the person's, at the palette. None runs until built.

| # | Job | File | Tags |
| --- | --- | --- | --- |
| 1 | When I start syncing a large account from Loam, I want to see that it is running and how far it has got, so that I know the import is under way without watching a terminal | [follow-a-long-sync](scenarios/follow-a-long-sync.scenario.yaml) | slice |
| 2 | When I reload Loam, or open it again, while a long sync runs, I want to see that it is still running and follow it again, so that I do not start it a second time | [still-running-after-reload](scenarios/still-running-after-reload.scenario.yaml) | slice |
| 3 | When a sync I started is taking too long or I started the wrong one, I want to stop it and see that it stopped, so that the engine stops fetching for it now | [cancel-a-long-sync](scenarios/cancel-a-long-sync.scenario.yaml) | slice |
| 4 | When an agent that started a long sync in an earlier turn has the task's id, I want it to read the task's state and result by that id, so that it reports the outcome without starting the sync again | [agent-resumes-by-id](scenarios/agent-resumes-by-id.scenario.yaml) | slice |
| 5 | When I start a long command, I want only me, and the agent or app that started it, to read or stop it, and an id that is not mine to look exactly like one that does not exist, so that holding an id grants nothing | [my-tasks-stay-mine](scenarios/my-tasks-stay-mine.scenario.yaml) | |
| 6 | When I start a long command on an instance my team shares, I want no other member to read or stop it, even with its id, so that a shared instance does not share my work's state | [another-person-cannot-read](scenarios/another-person-cannot-read.scenario.yaml) | hosted |
| 7 | When I or an agent ask for a task, I want a command that cannot be one refused with the way to run it, and every other call to stay as it was, so that asking for a task never changes what a command does by surprise | [only-what-can-be-a-task](scenarios/only-what-can-be-a-task.scenario.yaml) | |
| 8 | When the engine restarted while my long command ran, I want to be told Loam can no longer read the task and where the work's own state is, so that I am shown neither a task running for ever nor an outcome Loam does not know | [an-unreadable-task-says-so](scenarios/an-unreadable-task-says-so.scenario.yaml) | |
| 9 | When I come back to Loam after a long sync may have finished while it was closed, I want to learn whether the account is synced now and how its latest pass ended, even once the engine has forgotten the task, so that I neither start it again for nothing nor take it for still running | [finished-while-away](scenarios/finished-while-away.scenario.yaml) | |

**What writing them changed.**

- Job 2 needed a list that answers from Loam's record without reaching every instance, and the
  starter on each row: `task-list` reads the record, and `task-get` reads the instance (6.6).
- Job 5 showed that the instance's owner check does not separate Loam's callers, so the record
  became the owner check (6.2); job 6 showed the same for people on a team instance, so the relay
  keeps its own (7.3).
- Job 7 replaced a first draft in which the kernel made every call to an `optional` command a task:
  `mail-sync` called directly would have changed from "asked, returns at once" to a task envelope.
  Asking became explicit (`task-start`).
- Job 8 added the entry's `task_state`, so the refusal names the command that reads the work's own
  state. The review showed that its first code, `TASK_LOST`, claimed what `-32602` does not say;
  job 9, added after the review, is the case it got wrong, and the record now keeps a finished
  state it read (6.4, 6.5).

**What a scenario cannot express here.** A reload and an instance's restart are not steps: the
build adds two directives to Loam's runner, `[reload]` and `[restart: <instance>]` (9.3); Loam
closed for an hour and a half is a `[reload]` with the clock advanced. The shell's indicator, its
"Run as a task" action and its polling rate, the desktop app quit and opened again, a confirmation
not shown, a `tasks/get` sent to the relay's route by hand, and the engine's own behaviour as a task
are tests (section 12). Two codes no file shows: `HOST_LOAM_TASK_REQUIRED`, since no Mail command
declares `required` (T-K6), and `RATE_LIMITED` at a bound (T-K8).

**Walking the paths.** After the review the author walked the nine jobs in the three seats of the
`afd` skill's jobs-first step 6: as the person (a first long import, a day of syncs, Loam closed
over lunch, a mistaken start), as the job list against the owner's words, and as a calling agent
with no skill installed. That walk found what the review did (no way for a person to start a task;
the finished-while-away case) and two more: the person cancelling a task their agent started (now
job 5's last steps) and an agent reading a finished task after the instance dropped it (job 4's last
step). **An author's walk is not the one step 6 asks for: readers who did not write the jobs still
have to walk them** before the build starts; the owner's review, or a reviewer briefed for it, does
that. The re-check of `f950ea227` was the first such walk: it found that `mail-sync` was exposed to
neither the person nor the agent, that job 9 promised the task's own ending where only the latest
pass's is known, that a cancelled task did not say whether its pass went on, and that an agent
refused a person's task had no way forward (15.2).

**Checks, 2026-12-08.** `node scripts/check-doc-scenarios.mjs` validates the nine files. The
dry run and coverage report of the jobs-first reference, with the four `task-*` commands,
`mail-sync` and `mail-status` drafted and the five codes of 6.7: every drafted command is used, no
command is called that is not drafted, and `HOST_LOAM_TASK_REQUIRED` and `RATE_LIMITED` are
untested, as above.

## 4. Options

### 4.1 The mount's Tasks surface

| Option | What the mount carries | For | Against |
| --- | --- | --- | --- |
| **A. `tasks/get` and `tasks/cancel`** (recommended) | A call may declare the extension; `getTask(id)` and `cancelTask(id)`. Never `tasks/update`, never an elicitation capability | The least the jobs need: state, cancel and resume by id. Works with profile 1.0 and 1.1 servers alike, since Loam never declares elicitation, so no server asks in a task it started. Two relay methods to own-check | A held command cannot be a task. A list of tasks is Loam's to keep |
| B. A plus `tasks/list` | A list from the instance | Finds tasks Loam forgot | AFD's tasks profile serves no `tasks/list` (`spec/tasks.md` names three methods), so it is a change to the shared contract in three languages. With one token for every Loam caller, the instance would list every caller's tasks together, which job 5 refuses |
| C. Full 1.1 | A plus `tasks/update` answering a question, form elicitation declared, the kernel showing the question in its own confirmation | A held command could run as a task and ask the person in it | Loam already asks before it sends a held command (`approvals = "shell"`, phase 5's 7.2), so two ways to ask the same person would meet. The relay would forward answers and own-check a third method. No Mail job needs it: Mail's held commands return at once |
| D. No protocol: a Loam wrapper over each app's own commands | Nothing new on the mount; an entry names, per command, the commands that read and stop its work (Mail: `mail-operation-show` and `mail-operation-cancel`) | Works on every lane today; durable across an engine's restart | A convention per app, not MCP Tasks; a sync pass has no id to read; the deck and video apps would each invent theirs. The L3 need and #3572 ask for AFD's Tasks |

Mail's operations keep D's shape whatever is chosen: an operation's id, show, cancel and resume are
the engine's and survive its restart, which a task does not.

### 4.2 How a caller asks for a task

| Option | For | Against |
| --- | --- | --- |
| **`task-start { command, input }`** (recommended) | A command's result never changes shape; a person at the palette, an agent and an app ask the same way; the refusal for a command that cannot be a task has its own code | One more command, and a call that names another command, so it must meet every check of that command's own call (6.3) |
| An option on the call (`_meta["dev.loam/task"]`, or `client.call(name, input, { task: true })`) | No new command for starting | A result of two shapes for the same command; the palette has no place for the flag; an agent's tool description must explain it |
| The kernel makes every call to an `optional` command a task | Nothing to ask | `mail-sync` called directly would change (job 7) |

No shell command has a CLI or MCP surface (`SHELL_EXPOSE`), and the `task-*` commands do not add
one; in F8 they are not on the desktop's inbound endpoint either (6.7).

## 5. The mount

### 5.1 What `MountTransport` gains

`MountTransportV4`, in kernel interface 8:

```ts
interface MountTransport {
	// …as today, and:
	/** `tools/call` declaring the Tasks extension: a `CreateTaskResult`, or the inline result if the server ran it inline. */
	callToolAsTask?(name: string, args: unknown, signal?: AbortSignal, meta?: Record<string, unknown>)
		: Promise<{ task: McpTaskInfo } | { result: McpToolCallResult }>;
	/** `tasks/get`, declaring the extension. */
	getTask?(taskId: string, signal?: AbortSignal): Promise<McpTaskState>;
	/** `tasks/cancel`, declaring the extension. */
	cancelTask?(taskId: string, signal?: AbortSignal): Promise<void>;
}
```

`McpTaskInfo` is `CreateTaskResult`'s task (`taskId`, `status`, `createdAt`, `ttlMs`,
`pollIntervalMs`); `McpTaskState` is `tasks/get`'s answer, the same with `statusMessage`,
`lastUpdatedAt` and, once finished, `result` or `error` (AFD's `DetailedTask`). All three are
optional: a lane that lacks them cannot start a task (`HOST_LOAM_TASK_NOT_SUPPORTED`). Every other
request is sent as today, without the extension, so an `optional` command called outside
`task-start` runs inline (T-K10).

**JSON-RPC errors.** A JSON-RPC error stays a refusal, `MOUNT_RESULT_INVALID`, as today, with two
exceptions, the only places a lane reads the error's numeric code:

- `-32602` on `getTask` or `cancelTask` rejects with `MountRefusal('MOUNT_TASK_UNKNOWN')`, "the
  instance does not answer for this id", which the kernel reads as 6.5 says;
- `-32021` on `callTool` rejects with `MountRefusal('MOUNT_TASK_REQUIRED')`, which the kernel answers
  as `HOST_LOAM_TASK_REQUIRED` (6.3).

Both join the kernel's mount refusal codes; neither is ever a command's error. The relay's own
unknown-task answer (7.3) is a JSON-RPC `-32602` too, so the browser lane reads it the same way.
Each lane is tested for both (T-K6, T-K7).

### 5.2 Per lane

- **Desktop** (`mount-desktop.ts`). An entry with `tasks = true` opens MCP 2026-07-28. Today
  `era: 'modern'` is also the lane's `approvals: true`, so F8c splits them: the era is one option and
  the approval another, set only for `approvals = "shell"`, so an entry that only allows tasks never
  claims to carry a person's approval. The three methods add
  `extensions: { "io.modelcontextprotocol/tasks": {} }` to that request's
  `io.modelcontextprotocol/clientCapabilities`; every other request keeps `{}`. The Rust host
  changes nothing: it carries one message at a time, and `era.rs` already puts `taskId` in
  `Mcp-Name`. An instance that does not speak the modern era is opened with `initialize`, as today,
  and its lane reports no task support.
- **Browser** (`mount.ts`). The SDK client declares capabilities for a whole connection, so the
  mount opens a second `StreamableHttpTransport` with `tasks: true` and `mode: 'modern'`, lazily,
  used only for the three methods; the first keeps everything else. On the modern era both are
  stateless, so the second costs one `server/discover`. When the first negotiated a 2025 era the
  extension is not defined, the second is never opened, and the mount reports no task support.
  (The alternative, a per-request declaration in AFD's transport, is a client change this does not
  need.)
- **Hosted relay.** The browser mount as above, through the relay (section 7).

## 6. The kernel

### 6.1 The record

A table `task` in the kernel's own store, behind the store interfaces: the browser's IndexedDB,
on a static deployment and on the hosted lane alike (the hosted page's kernel runs over IndexedDB;
only the server's own commands write to `loam-host`'s SQLite), and the Rust host's SQLite file on
the desktop. A record is found again in the same browser profile or desktop, not from another.

| Field | Holds |
| --- | --- |
| `id` | `tsk_` and 26 characters of base32 from a cryptographic random source (130 bits) |
| `scope` | The call's scope, as every record carries |
| `person` | The person the call was for |
| `startedBy` | Who started it (6.2) |
| `instance`, `command`, `mutation` | The mounted instance, the command's name in Loam, and whether its catalog says it is a mutation |
| `upstream` | The upstream id, absent while `starting`. Never in a result, the journal or a model's context |
| `state` | `starting`, `working`, `input_required`, `completed`, `failed`, `cancelled` or `unreadable` |
| `statusMessage` | The last one read, cut to 256 characters, kept as the instance's text |
| `createdAt`, `lastReadAt`, `finishedAt` | As read |
| `upstreamExpiresAt` | When the instance stops keeping the task: its `createdAt` plus the `ttlMs` it announced, tightened when a read finds it finished |
| `expiresAt` | When Loam drops the record: 24 hours after `task-start` (6.4) |
| `pollIntervalMs`, `cancelRequested` | As read, and whether a cancel was sent |

It keeps no input and no result: the input is in the journal's entry for `task-start`, and the
result stays the instance's, read when asked (Q8).

### 6.2 Who reads and cancels

A record's `startedBy` is fixed when it is written:

| Caller of `task-start` | `startedBy` |
| --- | --- |
| The person, at the palette or through the shell's own surface (a call through no app) | `person` |
| An agent: the copilot's agent for the person and each agent member | `agent:<CallOptions.agent>`: `shell-agent`, or the member's `agt_` id |
| A specialist the copilot delegated to | `agent:<CallOptions.agent>` of the agent that delegated: the specialist acts within its agent's turn, and the agent reads the task later |
| An app instance | `app:<instance>` |

An outside agent on the desktop's inbound endpoint is not a caller in F8: the `task-*` commands are
not served there (6.7).

A task is read, listed or cancelled only by:

- the person it was started for, at the shell, whoever started it: the person's list shows every
  task started for them, and the person can cancel any of them (job 5);
- a later call by the same person and the same `startedBy`, in any turn or conversation (job 4);

and only while that caller may still enter the record's scope and reach its instance, as a direct
call of the command would be checked now (a person removed from the project, or an instance no
longer listed for it, reads nothing). Any other caller, an id that was never made and a dropped
record get the same `NOT_FOUND`, byte for byte (T-K3). An agent asked about a task the person
started is such a caller: its way forward is the work's own state, the command's `task_state`, which
`NOT_FOUND`'s suggestion and the command list point to (6.7), never the task. Cancelling asks no more than reading, as
`spec/tasks.md` says of `tasks/cancel`, since it withdraws work; on Mail it withdraws only the
task's own request (8.1).

### 6.3 Starting

`task-start` decides in this order, each refusal being the one a direct call of the named command by
the same caller would get, unless it says otherwise. Nothing is confirmed, and nothing is sent,
before the command is known to be one that can be a task (job 7, T-K1).

1. **The command.** It exists for the caller and is exposed to the caller's interface
   (`COMMAND_NOT_FOUND`, `COMMAND_NOT_EXPOSED`). A shell command, or a worker app's, is
   `HOST_LOAM_TASK_NOT_SUPPORTED`.
2. **The caller's grants.** An app's `calls` grant names the instance and the command, and the
   command's entry exposes it to `apps` (`CALL_NOT_GRANTED`, phase 5's 7.5). This is the grant
   check on every lane. The creating call then carries `dev.loam/caller`, as a direct call does, and
   the hosted relay decides it as it decides a direct call: it checks the grant again only for a
   command the entry exposes to `apps` alone (`host/src/relay/decide.ts`), never for one also
   exposed to the palette or the agent (7.3). A
   specialist's declared tools name the command, as `afd-call` would be held to them (the refusal a
   direct call by that specialist gets).
3. **The scope.** The instance is listed for the scope's project, and the input's project is pinned
   (phase 2's 9.2).
4. **Whether it can be a task.** Its instance's entry says `tasks = true`, its lane has the three
   methods on the modern era, its catalog's `task` (6.7) is `optional` or `required`, its entry has
   no `preview` and its catalog no `approval: 'required'`. Otherwise
   `HOST_LOAM_TASK_NOT_SUPPORTED`, whose suggestion names the command to call directly.
5. **Autonomy and confirmation.** For an agent, autonomy is decided for the named instance and
   command, by the rows its direct call would read (phase 4's 4.1: `mail/mail-sync`, then its
   wildcards), never by `task-start`'s own: a `shell/*` or `shell/task-start` row neither admits
   what the named command's row holds nor holds what it admits, since `task-start` adds no effect of
   its own. Then Loam's own confirmation of a destructive command, naming the command and its
   input, not `task-start`. A confirmed
   `task-start` sends that command with that input as the creating call.
6. **The bounds** (6.4): `RATE_LIMITED`.
7. **The record, then the call.** The record is written `starting`, without an upstream id; a store
   that cannot write it fails the call, and nothing is sent. The kernel then sends `callToolAsTask`
   within the mounted call's 60 s.

Then:

- **A `CreateTaskResult`** whose `taskId` is a string of 1 to 128 characters and whose `ttlMs` a
  safe non-negative integer: the record becomes `working`, with the upstream id, before
  `task-start` answers `{ task }`. A store that cannot write that cancels the upstream task once and
  fails the call; a `CreateTaskResult` that is not well formed does the same with
  `MOUNT_RESULT_INVALID`.
- **An inline answer** (the server ran it inline after all): the record is deleted, a failure is
  `task-start`'s failure as the direct call's would be, and a success is `{ result }`, the
  command's `CommandResult`, parsed as a direct call's, with no task.
- **A lane failure** deletes the record and fails with the lane's code.
- **A `starting` record left behind** by a reload, a closed tab or a crash during the call becomes
  `unreadable` at the kernel's next start, list or read once it is older than the 60 s: Loam cannot
  tell whether the instance started the work, and it has no id to read or cancel. Such a task, if
  it exists, runs on the instance up to its run budget, counted against its bounds (13).

A command that declares `required`, called directly, is answered by its server with `-32021`; the
kernel answers `HOST_LOAM_TASK_REQUIRED`, whose suggestion and `recovery` name `task-start` (T-K6).

### 6.4 How long a record lives, and how many

`upstreamExpiresAt` is the instance's: its `createdAt` plus the `ttlMs` it announced, tightened when a
read finds the task finished (`spec/tasks.md`: the retention after it finished). Past it the kernel
sends nothing for the task, and a record that was not finished becomes `unreadable`. `expiresAt` is
Loam's: 24 hours after `task-start`, whatever the instance does, so the state Loam last read, and in
particular a finished one, outlives the instance's retention (job 4's last step). A record past
`expiresAt` is dropped when it is next listed or read, and at the kernel's start. On Mail's engine,
with the run budget of 8.1, the instance keeps a task at most 7 hours.

Two bounds, each failing `task-start` with `RATE_LIMITED` (retryable), whose suggestion names
`task-list`:

- **8 running records a person on one instance.** Every Loam caller on the desktop, and every
  person on a team instance, reaches the instance as one owner, whose store allows 32; 8 leaves room
  for others. The relay holds the same bound for each person (7.3), since the page's kernel is the
  person's own; its rows stop counting when it reads them finished, when the instance answers
  `-32602` for them, and when they expire, so a record the kernel holds `unreadable` is not still
  running at the relay for long.
- **32 records a person in a workspace.** A 33rd drops the person's oldest finished or unreadable
  record to make room, and is refused when every one is running.

The instance's own bound answers `RATE_LIMITED` the same way. It counts finished tasks too, and the
crate makes room by dropping the owner's oldest finished one; with one owner for many callers, that
can be another caller's, or another person's, finished task. Loam then still shows its state if it
read it finished, and `unreadable` if not (Q11).

### 6.5 Reading

`task-get` answers from the record, without a request, in four cases:

- **`starting`:** the record as it stands, with no `result`, until 6.3 makes it `unreadable`.
- **Running and read less than `pollIntervalMs` ago:** the record as last read (T-K4).
- **Finished and past `upstreamExpiresAt`:** a `completed` or `failed` record has no `result` and
  carries the warning `HOST_LOAM_TASK_RESULT_GONE`, whose message says the instance no longer keeps
  the result and names the entry's `task_state` command; a `cancelled` one is as read.
- **`unreadable`, or running and past `upstreamExpiresAt`:** the latter becomes `unreadable` there
  and is settled (below). Either fails with `HOST_LOAM_TASK_UNREADABLE`, as below. Every answer for
  an `unreadable` record is that one failure, from `task-get` and `task-cancel` alike, however and
  whenever it became so, and none sends a request (T-K7).

Otherwise, a finished record within the instance's retention included, since its result is not
kept, it sends `getTask` with the upstream id, within 10 s (the discovery deadline,
`DISCOVERY_DEADLINE_MS`). Then:

- `working` and `input_required`: the record takes the state, `statusMessage` and times.
  `input_required` cannot arise from Loam's calls, which declare no elicitation; if a server reports
  it, the task is shown as waiting on a question Loam cannot answer, with a suggestion to cancel it.
- `completed`: `result` is the command's `CommandResult`, parsed exactly as a direct call's result
  is (`parseMountedResult`: labels, taint, budget), a failed result included (T-K9).
- `failed` (a JSON-RPC error): `result` is a failure, `MOUNT_RESULT_INVALID`, as a direct call's
  JSON-RPC error is today.
- `cancelled`: no `result`.
- **`MOUNT_TASK_UNKNOWN`** (the instance answers `-32602`, or the relay does for it):
  - on a record Loam had read finished (its store dropped it early, or it restarted), `task-get`
    succeeds from the record as a finished record past `upstreamExpiresAt` does, with the
    warning (job 4);
  - on any other record, the record becomes `unreadable`, and `task-get` fails with
    `HOST_LOAM_TASK_UNREADABLE`, not retryable: Loam can no longer read the task, which finished
    more than the instance's retention ago, was dropped by its store, or was lost when it restarted,
    and Loam cannot tell which, so it says neither that the work runs nor that it ended. The
    suggestion names the entry's `task_state` command for that command when it has one (Mail:
    `mail-status`, whose `work.sync.running` and `work.sync.last` say whether a pass runs now and
    how the latest pass ended, which may be a later pass than the task's), and otherwise says to
    read the app's own state (jobs 8 and 9).
- A lane failure (`MOUNT_UNREACHABLE`, `MOUNT_TIMEOUT`, …) fails `task-get` with that code, and
  the record is unchanged.

`task-cancel` sends `cancelTask` for a running record and sets `cancelRequested`; for a finished one
it sends nothing and answers the record unchanged. `MOUNT_TASK_UNKNOWN` on it is read as on
`task-get`: a record read finished is answered unchanged, any other becomes `unreadable` and fails
with `HOST_LOAM_TASK_UNREADABLE`. An `unreadable` record, and one past `upstreamExpiresAt`, is
answered as on `task-get`, without a request: a finished one unchanged, any other with
`HOST_LOAM_TASK_UNREADABLE`. A cancel withdraws the task, not necessarily its work: on Mail, the
cancelled task's last `statusMessage` says whether its pass stopped or goes on for another request
(8.1, job 3).

**Settling.** The first time a record becomes finished or `unreadable`, the kernel journals an
internal command, `task-settle { task, instance, command, state }`, as `run-settle` is journaled
(never the upstream id or a result), whether `task-get`, `task-cancel`, `task-list` or the kernel's
start made the change. Events are projected from the journal, so `projectEntry` gives a
`task-settle` of a mutation's task the instance's `mount-mutated` event, once, in every finished
state and in `unreadable`: a cancelled or lost mutation may still have changed the instance's state
(Mail keeps what a stopped pass fetched), so a native plugin catches up (T-K11). `task-start`'s
own entry is `task-start`'s, holding the command and input, and projects nothing for the instance,
since nothing has been done there yet.

### 6.6 Polling, and no push

- **The shell** reads each of the person's running tasks it shows, with `task-get`, every
  `max(pollIntervalMs, 2 s)`, doubling after each read that changed nothing up to 30 s, and only
  while the page is visible (on the desktop, while the window is). It stops at a finished or
  unreadable state. Nothing is read in the background, and nothing is pushed: the extension sends
  no notification for a task, and Loam adds none.
- **An agent** reads with `task-get` when it chooses. The result carries `pollIntervalMs`, and the
  command's description tells a model to wait that long; a faster read is answered from the record.
- **After a reload** the kernel holds nothing in memory: `task-list` answers from the record, as last
  read, and the shell resumes reading each running task by `task-get`. That is "resume by id": the
  record holds the id, and the instance still knows it until its retention ends or it restarts
  (6.5).

### 6.7 The commands

Shell commands in the domain `task`, which a worker app's domain may no longer take
(`SHELL_DOMAINS_V2`, 12.1). Each has `SHELL_EXPOSE`: the palette, so the person can call it, and
the agent interface. An app reaches them through its port's list: `appCallable` gains the four for
an app whose manifest has a `[[calls]]` table, in `APP_CALLABLE_SHELL_COMMANDS_V4`. They stay out
of `DESKTOP_MCP_COMMANDS` in F8: D138 serves no mounted instance's command on the desktop's inbound
endpoint, and `task-start` runs one. Serving tasks there is a follow-up, not a part of F8 (13): it
would amend D138 and need an inbound-caller check in 6.3, a `startedBy` of
`agent:<CallOptions.agent>` for each named inbound client (`loam-inbound-<client>`), and the
endpoint's labels on task results.

The catalog says which commands can be one: `CatalogCommandV1` gains `task?: 'optional' |
'required'`, recorded by `discoverInstance` from `afd-detail`'s top-level `task` (`never` and
absent record nothing). A journaled catalog without it predates it and means no task, as with
`replaced` (#1673). `CommandSummary` gains the same field and the entry's `taskState` (7.4), so the
agent's command list tells a model which commands `task-start` takes and which command reads each
one's work, and `task-start`'s and `task-get`'s descriptions say to look for them. A plain MCP
instance (`plain-mcp.ts`) records none: it runs no task in F8.

| Command | Input | Result | Errors | Jobs |
| --- | --- | --- | --- | --- |
| `task-start` | `command` (a mounted command's name), `input` (an object, default `{}`) | `{ task }`, `task` as `task-list`'s row, `working`; or `{ result }` when the server answered inline (6.3) | The direct call's refusals; `HOST_LOAM_TASK_NOT_SUPPORTED`, `RATE_LIMITED` | 1–9 |
| `task-get` | `task` (Loam's id) | `{ task, result? }`, `result` the command's `CommandResult` once `completed` and while the instance keeps it; the warning `HOST_LOAM_TASK_RESULT_GONE` after | `NOT_FOUND`, `HOST_LOAM_TASK_UNREADABLE`, a lane's code | 1–6, 8, 9 |
| `task-list` | `state` (`running`: `starting`, `working`, `input_required`; `finished`: `completed`, `failed`, `cancelled`; `unreadable`), `instance`, `command`, `limit` (1–100, default 50), `cursor` | `{ tasks, nextCursor? }`, newest first, from the record alone: `id`, `instance`, `command`, `state`, `statusMessage`, `startedBy`, `createdAt`, `lastReadAt`, `finishedAt`, `expiresAt`, `pollIntervalMs`, `cancelRequested` | `VALIDATION_ERROR` for a cursor it did not give, as `run-list` answers | 2, 4, 5, 7, 8, 9 |
| `task-cancel` | `task` | `{ task }`, `cancelRequested: true` while it runs; a finished task unchanged, with its state | `NOT_FOUND`, `HOST_LOAM_TASK_UNREADABLE`, a lane's code | 3, 5, 6 |

`task-start` and `task-cancel` are mutations, neither destructive. The journal records both as it
records any command, and `task-settle` as 6.5 says. `task-get` and `task-list` are reads and are
not journaled; a task's result is not journaled again when read. Every `statusMessage` is the
instance's words: the copilot's taint reads `task-get`'s and each `task-list` row's as the record's
instance's content (`mountWordsOf`), as it reads a completed `result` (T-K9).

| Code | Meaning | Retryable | Suggestion |
| --- | --- | --- | --- |
| `NOT_FOUND` | No such task for this caller (unknown, someone else's or dropped, alike) | No | Use `task-list` to see your tasks (`recovery: { kind: 'call', command: 'task-list' }`). For work you did not start, read its command's `task_state` command, which the command list shows |
| `HOST_LOAM_TASK_NOT_SUPPORTED` | This command cannot run as a task here | No | Call `<command>` directly |
| `HOST_LOAM_TASK_UNREADABLE` | Loam can no longer read this task, and never saw it finish | No | Read `<task_state>` for whether the work runs now and how its latest run ended, before starting it again with `task-start` |
| `HOST_LOAM_TASK_REQUIRED` | This command runs only as a task | No | Start it with `task-start` (`recovery: { kind: 'call', command: 'task-start' }`) |
| `RATE_LIMITED` | Too many tasks held (6.4) | Yes | Use `task-list`, and wait for one to finish |

`NOT_FOUND` and `RATE_LIMITED` are the catalog's. The three new codes, and the warning
`HOST_LOAM_TASK_RESULT_GONE`, take the `HOST_LOAM_` prefix that `spec/error-codes.md` asks of a
host's new codes: `TASK_NOT_FOUND` is already Loam's Tasks app's code for a to-do item, and
`TASK_LOST` Umbel's, with another meaning.

## 7. The lanes

### 7.1 Desktop

Mail's lane. The engine sees one owner, the token the entry names (an approver token, plugin
specification 12.2); the kernel's record (6.2) separates Loam's callers. The record is in the
desktop's SQLite store, so a task survives a reload and Loam quitting, as long as the engine keeps
running (`loam-mail serve` is the person's own process). A `stdio` instance cannot opt in (7.4): its
process is stopped when its mount closes.

### 7.2 Browser, on a static deployment

The page reaches `mounts/<instance>/mcp` through the deployer's own proxy, which holds the
credential. The record is in that browser's IndexedDB. Allowed only for `audience = "person"` (7.4):
on a team instance without the relay, every member reaches the instance as one principal and
nothing between them could keep a task to its person.

### 7.3 Hosted relay

Phase 6's 8.1 step 6 changes for an entry with `tasks = true`:

1. **Accepted.** `tasks/get` and `tasks/cancel`, each on MCP `2026-07-28` with the Tasks extension
   declared, an `id` (a string or a safe integer), and `params.taskId` of 1 to 128 printable
   non-whitespace ASCII characters (`/^[\x21-\x7e]{1,128}$/`, safe for the `Mcp-Name` header);
   anything else is `400 REQUEST_INVALID`. `tasks/update` stays `400 MOUNT_METHOD_REFUSED`, as every
   `tasks/*` method does for any other entry.
2. **Declared, only where it may be.** A page's `tools/call` that declares the extension is forwarded
   with it only when the entry says `tasks = true`, the decision is a command's (step 9's effective
   command, not discovery or a session message), the command's entry has no `preview`, its catalog
   says `task` `optional` or `required` and no `approval: 'required'`, and the message carries no
   approval handle. Because AFD's `StreamableHttpTransport` with `tasks: true` declares capabilities
   per connection (5.2), its `server/discover` probe also carries the Tasks extension; the relay
   accepts the extension on `server/discover` for `tasks = true` entries on MCP `2026-07-28` and
   strips it to `clientCapabilities: {}` when rebuilding the probe so no capability declaration is
   forwarded on discovery. Anything else that declares it is `400 REQUEST_INVALID`, and nothing is
   forwarded. The rebuilt request's `clientCapabilities` is then
   `{ extensions: { "io.modelcontextprotocol/tasks": {} } }`, and nothing else: never an
   elicitation capability.
3. **Bounded.** At most 8 unexpired rows a person on one instance whose last state is running
   (6.4); a 9th is the relay's marked `429 RATE_LIMITED`, which the kernel's mount codes gain. A
   row stops counting as step 6 says.
4. **Recorded.** For a task-declaring `tools/call` the relay reads the whole answer, JSON or the
   stream up to its one response, before it sends a status. A `resultType: "task"` answer is
   checked (`taskId` a string of 1 to 128 characters, `ttlMs` a safe non-negative integer) and
   recorded before it passes back: a row `(instance, SHA-256 of the upstream id, person, scope,
   command, caller, state, expires_at)` in the hosted server's store. `scope` is the scope step 9
   decided, `command` the effective command, `caller` the `dev.loam/caller` app or none, and
   `expires_at` from the answer's `ttlMs`, capped at 24 hours. Deleting an account deletes its person's
   rows, and a task still being created then leaves none (D184, #5678). An answer that fails the check, or a
   row the relay cannot write or whose account it cannot read, is `502 MOUNT_RESULT_INVALID`, after one `tasks/cancel` upstream when
   the id is usable. An inline answer passes back as a `tools/call`'s does.
5. **Owner-checked and decided again.** For `tasks/get` and `tasks/cancel`, the relay looks the row
   up by the id's hash. No row, an expired row or another person's row is answered by the relay
   itself with the extension's unknown-task error (JSON-RPC `-32602`), and nothing is forwarded
   (R-T3). The relay then decides the row's command, in the row's scope, for the row's caller, as
   it would decide a `tools/call` of it now: membership and `decideAccess` for that scope, the
   instance's project listing, the instance enabled, and the command's exposure, by `decide.ts`'s
   rule for any call: the caller's `calls` grant is checked only for a command the entry exposes to
   `apps` alone, and a command also exposed to the palette or the agent, as `mail-sync` is, passes
   on that exposure, its grant being the kernel's check (6.3 step 2). A refusal is the same
   `-32602`, so the row never outlasts access. Otherwise it
   forwards with the deployer's bearer and `Mcp-Name` set to the id, under the same deadline and
   size rules as a `tools/call`.
6. **Answered.** The answer passes back by step 15's allow-list, and a `tasks/get` answer's
   `result`, a `CallToolResult`, goes through the same rewrite as a `tools/call`'s answer, its
   approval tokens read and scrubbed there, nested as it is. A new `ttlMs` moves `expires_at`, a
   finished state marks the row finished, and the instance's `-32602` for the row's id marks it
   ended, since nothing will read it again; either way it no longer counts for step 3's bound
   (R-T8).
7. **Journaled** as a forwarded call, with no task id, as a forwarded read is recorded with no URI.

The page's kernel keeps its own record as well (6.1), for 6.2's rule among one person's callers,
in that browser's IndexedDB. So the upstream id is in the person's own browser, where using it
still needs the person's session and step 5; the relay's SQLite holds only its hash. If the relay
fails between the instance's answer and the row, the task runs unread by anyone until its `ttlMs`
ends, counted against the instance's bounds.

### 7.4 The entry

Phase 1's entry gains two keys, in the deployment file and in a plugin manifest's `[engine.mount]`
alike:

- `tasks = true` on a mounted instance: the deployer lets Loam start and read its tasks. `loam
  deployment check` refuses it with `DEPLOYMENT_TASKS_UNAVAILABLE` on `transport = "stdio"`, and on
  `audience = "team"` unless the deployment is hosted.
- `task_state = "<command>"` on a command's table: the command that reads the work's own state, named
  in `HOST_LOAM_TASK_UNREADABLE`'s suggestion, `HOST_LOAM_TASK_RESULT_GONE`'s message and the
  command's `CommandSummary.taskState` (6.7). It must be
  a read the same entry exposes to the same interfaces.

The plugin manifest's reader admits both (`PLUGIN_ADMITTED_KEYS_V1`: `tasks` in `/engine/mount`,
`task_state` in `/engine/mount/commands/*`), and so does the desktop's mirror of it
(`plugin_schema.rs`, `plugin_validate.rs`). Mail's `loam-plugin.toml` (and its entry, plugin
specification 12.3) gains `tasks = true` and:

```toml
[engine.mount.commands."mail-sync"]
expose = { agent = true, palette = true }
task_state = "mail-status"
```

The `expose` line is new exposure, not a restatement. `mail-sync` is a mutation in no table, and
`flagsOf` (`kernel/src/apps/mounted.ts`) exposes such a command to nothing; a named command takes
its table's `expose` alone, so naming it for `task_state` without `expose` would still leave it
unexposed. Without the line, `task-start mail-sync` fails at 6.3 step 1 with `COMMAND_NOT_EXPOSED`
for the person and every agent, and job 7's direct call does too. With it, the person and the
copilot can also call `mail-sync` directly, as an agent's mutation under its autonomy row. Exposing
a mutation that was exposed to nothing was the owner's decision: decided 2026-12-08 (Q13). `apps`
stays out (9.2).

## 8. The engine

### 8.1 What changes

- **`TaskOptions`.** `with_callers_identified_by_hook()`, so that each token is a caller over HTTP
  (3.3 says so; the code does not yet); `with_allow_input(false)`, profile 1.0 (8.3);
  `with_max_run_ms(6 hours)`; `with_poll_interval_ms(2 000)`; the crate's retention of one hour.
- **The 60 seconds move out of the context hook.** `serve.rs` sets each call's 60 s in its context
  hook, `context.with_timeout(call_ms)`, and a task's run keeps a timeout the hook set
  (`router.rs`), so a task would end in `TIMEOUT` at 60 s. F8b sets it as the server's default
  instead, `McpServer::with_default_timeout_ms(Some(call_ms))`: an inline call keeps its 60 s, and a
  task's run is held to its run budget (E-T2).
- **`mail-sync` declares `task: optional`.** Called as a task on a server (`is_task()`), it asks
  for the pass as today and then waits for the pass that serves its request to end, without holding
  the store. While it waits, it reports each step with `report_progress` in ids and counts only
  (`account 1: 12400 of 98000 headers, 3100 bodies`), never a name, subject or address. It completes
  with `{ work: "sync", account, finished: true, outcome }`, `outcome` the pass's ending as
  `mail-status`'s `work.sync.last` gives it.
- **The wait ends before the run budget.** One minute before it, the task completes with
  `finished: false` and the counts so far, and a suggestion to read `mail-status` or start another
  task: the pass goes on. A task never ends in the crate's `TIMEOUT` while the work is fine.
- **Cancel withdraws the task's request.** Requests merge, so a pass may serve several: tasks, a
  direct `mail-sync`, or the scheduled pass of every account. A task's cancellation withdraws its own
  request and ends the task `cancelled`. The pass stops at its next step only when nothing else waits
  on it: no other task, no direct request merged into it, and it is not the scheduled pass. Before
  the task ends, it reports one last `statusMessage` saying which (`account 1: cancelled; the pass
  stopped`, or `account 1: cancelled; the pass goes on for another request`), which the cancelled
  task keeps, since the crate keeps a progress message reported before the task finishes. What was
  fetched stays. A stopped pass of one account leaves `everyAccountDueAt` as it was; a stopped pass of
  every account sets it five minutes on, as any end of one does (Q5).
- **Unchanged.** `mail-sync` called inline, over MCP or at the command line, answers at once as
  today; the command line never runs a task. No other command declares a task (Q4).

### 8.2 Amendments to the engine's specification

Applied by the build step F8b, not here:

- **3.2, "A call's limits".** After "Each command a call runs, on either route, has a 60-second
  deadline": "set as the server's default, not in its context hook, except for a command the server
  runs as an MCP task (step F8b), whose handler is held to the task's run budget, six hours; the
  call that creates the task, and every `tasks/get` and `tasks/cancel`, are answered within the 60
  seconds."
- **3.3.** "Each token is a distinct caller" gains: "Loam reaches the engine with one token, so
  every task Loam starts has that one owner, and Loam keeps who started each
  (`tasks/spec.md`, 6.2, linked)."
- **9.1, the work.** Gains: "A pass records whether a direct request merged into it, and which tasks
  wait on it; a task's cancel withdraws its request, stops the pass only when nothing else waits
  on it and it is not the scheduled pass, and leaves the task a last status saying whether the pass
  stopped or goes on (`tasks/spec.md`, 8.1, linked)."
- **11, `mail-sync`'s row.** Notes gain: "Step F8b: `task: optional`; as a task it waits for its pass
  and reports counts (`tasks/spec.md`, 8.1, linked)."
- **11, the paragraph after the list.** Replaced by: "`mail-sync` alone declares task support
  (step F8b). The engine serves the `tasks` profile at 1.0 (`TaskOptions::with_allow_input(false)`):
  under 1.1, the crate's default with its in-memory store, a held command may be a task that asks
  its person through `input_required` and `tasks/update`, which Loam's mount neither forwards nor
  answers, so no held command declares a task, and one that did would stop the engine's build. The
  command line always runs inline. Every other long piece of work stays the server's, read by its
  state: a rebuild through `mail-status`, an operation through its id."
- **17.** "Task support on any command, until Loam has a surface for tasks (L3)" becomes "Task
  support on any command but `mail-sync`".

### 8.3 Why profile 1.0

Under 1.1 the crate would build, and advertise `tasks` 1.1, while no lane of Loam's could answer a
question asked in a task: Loam declares no elicitation (5.1, 7.3), so the server would never ask
and would end a held task with `APPROVAL_REQUIRED` instead. Pinning 1.0 says what is true, and turns
a later mistake (a held command marked `optional`) into a build failure, not a task that cannot
finish. `with_inline_gated_tasks` (#4050) is the other way to serve such a command, inline; it is
not needed while none declares a task.

## 9. The shell's surface

### 9.1 What the person sees

Until F8e the person starts a task at the palette, with `task-start`'s form, and reads and stops it
with `task-list`, `task-get` and `task-cancel` there; the jobs' person steps are those calls.
Proposed for the owner's design review (#4075 carries `needs:ux`), on Loam's kit and `loam-design`:

- **Run as a task.** A command whose catalog says it can be a task gets a second action in the
  palette, beside running it: Run as a task, which opens the command's own form and calls
  `task-start` with it. A command that is `required` has only this one.
- **An indicator** in the top bar while the person has a running task: a count. It opens a panel.
- **The panel** lists the person's tasks newest first: the app, the command's title, who started it,
  its `statusMessage` as plain text, how long it has run, its state, and Cancel while it runs. A
  finished task stays until its record ends, its result shown while the instance keeps it. An
  unreadable task says Loam can no longer read it, claims no outcome, and links its `task_state`
  command.
- **On finishing,** while the page is visible, a notification to the person through the existing
  `notification-push`, naming the app and the command. None when it is not visible: nothing reads
  in the background.

### 9.2 Mail's app

Not needed for the jobs: the palette and the shell's panel serve them. Mail's app may later start
its own sync with `task-start` and find it again with `task-list { instance: "mail", command:
"mail-sync", state: "running" }`; for that, the app's `[[calls]]` would have to gain `mail-sync` and
the entry would have to expose `mail-sync` to `apps`, neither of which it does today. That is the
app amendment's to decide.

### 9.3 Loam's runner

Two directives for the scenario runner (`kernel/scenarios/directives.ts`): `[reload]`, which starts
the page again before the step (a new kernel over the same store in the kernel's units, a page
reload in Chromium and on the desktop), and `[restart: <instance>]`, which stops and starts a
fixture instance before the step, emptying its task store. The fixture drops a finished task one
hour after it finishes, as the crate does.

## 10. The shared contract and parity

- **`spec/`.** Nothing changes. Loam is a client of the tasks profile as it stands; what it adds
  (the record, the owner rule among its callers, the relay's row) is Loam's. Its codes are host
  codes (6.7).
- **The four languages.** Nothing changes. Mail's engine uses the Rust crate's existing options.
  TypeScript's client is used as it is (5.2).
- **If the owner chooses B**, `tasks/list` would be a change to `spec/tasks.md` and to TypeScript,
  Python and Rust (C++ serves no tasks), and beyond SEP-2663. **If C**, nothing in `spec/` changes
  (1.1 exists in all three), but the relay forwards a third method and Loam answers elicitation.

## 11. Security

- **An id grants nothing by itself.** Loam's id is checked against the caller (6.2); the relay's row
  against the person, and the row's scope, command and caller against what that person may call now
  (7.3); the instance's owner check against the token. An id that is not the caller's is answered as
  one that does not exist, at each layer.
- **The upstream id stays below the kernel.** Not in a result, the journal, `task-settle`, a model's
  context or the relay's store (a hash there), so a transcript or a log cannot be used to read a
  task by another route (T-K2, R-T5). It is in the kernel's own store: the desktop's SQLite, or the
  person's browser, where using it on the hosted lane still needs the person's session.
- **`statusMessage` is the instance's text.** Shown as plain text, never markup, cut to 256
  characters, and given to a model as a result of that instance is, with its labels and taint, in
  `task-get` and `task-list` alike. Mail's are counts only (8.1).
- **No new authority.** `task-start` meets every check a direct call does, an app's `calls` grant and
  a specialist's tools included (6.3), so a task is never a way around exposure, a grant, scope,
  autonomy or a confirmation. A held command is never a task, and the relay refuses the extension on
  one, or on a call that carries an approval (7.3).

## 12. Build plan, acceptance and tests

### 12.1 Steps

| Step | Builds | Runs |
| --- | --- | --- |
| F8a | This specification, after the owner's review | `check-doc-scenarios` |
| F8b | The engine (8.1) and its specification's amendments (8.2) | `loam-plugins.yml`; E-T1 to E-T6 |
| F8c | The kernel's record, commands and `task-settle` (section 6); kernel interface 8: `MountTransportV4`, `APP_CALLABLE_SHELL_COMMANDS_V4`, `CatalogCommandV1.task`, `CommandSummary.task` and `taskState`; `SHELL_DOMAINS_V2` with `task`, in the manifest's catalogs and the desktop's Rust mirror; the desktop lane and its era split (5.2); the mount refusal codes (5.1); the entry's keys in the deployment file, the plugin manifest's reader, the desktop's mirror and Mail's `loam-plugin.toml` with `mail-sync`'s table (7.4); the runner's directives (9.3); the seed `f8-base`; Loam's phase 1 entry table and `architecture.md`'s persistence list gain their lines | Loam's suite; T-K1 to T-K13, T-D1 to T-D4; every `loam-runner` scenario but the hosted one |
| F8d | The browser lane (5.2) and the relay (7.3), the seed `f8-hosted`; phase 6's 8.1 step 6 amended | R-T1 to R-T8; `another-person-cannot-read` |
| F8e | The shell's surface (9.1), after the owner's design review | T-U1 |

F8b comes first, since T-D1 runs the real engine. F8c and F8d each add a line to Mail's status
when they start, as the status file's rules say.

An installed worker app that already holds the domain `task` meets `SHELL_DOMAINS_V2` at its next
install or boot check, with the refusal any reserved domain gets, and stays refused until its author
renames the domain. None in this repository does: Loam's Tasks app holds `tasks`.

### 12.2 Acceptance

- Every scenario in [`scenarios/`](scenarios/) passes in Loam's runner: the `slice` ones by F8c's
  merge, the hosted one by F8d's.
- Every test below passes, and every suite that passed before still passes: an inline call is
  unchanged on every lane (T-K10).
- The engine's specification carries 8.2's amendments, and the documents 12.1 names carry their
  lines.

### 12.3 Tests

**The kernel** (units, with a fixture lane):

- **T-K1** `task-start` decides in 6.3's order: exposure, an app's `calls` grant and a specialist's
  tools, scope and pin, whether it can be a task, autonomy, destructive confirmation; each refusal
  equals the direct call's; a command that cannot be a task raises no confirmation and sends nothing
  (the fixture's log, the confirmation list); a confirmed `task-start` sends the confirmed input.
  Autonomy is the named command's: with `mail/mail-sync` at `ask` and `shell/*` at `act`, an
  agent's `task-start mail-sync` asks, and with them the other way round it does not.
- **T-K2** The record is written `starting` before the request leaves, and `working` before
  `task-start` answers; the id's form; a `starting` record left by an interrupted call becomes
  `unreadable` after 60 s; the upstream id appears in no result, journal entry or copilot context (a
  scan of all three).
- **T-K3** Owner matrix: person, `shell-agent`, an agent member, a specialist and an app, each
  reading, listing and cancelling its own and the others'; the person reads and cancels
  all of theirs; unknown, dropped and someone else's id give the same error, compared whole; a person
  removed from the record's project reads nothing.
- **T-K4** The shell reads at `max(pollIntervalMs, 2 s)`, backs off to 30 s, and only while visible;
  a `task-get` inside `pollIntervalMs` sends nothing (the fixture counts requests).
- **T-K5** Deadlines: `getTask` and `cancelTask` at 10 s, `callToolAsTask` at 60 s; a silent fixture
  gives `MOUNT_TIMEOUT` and leaves the record unchanged.
- **T-K6** On each lane, a `required` command called directly gives `HOST_LOAM_TASK_REQUIRED` from
  the lane's `MOUNT_TASK_REQUIRED`; through `task-start` it runs.
- **T-K7** On each lane, `-32602` gives `MOUNT_TASK_UNKNOWN`: on a running record, `unreadable` and
  `HOST_LOAM_TASK_UNREADABLE` from `task-get` and `task-cancel`; on a record read finished, its state
  without `result` and `HOST_LOAM_TASK_RESULT_GONE`. Past `upstreamExpiresAt` nothing is sent; past
  `expiresAt`, `NOT_FOUND` and no record. A record already `unreadable`, read again by `task-get`
  and by `task-cancel`, and a running record past `upstreamExpiresAt`, give the same
  `HOST_LOAM_TASK_UNREADABLE`, compared whole, and send nothing (the fixture counts requests).
- **T-K8** A 9th running record on one instance, and a 33rd in all with none finished, give
  `RATE_LIMITED`; a 33rd with one finished drops it; an instance's `RATE_LIMITED` passes through.
- **T-K9** A completed result is parsed as a direct call's: labels, taint and budget; `failed` gives
  `MOUNT_RESULT_INVALID`; a working `task-get`'s and each `task-list` row's `statusMessage` taint the
  copilot's context as the instance's words.
- **T-K10** A call to an `optional` command outside `task-start` declares no extension, on each lane
  (the fixture records each request's `_meta`).
- **T-K11** `task-settle` is journaled once per record, at the first finished or `unreadable` state,
  whichever command found it, and projects `mount-mutated` for a mutation's task in each such state,
  and nothing for a read's; a replay projects the same.
- **T-K12** Exposure: the person's `task-*` calls at the palette; an app with a `[[calls]]` table
  reaches them and one without gets `CALL_NOT_GRANTED`; a worker app's manifest claiming `task` is
  refused.
- **T-K13** The catalog: `afd-detail`'s `task` recorded in `CatalogCommandV1` and shown in
  `CommandSummary` with the entry's `taskState`; `mail-sync` exposed to the palette and the agent by
  its table and to nothing without it; a journaled catalog without it means no task; a plain MCP instance's command is
  `HOST_LOAM_TASK_NOT_SUPPORTED`.

**The desktop:**

- **T-D1** Against `loam-mail` on its scripted IMAP server: `task-start mail-sync` over the `http`
  lane, `Mcp-Name` carrying the upstream id on `tasks/get`, read to `completed`.
- **T-D2** Loam quit and opened again while the task runs: `task-list` shows it, `task-get` reads it.
- **T-D3** `tasks = true` on a `stdio` instance, and on a team instance of a static deployment, are
  refused by `loam deployment check`; `tasks` and `task_state` are read from a plugin manifest by
  both readers.
- **T-D4** An entry with `tasks = true` and no `approvals` opens the modern era and its lane does not
  say `approvals: true`; the kernel releases nothing through it.

**The relay:**

- **R-T1** `tasks/get` and `tasks/cancel` are accepted only for `tasks = true`; `tasks/update` and the
  other methods stay refused.
- **R-T2** The rebuilt request declares the extension only when the page's did and step 2 allows it,
  and never an elicitation capability.
- **R-T3** Bo's `tasks/get` and `tasks/cancel` with Ada's upstream id, sent straight to the route,
  are answered `-32602` by the relay and never reach the fixture (its log); so are Ada's once she is
  removed from the row's project on an instance listed for several, and an app's, for a command
  exposed to `apps` alone, once its `calls` grant no longer names the command.
- **R-T4** The row is written before any status is sent, holds a hash, the scope, the command and the
  caller, moves with a new `ttlMs`, ends at 24 hours at most; each request has `relay_timeout_ms`; a
  malformed `taskId` or `ttlMs` is `502` after one cancel.
- **R-T5** No upstream id in the relay's journal, logs or store; `scanSecrets` clean.
- **R-T6** A task-declaring `tools/call` of a command with a `preview`, with `approval: 'required'`,
  carrying an approval handle, or of discovery, is `400 REQUEST_INVALID`, and nothing is forwarded.
- **R-T7** A completed `tasks/get` answer whose nested result holds an approval token reaches the
  page scrubbed, as a `tools/call`'s does.
- **R-T8** A person's 9th running row on one instance is `429 RATE_LIMITED`, and another person's
  first is not; a row the instance answered `-32602` for, and an expired row, no longer count, so
  the 9th then passes.

**The engine:**

- **E-T1** Over HTTP with an agent's token on MCP 2026-07-28 declaring the extension, `mail-sync`
  becomes a task; its `statusMessage` holds ids and counts only; it completes with the pass's
  outcome; without the extension it answers at once as before.
- **E-T2** A task is not stopped at 60 seconds, and an inline call still is; with a short test
  budget, the wait ends before it with `finished: false` while the pass goes on.
- **E-T3** A task's `tasks/cancel` stops a pass that serves it alone, at its next step, keeping what
  was fetched; a pass another task, a direct request or the schedule waits on goes on, and only the
  task ends `cancelled`; `everyAccountDueAt` is unchanged by a one-account stop. The cancelled
  task's last `statusMessage` says the pass stopped in the first case and goes on in the second.
- **E-T4** A task started with token A is unknown to token B.
- **E-T5** The contract advertises `tasks` 1.0; a held command declared `optional` stops the build
  (a test registry).
- **E-T6** After a restart the task is unknown and `mail-status` still reports the work.

**The surface:**

- **T-U1** In Chromium and on the desktop: Run as a task on a command that can be one and not on
  one that cannot, the indicator's count, the panel's rows, Cancel, an unreadable row, a
  `statusMessage` holding markup shown as text, and the kit's accessibility checks.

## 13. Out of scope

- Asking a person inside a task (option C), and any held command as a task.
- `tasks/list` (option B).
- A task for a command of Loam's own, of a worker app, or of a plain MCP instance: only an AFD
  mounted instance's commands.
- Keeping a task's result in Loam: its state is kept 24 hours, its result only as long as the
  instance keeps it (Q8).
- Finding a hosted task again from another browser or device: the record is in the browser (Q9).
- Reading or cancelling a task Loam never recorded: one whose `starting` record or relay row was not
  written runs on the instance, unread, until its run budget ends.
- Reading tasks in the background, or any push.
- Tasks on a `stdio` instance.
- Tasks for an outside agent on the desktop's inbound endpoint: a follow-up, which would amend D138
  (6.7).

## 14. Questions for the owner

1. **The mount's surface.** Decided by the owner, 2026-12-09: A, only `tasks/get` and
   `tasks/cancel` (4.1), as recommended. It is the least that serves the jobs, works with any
   profile, and leaves B and C open. Confidence: high.
2. **How a task is asked for.** Decided by the owner, 2026-12-09: the `task-start` command (4.2),
   at the palette for the person until F8e's Run as a task, as recommended, so no command's result
   changes shape. Confidence: high.
3. **The engine's profile.** Decided by the owner, 2026-12-09: pin 1.0 (8.3), as recommended, since
   no lane answers a question in a task. The alternative is the crate's 1.1 default with no held
   command declaring a task. Confidence: high.
4. **Mail's first tasks.** Decided by the owner, 2026-12-09: `mail-sync` alone, as recommended. The
   operation commands already have ids, show, cancel and resume that outlive the engine's restart,
   so a task would add a second handle on the same work; add one later if a job needs it.
   Confidence: medium.
5. **What cancelling a sync means.** Decided by the owner, 2026-12-09: withdraw the task's own
   request and stop the pass only when nothing else waits on it (8.1), as recommended; background
   sync carries on at its usual time. The alternative, stopping the pass whatever waits, lets one
   task's cancel end another's sync and the schedule's. Pausing an account's sync would be a new
   state of the engine's. Confidence: medium.
6. **Static deployments.** Decided by the owner, 2026-12-09: `tasks = true` only for
   `audience = "person"` there, and for a team instance only through the hosted relay (7.4), as
   recommended. Confidence: high.
7. **The person's surface.** Decided by the owner, 2026-12-09: 9.1's Run as a task, indicator,
   panel and notification on finishing, designed under `loam-design` before F8e, as recommended.
   This is the design decision the issue's `needs:ux` asks of you. Confidence: medium.
8. **A finished task's result.** Decided by the owner, 2026-12-09: keep the state Loam read for 24
   hours, not the result, as recommended; the result stays the instance's, an hour after finishing
   on Mail, and the app's own state says how the work ended. Keeping results would put an
   instance's content in Loam's store under a new retention rule. Confidence: medium.
9. **Hosted tasks across browsers.** Decided by the owner, 2026-12-09: a hosted task is found again
   only in the browser that started it, in F8, as recommended. Finding it from another device would
   put the record in the server's store through a server command, a larger change. Confidence:
   medium.
10. **The domain's name.** Decided by the owner, 2026-12-09: keep `task`, the protocol's word, and
    title the commands "background task" in the palette, as recommended, though Loam's Tasks app
    has `tasks-*` beside them. The alternative is a domain no app uses, such as `job`, at the cost
    of the protocol's word. Confidence: low.
11. **The bounds.** Decided by the owner, 2026-12-09: 8 running tasks a person on one instance and
    32 records a person (6.4), as recommended, since every caller shares an instance's 32. A team
    instance with more than four busy people can still meet the instance's bound; its deployer can
    raise it. Confidence: medium.
12. **The jobs.** Decided by the owner, 2026-12-09: keep the nine jobs of section 3 in the
    recommended order as numbered, with 1 to 4 as the first slice and 9 next. Confidence: medium.
13. **Exposing `mail-sync`.** Decided by the owner, 2026-12-08: expose it to the agent and the
    palette, as recommended. The recommendation was: name `mail-sync` in Mail's mount with
    `expose = { agent = true, palette = true }` (7.4). Today it is a mutation exposed to nothing, so
    neither the person nor the copilot could start it as a task, and every job fails; the line also
    lets both call it directly. It only asks the engine for a pass, which merges with any other and
    sends nothing outward, and an agent's call still meets its autonomy row (6.3 step 5). The
    alternative, `palette` alone, keeps the copilot off it and loses job 4. Confidence: medium.

## 15. Review, 2026-12-08

### 15.1 The two reviews of `e5a937bb2`

Two independent reviewers read `e5a937bb2` (Claude Opus 5.5, findings 1 to 15; Gemini 4 Neon,
findings 16 to 32), recorded with `scripts/findings.mjs`. All 32 were checked against the code and
are valid; 18, 23, 25 and 32 repeat 15, 3, 4 and 6.

| Findings | Fix | Where |
| --- | --- | --- |
| 1, 14 | `-32602` claims neither "lost" nor "running": `unreadable`; the record kept 24 hours with the finished state it read; job 9 added; job 4 and job 5 gained steps | 6.1, 6.4, 6.5, jobs 4, 5, 9, Q8 |
| 2, 3, 23 | Eligibility decided before any confirmation; the `calls` grant, the specialist's tools and the scope pin (phase 2's 9.2) in order | 6.3, T-K1, job 7 |
| 4, 16, 25 | The person starts at the palette, then Run as a task; `SHELL_EXPOSE`, `appCallable`, `APP_CALLABLE_SHELL_COMMANDS_V4`; 4.2 corrected | 2, 4.2, 6.7, 9.1, T-K12 |
| 5 | A `starting` record before the call is sent | 6.3, T-K2 |
| 6, 32 | 8 running a person on one instance, in the kernel and the relay; the shared bound stated | 6.4, 7.3, Q11, T-K8, R-T8 |
| 7, 19 | The hosted record is in the browser's IndexedDB; the relay's row in SQLite | 1, 6.1, 7.3, 11, Q9 |
| 8, 21 | Answers through the rewrite, nested results scrubbed; the extension forwarded only for an eligible command with no approval | 7.3, R-T6, R-T7 |
| 9, 31 | Kernel interface 8 and its lists; `SHELL_DOMAINS_V2` and an existing holder; the desktop's manifest mirror and era split; the browser's second transport `modern` | 5.1, 5.2, 12.1, T-D4 |
| 10 | `NOT_FOUND` and `HOST_LOAM_` codes | 6.7 |
| 11 | The plugin manifest's reader and Mail's `loam-plugin.toml` | 7.4, T-D3 |
| 12 | `mail-sync` is in neither the app's `calls` nor `apps` exposure | 9.2 |
| 13 | Cancel withdraws the task's request | 8.1, 8.2, Q5, E-T3 |
| 15, 18 | `MOUNT_TASK_UNKNOWN` and `MOUNT_TASK_REQUIRED` from the lanes; `task-cancel` on `-32602` | 5.1, 6.5, T-K6, T-K7 |
| 17, 28 | `CatalogCommandV1.task` from `afd-detail`, `CommandSummary.task`; `startedBy` for every caller | 6.2, 6.7, T-K13 |
| 20 | The relay's row holds the decided scope, command and caller, re-decided on each request | 7.3, R-T3 |
| 22 | The 60 s move out of `serve.rs`'s hook | 8.1, 8.2, E-T2 |
| 24 | `mount-mutated` through `task-settle` in the journal | 6.5, T-K11 |
| 26 | The whole answer read and the row written before a status; `taskId` and `ttlMs` checked | 7.3, R-T4 |
| 27 | Taint for `task-list` and a working `task-get` | 6.7, T-K9 |
| 29 | `task-start`'s inline answer is `{ result }` | 6.3, 6.7 |
| 30 | `tasks/update` in 1.0; `everyAccountDueAt` | 1, 8.1, E-T3 |
| 32 | `task-list`'s filter names its states | 6.7 |

### 15.2 The re-check of `f950ea227`

A focused re-check (Claude Opus 5.5, `high`, findings 33 to 44), which also walked the nine jobs as
a fresh reader. All 12 were checked against the code and are valid.

| Findings | Fix | Where |
| --- | --- | --- |
| 33 | `mail-sync`'s table gains `expose = { agent = true, palette = true }`: an unnamed mutation is exposed to nothing (`flagsOf`); the new exposure is the owner's | 1, 2, 7.4, Q13, T-K13, job 4 |
| 34 | `task-*` stay out of `DESKTOP_MCP_COMMANDS`, as D138 holds; the inbound endpoint is a follow-up | 4.2, 6.2, 6.7, 12.1, 13, T-K3, T-K12 |
| 35 | `startedBy` is `agent:<CallOptions.agent>`; a named inbound client's would be its own | 6.2, 6.7 |
| 36 | A relay row the instance answers `-32602` for, or an expired one, no longer counts | 6.4, 7.3, R-T8 |
| 37 | Every answer for an `unreadable` record is the one failure, without a request | 6.5, T-K7 |
| 38 | Job 9 asks whether the account is synced now and how its latest pass ended | 3, 6.5, 6.7, job 9 |
| 39 | A cancelled task's last `statusMessage` says whether its pass stopped or goes on | 6.5, 8.1, 8.2, E-T3, job 3 |
| 40 | Autonomy is the named instance's and command's, never `task-start`'s | 6.3, T-K1 |
| 41 | The relay checks a `calls` grant only for a command exposed to `apps` alone; the kernel checks it on every lane | 6.3, 7.3, R-T3 |
| 42 | `NOT_FOUND`'s suggestion and `CommandSummary.taskState` point an agent to the work's own state | 6.2, 6.7, 7.4, T-K13, job 5 |
| 43 | Job 5's seed installs `mailapp` with its own `[[calls]]` table, which does not name `mail-sync` | job 5 |
| 44 | Findings 24 and 25 swapped back | 15.1 |
