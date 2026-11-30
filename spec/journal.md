# Command journal

Profile: `journal`. This page belongs to the `journal` profile of the
[contract registry](./registry.md): an implementation that does not claim the profile need not
implement it. An implementation claims it when it can record a journal and replay one.

A journal is an ordered, append-only record of executed commands. It is used to reproduce an
agent session, to turn a recorded session into a regression test, and to audit who ran what, in
what order and with what result. The golden fixture is [`wire/journal.jsonl`](./wire/journal.jsonl).

TypeScript (#273), Python (#425), Rust (#426) and C++ (#427) implement it. Rust records with
a registry-level recorder (`CommandRegistry::set_journal`) instead of a middleware: Rust
middleware cannot change the context the handler sees, so the recorder sits after validation
and outside every middleware, and its tape holds what the middleware read as well.

## File format

A journal file is [JSON Lines](https://jsonlines.org/): UTF-8, one JSON object per line, each
line ending in `\n`. Readers skip blank lines and accept `\r\n`. A line that is not JSON, or not
an entry, is an error that names the line number. The conventional extension is `.jsonl`.

Entries are in increasing `seq` order. `seq` starts at 1 and is assigned by the sink, so a journal
reopened after a restart continues its numbering. Gaps are allowed (a recorder may skip calls).

## Entry

Keys are camelCase. Optional fields that are not set are omitted, never `null`.

| Field | Type | Required | Meaning |
|---|---|---|---|
| `seq` | integer ≥ 1 | yes | Position in the journal |
| `timestamp` | string | yes | When the call started, ISO 8601, from `context.clock` |
| `traceId` | string | no | `context.traceId` |
| `idempotencyKey` | string | no | The call's idempotency key ([idempotency](./idempotency.md#the-journal)), a derived one as derived. Every language records it |
| `command` | string | yes | The command name |
| `input` | JSON | yes | The validated input the handler received |
| `actor` | object | no | The caller: `kind` (`human`, `agent`, `service`, `script` or `test`), and `id`, `label` and `onBehalfOf` when set. No other actor field is kept |
| `contextDigest` | object | yes | `hash`, and `interface` when set (below) |
| `context` | object | no | The values of the [declared context fields](#declared-context-fields) marked `journal: true` that the call had, by field name. Omitted when there are none |
| `contextOmitted` | string[] | no | The names of such fields whose value was too large to keep or has no canonical JSON form, sorted. Omitted when there are none |
| `outputBudget` | integer ≥ 1 | no | The call's effective [output budget](./output-budgets.md#b8-the-journal). Omitted when the call had none |
| `result` | `CommandResult` | yes | The result, `metadata` included (the shapes in [`wire/`](./wire/README.md)) |
| `durationMs` | number | yes | Duration of the call through the rest of the middleware chain |
| `tape` | object | no | The clock and random values the handler read (below). Omitted when it read none |

### Context digest: no secrets

A journal never stores a value from the command context outside an allowlist: the actor (as
`actor`), the interface (as `contextDigest.interface`), the trace ID (as `traceId`) and the
declared context fields marked `journal: true` (as `context`, below). Auth sessions, tokens,
headers, cookies and every other context value are left out.

`contextDigest.hash` is `sha256:` followed by the lowercase hex SHA-256 of the canonical JSON
(object keys sorted at every depth as JavaScript sorts strings, by UTF-16 code units, no
whitespace, and numbers as JavaScript's `JSON.stringify` writes them) of:

```json
{"actor": <actor or null>, "interface": <string or null>, "keys": [<names>], "traceId": <string or null>}
```

`keys` is the list of the names of the other context keys that have a value, sorted the same way
(by UTF-16 code units, so a name with a character beyond U+FFFF sorts before one with a character
from U+E000 to U+FFFF, unlike in UTF-8 byte or code point order). A key holding `null` has no
value, declared as a context field or not, so its name stays out (a declared field holding `null`
is not journaled either: [context fields](./context-fields.md)). Every language names the
context's timeout `timeout` and its approval evidence `approval` there, as TypeScript does, whether
the context holds them as its own members or as ordinary keys. Only the
names enter the hash, never the values, so a secret cannot be recovered from the journal even by
guessing. The engine's own `dispatchId` ([dispatch](./dispatch.md#the-dispatch-id), I4) is not
one of them: its name never enters `keys` and its value is not recorded, so a call hashes as it
did before the id existed, unless the host had a context key of that name of its own. When the entry has `context` or `contextOmitted`, the hashed object gains the same
members with the same values, and the names they hold leave `keys`:

```json
{"actor": …, "context": {"scope": …}, "contextOmitted": ["space"], "interface": …, "keys": [<names>], "traceId": …}
```

When the entry has `outputBudget`, the hashed object gains `"outputBudget": <n>` the same way, and
the context key that holds the effective budget leaves `keys`. An entry with `idempotencyKey` hashes
the same way: the hashed object gains `"idempotencyKey": <key>`, and the context key that holds it
leaves `keys`. An entry without any of them hashes
exactly as before, so existing journals and fixture lines keep their hashes. (#3169 changed which
names some languages put in `keys`: a key holding `null` (TypeScript, Rust, C++), the timeout and
approval members (Rust, C++), and an `approval` or `timeout` held as an ordinary key while the
member is unset (Python). A hash written before it is not recomputed the same there; nothing compares the two.) Two calls with the same hash had the same allowlisted values and the same context shape.
Replay does not compare hashes: the replaying surface builds its own context. Hashes compare only
within one implementation, because the context key names (`clock`, `random` and the rest) differ
between languages.

Inputs and results are recorded as they are. A command that takes or returns a secret (a password
argument, an issued token) declares `secret: true` ([command metadata](./command-metadata.md#fields)),
and a recorder never records a call to it unless the host also gave the recorder `redact`, which
must remove the secret: a `filter` alone never admits it, so a host's own filter cannot drop the
protection by accident. The recorder reads the declaration from the command the engine runs, not
from its name, and gives `redact` that answer with each record. A recorder that cannot read it (one
outside the execution engine, such as a client's own middleware, or one a handler runs itself on
its own context) records no call without `redact`. A middleware that wraps the recorder passes it
the engine's `next` unchanged, or composes it with the binding's own middleware composer, so the
declaration stays readable.
A secret call left unrecorded inside a recorded call reads neither of the parent's taped sources,
and the tape of every recording layer around it is marked `truncated`, so their replays cannot
restore every value. Those sources are each call's own: recording a call, or keeping one off tape,
never changes the clock or random source that a concurrent call on the same context object reads,
so a secret call's values reach no sibling's tape. Where an implementation cannot tell whose read a
value is (Python, on a thread that carries no context variables), the read takes neither call's
sources and every recording running on the context is marked `truncated`. A secret call that
starts there cannot tell which call running on another thread it is nested in, so it counts as
nested in each of them: while it runs, a read in their dispatches reaches no tape and marks their
recordings `truncated`. One handed, with no context variables, back to its parent's own thread
(for example, `loop.run_in_executor` followed by `asyncio.run_coroutine_threadsafe` back to the
parent's loop) is an accepted exception in Python (#3171): on that thread it cannot be told apart
from a concurrent sibling without truncating every sibling on the loop. To keep the parent's
ancestry across a thread hop and hand-back, carry context variables with `asyncio.to_thread` or
`contextvars.copy_context().run`.
The engine keeps every call to a `secret` command off its recording parents' tapes itself, with or
without a recorder in its own chain, and a parent's tape refuses a read taken inside a secret call
nested below it, whatever source the read came through (a host's own source wrapping a recording
one), except a read a handler takes on a thread that carries no context variables (Python), or
where `AsyncLocalStorage` is missing (a browser) or a callback loses its store (TypeScript). A
recorder of that very call, put on by another recorder in its chain, keeps its tape whole: those
reads are the secret call's own, for `redact` to drop. So does a recorder in another engine that
serves the call by running it again in its own chain, when that engine says it continues the call
(Python's `afd.core.continued_dispatch`); a call it runs in turn is nested, not continued.
While a secret call runs, a read in the dispatch of a recorded call it runs inside (work that call
started before it, such as a worker) cannot be told apart from the secret call's own: it reaches no
tape, and that recording is marked `truncated`, except when ancestry is lost on the Python
bare-thread hand-back to the parent's own loop above (#3171), where a worker the parent started can
still record a read taken for the secret call on the parent's tape without `truncated`.
The flag
covers the call itself: a value it returns that a later pipeline step or a calling handler passes
on is that command's input, recorded unless it too is `secret` or redacted. The default `filter`
also skips commands named `auth-*`, as before, and `filter` and `redact` handle the rest. When a secret is derived from `context.random`, the redaction must drop the tape too: its
random values would rebuild the secret.

### Declared context fields

A host declares context fields ([`context-fields.md`](./context-fields.md)): named, validated
request values such as a workspace scope. The recorder keeps the value of each field declared
`journal: true` that the call had, in `context`, keyed by field name. A field declared without
`journal` (the default) is treated like any other context key: its name enters `keys`, never its
value.

Each kept value is capped at 4096 bytes of UTF-8 canonical JSON (object keys sorted, no
whitespace, numbers as JavaScript writes them). A larger value is left out of `context`, and its name goes in `contextOmitted`, so an
entry stays bounded, the omission is visible, and every value in `context` is the real one.
JavaScript writes `1.0` as `1`, `1e21` as `1e+21` and `-0` as `0`, and an integer beyond 2^53 − 1
as the double it reads (`99999999999999999` as `100000000000000000`).
A value with no canonical JSON form, such as a cycle (only trusted code can set one) or a non-finite
number (a caller's `1e400` reads as one), is left out the same way: recording never fails the call.
[`vectors/journal-context-cap.json`](./vectors/journal-context-cap.json) has values on either side
of the cap.

### Tape: clock and random

The tape holds every value the handler (and the server's own timing of the handler) read from
`context.clock` and `context.random`, in order:

| Field | Type | Meaning |
|---|---|---|
| `clock` | number[] | Required (may be empty). Each `context.clock.now()` reading, in epoch milliseconds. C++ clocks have two readings, `steady_ms()` and `wall_ms()`; both go here, in the order they were read |
| `random` | number[] | Required (may be empty). Each `context.random.next()` value, in [0, 1) |
| `truncated` | boolean | Present and `true` when the handler read more values than the recorder keeps |

Replay feeds the tape back, so the handler sees the same times and the same random numbers on
any surface, with the real clock or a seeded one. A seed alone would not be enough: the random
source is shared across calls, so its state at a given call depends on everything drawn before.

## Calls that end at a deadline

When the engine stops waiting for a handler at a deadline, the caller is given a failure in place
of the handler's result: the command's own deadline (`TIMEOUT`), a batch's (`BATCH_TIMEOUT`) or a
pipeline's (`PIPELINE_TIMEOUT`) ([execution controls](./execution-controls.md)). What the journal
holds for such a call differs by language, as below. In no language does an entry hold the failure
the caller was given or mark the call as cut short; a rule that does is held
([journal seams, S4](../docs/features/complete/journal-seams/journal-seams.proposal.md#s4-abandoned-calls),
[#2725](https://github.com/lushly-dev/afd/issues/2725)). Streams (`STREAM_TIMEOUT`) are not covered
here.

The table covers the engine's deadlines: the command's own wherever the language sets one (in
TypeScript only the standalone server does; its registries have none), and every batch and pipeline
deadline. `DirectClient`'s own `timeout` is covered after it. The same
holds at all three deadlines, for the command, the batch item or the pipeline step whose handler
was running when the deadline passed:

| | At the deadline | When the handler settles later | A handler that never settles |
|---|---|---|---|
| TypeScript | No entry. The engine races the call against a timer outside the recorder, which keeps waiting | An entry, appended then, whose `result` is the handler's result | No entry |
| Python | No entry. The engine cancels the task running the middleware chain, and the recorder does not catch `asyncio.CancelledError` | No entry, unless the handler catches the cancellation: then an entry, appended when it returns, whose `result` is its result, or `COMMAND_EXECUTION_ERROR` (with `record_failures`) when it raises an ordinary exception instead | No entry |
| Rust | No entry. The engine drops the call's future, and the recorder, which runs after the chain in that future, is dropped with it | Cannot happen: the handler's future is gone. Work it spawned is not the call's result and is not recorded | No entry |
| C++ | No entry yet. The engine does not stop waiting: the deadline is on `context.cancellation`, and a handler is never interrupted | An entry, appended when the handler returns, whose `result` is the handler's result. Only after that does the engine see that the deadline passed and give the caller the deadline failure | No entry, and the call itself never returns |

A batch item or pipeline step that had not started when the deadline passed did not run, and in
every language it has no entry. The usual rules still decide whether a late result is recorded: a
failure only with `recordFailures`, so a handler that returns its own failure when it sees the
abort leaves no entry by default. An entry's `timestamp` is when the recorder began recording the
call and its `durationMs` runs from then until the rest of the chain returned to the recorder, as
for any entry; neither is measured from the deadline. A middleware that holds the call before the
recorder starts makes that `timestamp` later than the call's start, and possibly later than the
deadline.

The recorder's own `append` counts against the deadline where the recorder runs inside it. In
TypeScript, Python and C++ it does, so a handler that finished in time followed by a slow `append`
still gives the caller the deadline failure: TypeScript and C++ write the entry once the `append`
returns, and in Python the cancellation reaches the `append`, so whether the entry lands depends on
the sink. Rust records after its command deadline, so there a slow `append` never turns a
finished call into a deadline failure; its batch, pipeline and `DirectClient` deadlines drop the
call's future with the `append` in it, so whether the entry lands depends on the sink, as in
Python.

The surfaces, and the cases that are not a plain deadline:

- **TypeScript:** the standalone server's single calls, batches and pipelines
  (`withCommandDeadlines` puts the command deadline outside every middleware). When a deadline passes
  before the handler starts (a middleware was still waiting, an approval for one), the check in
  front of the handler returns `COMMAND_CANCELLED` and the handler never runs: with
  `recordFailures`, the entry holds `COMMAND_CANCELLED` for a call whose caller was given the
  deadline failure.
- **Python:** `create_server`'s `execute`, batches and pipelines, and `CommandRegistry`. One
  cancellation does not keep the handler's result: when a deadline is armed (the server's default
  or the call's own) and the task running the chain ends cancelled before it passes, because the
  handler raised `asyncio.CancelledError` or let one through from a task it awaited, the caller is
  given `COMMAND_CANCELLED` and the journal has no entry. Cancellation through the call's signal
  after a handler starts is cooperative and keeps the handler's result
  ([execution controls](./execution-controls.md)), so nothing is cut short.
- **Rust:** `CommandRegistry::execute`, and so the MCP server, batches and pipelines, which run
  each item through it.
- **C++:** `CommandRegistry::execute`, `execute_batch` and `execute_pipeline`, and
  `afd::mcp_stdio`. As in TypeScript, a deadline that passes before the handler starts makes the
  check in front of the handler return `COMMAND_CANCELLED`, which the entry holds with
  `record_failures`; the handler never runs, and the caller is given the deadline failure.

`DirectClient`'s own `timeout` is the client's deadline, not the engine's. In TypeScript it races
outside the registry and its middleware, as the server's does, and the table's TypeScript row holds
for it. In C++ it is a deadline on `context.cancellation` like the registry's, and the C++ row
holds. In Python and Rust the client stops waiting at the deadline, as in their rows (Python cancels
its task, Rust drops the call), and it also reads the clock once the registry has returned: a
handler that blocks the thread past the deadline and then returns is recorded with its result, and
the caller is given `TIMEOUT`.

A test in each language pins this, with a handler that waits until the test releases it or, for
the blocking handler, that is still running when the deadline passes:
`packages/server/src/journal-deadline.test.ts`, `python/tests/test_journal_deadline.py`,
`packages/rust/tests/journal_deadline.rs` and `packages/cpp/tests/journal_deadline_test.cpp`.

## Replay

A replayer re-executes entries in `seq` order against a fresh registry (or one reset to the state
the recording started from), and compares each result with the recorded one. For each call it
restores:

- `traceId`, `actor` and `interface` from the entry;
- `idempotencyKey`, when the entry has one, as the call's idempotency key;
- each value in `context`, under its field name. The replaying surface validates it as on any call,
  so a value that no longer validates fails the call. A field the surface no longer declares is
  dropped with a note on the entry, and each name in `contextOmitted` gets a note too;
- `outputBudget`, as the call's output-budget ask (`{ "maxBytes": <n> }`,
  [B8](./output-budgets.md#b8-the-journal));
- a clock that returns the `tape.clock` readings in order, then repeats the last one;
- a random source that returns the `tape.random` values in order, then continues with a seeded
  source.

An entry without a tape gets a clock fixed at its `timestamp` and a random source seeded with
`<seed>:<seq>` (TypeScript's default seed is `afd-replay`).

Each entry is reported as one of:

- `same`: the replayed result equals the recorded one (as JSON, ignoring configured exact paths,
  `metadata.executionTimeMs` by default);
- `different`: the results differ. The report lists each difference with its path
  (`data.items[0].title`), its kind (`changed`, `added` or `removed`) and both values;
- `error`: the replay threw instead of returning a result.

Replay reports divergence; it does not guarantee determinism. AFD restores only the clock and
the random source. Handlers that read time or randomness elsewhere, perform I/O or depend on
global state can diverge, and the report says so. A note marks a tape that ran out or was not used
up, which usually points at the cause.

The tape starts where the recording middleware sits. Replay marks each call, and a recording
middleware in the replayed chain restarts the tape at its own position (and records nothing), so
middleware outside it can read the clock without shifting what the handler gets. Replay through
the same kind of surface, with the same middleware, that recorded the journal: the server reads the
clock twice around each handler for `executionTimeMs`, and those readings are on the tape. Without
a recording middleware in the chain, any middleware that reads the clock or the random source
consumes tape values meant for the handler.

The entry holds the input after validation, and replay validates it again. A schema whose
transform is not idempotent (`z.string().transform(Number)`, a default that depends on the clock)
can make a replayed entry fail validation or differ.

A handler that throws is recorded with the result the server returns outside development mode:
`COMMAND_EXECUTION_ERROR`, "An internal error occurred", never the exception message. Replayed
against a server in development mode, which returns the message, such an entry is `different`.

In TypeScript, if copying a recorded result to JSON throws (for example a throwing getter, circular
reference or `bigint`) or does not produce a `CommandResult` object, `createJournalMiddleware`
reports the error to `onError` and still records a failed entry with `JOURNAL_RESULT_UNSERIALIZABLE`
(never the exception message) while leaving the command's live return value unchanged. When replayed,
`replayJournal` still executes the command and notes that the original result was not captured: an
unserializable replayed result reports `error`, a serializable one reports `different`, and a target
that answers from the recorded entry verbatim matches as `same` with the note.

A handler that calls another command with its own context passes the replay marker on. Only the
first recording middleware restarts the tape, so the nested call reads on from the same tape, as
it did when recorded.

## Fixture

[`wire/journal.jsonl`](./wire/journal.jsonl) is compared byte for byte by the TypeScript test, so
its key order is TypeScript's (the order of the table above). Other implementations should compare
entries as JSON values, not as text. Its first four lines record a todo session without declared
fields. The fifth and sixth declare `scope` (`journal: true`, `meta` `dev.example/scope`, an object
with a string `project`) and `locale` (`meta` `dev.example/locale`, a string, not journaled): the
fifth keeps `scope` in `context` and leaves `locale` in `keys`, and the sixth carries a `scope` too
large to keep, so it lists it in `contextOmitted`. `todo-scope` returns the `scope` it sees, so
replaying the fifth line shows the value was restored.

## Out of scope

- Event sourcing (making the journal an application's source of truth, with state derived by
  replay). Applications can build it on these primitives.
- Determinism beyond the clock and the random source.

The TypeScript CLI replays a journal file with `afd replay <file> --module <path>` (see
`packages/cli/README.md`).
