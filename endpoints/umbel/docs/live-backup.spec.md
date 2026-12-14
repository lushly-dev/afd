# Design: backups while the workspace is live

| Field | Value |
| --- | --- |
| Serves | A deployer on one machine with the embedded store takes `workspace backup` or `store backup` and learns from the result whether anything was serving or writing and what that costs the copy, so they choose between a live backup and stopping writers with the facts in hand |
| Issue | [#4251](https://github.com/lushly-dev/afd/issues/4251), found in step X of the [first hosted install plan](first-hosted-install-plan.md) (epic [#3622](https://github.com/lushly-dev/afd/issues/3622), closed) |
| Replaces | The probe on `t3/umbel-bug-sweep` (`607b1b87b`), sent back on 2026-12-06 ([review comment](https://github.com/lushly-dev/afd/issues/4251#issuecomment-7448994778)). Section 7 answers each of that review's six points |
| Read first | [decisions.md](decisions.md) D66, D214, D224, D240; [phase 6 specification](phases/6-backends/spec.md) sections 4.4 and 6.2; [first-hosted-install.md](first-hosted-install.md) section 6 |
| Decides | **Owner decision (2026-12-12): [D270](decisions.md)**, amending D214 |

## Status

- **State:** merged in [#5204](https://github.com/lushly-dev/afd/pull/5204) ([D270](decisions.md), [#4251](https://github.com/lushly-dev/afd/issues/4251)); approved by the owner on 2026-12-12.
- **Last verified:** 2026-12-14 against `origin/main` at `9f45e255f`.

## 1. What a backup copies today, and in what order

Read from `src/commands/workspace_backup.rs` (`write_backup`, line 281):

1. **The cut, C.** Under the workspace lock (line 308) and every declared space's projection lock, it copies the journal, its closed segments, `projection.pending`, and each space's `events.jsonl`, pending marks and cursors. These files agree with one another.
2. **The rest of `state/`, in sorted path order** (line 334): the state stores `shared/limits`, `shared/nonces`, `shared/person`, `shared/tasks` and `usage/usage` (each copied with `VACUUM INTO`, one at a time), and `journal.ahead.jsonl` byte for byte. Nothing is locked against writers.
3. **Each declared space's stores** (from line 386), physically, through `copy_space` (`src/commands/store_backup.rs:55`). This means `VACUUM INTO` for documents, memory's backup, and the index files under the index writer, all under the space's shared `move.lock` (D240). Documents and memory are separate transactions (phase 6, section 4.4). `store backup` itself no longer copies this way: since phase 6 step 6 it writes a portable space archive through `StoreAdmin::snapshot` (`src/archive/backup.rs:142`).

Each SQLite copy is consistent with itself. The copies are not consistent with one another.

## 2. What a write during the backup costs

A mutation's records fall into two groups.

- **Before the effect.** A required call's intent in `journal.ahead.jsonl` is written before its handler runs (D224). A person or approval decision is spent in `shared/nonces` before the call proceeds (`src/person/service.rs:849`, `src/shared/nonces.rs:190`). A task's row in `shared/tasks` is written when the task starts, before its handler finishes; the implementation confirms this order before relying on it.
- **After the effect.** The journal entry, and the event projected from it, are appended after the handler has written its store (`src/commands/store_check.rs:19`: "the entry is written after the handler returns"). Under D66 the journal is fail-open: an append that cannot take the lock in `journal.lock_timeout_ms` is dropped. The cut itself holds that lock, so a long cut can cause drops.

With today's order, a write that commits between C and its store's copy can be restored in three wrong ways:

1. **Missing journal entry and event.** The store holds the change; the copy's journal and events do not. This is the state D66 already tolerates. `store-check` reports it only for documents (`missing_from_journal`, `src/commands/store_check.rs:105`), only for changes older than 60 seconds (line 21), and never for memory.
2. **An unspent nonce.** `shared/nonces` is copied before the stores. A decision spent after that copy, whose effect reached a store before the store's copy, restores as unspent, so the same decision could be spent again until it expires.
3. **A missing intent.** `journal.ahead.jsonl` is copied before the stores, so a required call's effect can be in the copy without its intent, which D208 forbids.

Costs 2 and 3 come only from the order, and section 3.1 removes them. Cost 1 cannot be removed without a write freeze (section 8), so section 3.3 counts it.

## 3. Design

### 3.1 Copy records made before an effect after the stores

The order becomes: the cut (unchanged), then `shared/limits` and `usage/usage`, then each space's stores, then `shared/person`, `shared/tasks`, `shared/nonces`, and last `journal.ahead.jsonl`. Every effect in a copied store was made by a call whose intent, spend and task row were written before the effect, so they were written before the later copy of their store. A copy can then hold an intent or spend whose effect it lacks. The host already handles that state: an unsettled intent is reported by `JournalHealth::unsettled` for the embedder to reconcile, and a spent decision with no effect is a refused call.

**Records made after an effect are trimmed or named.** Copying last also captures records written after their effect, which may postdate a store's copy:

- **Outcomes in `journal.ahead.jsonl`.** An outcome is appended after the handler returns (`src/journal_policy.rs:956`, D224). Before the first store copy, record the file's length, L. When copying the file last, keep every intent but drop each outcome past L. Such a call then restores unsettled, which `JournalHealth::unsettled` reports, instead of settled with no effect in the copy. An outcome before L was appended after its effect committed, so before any store was copied, and its effect is in the copy.
- **Task completions in `shared/tasks`.** A task's completion and result are written after its handler (`src/shared/tasks.rs:646`). A SQLite copy cannot be trimmed by offset, so this is named instead: a task that completed while the stores were being copied can restore as completed with a result that names a change the copied stores lack. Tasks expire, and the guide says so. Resetting such tasks in the copy is left out (section 8).
- **`shared/limits` and `usage/usage`** stay before the stores, so an effect after their copy has no limit row or usage event in the copy. The cost is an undercount after a restore, and the guide says so.

`journal.ahead.jsonl` is copied up to its last newline, because appends (`src/journal_policy.rs:312`) never take the workspace lock. It keeps the manifest kind `state`, since restore treats `journal` as journal segments (`workspace_backup.rs:796`).

### 3.2 Decision

1. **Live backups are allowed and reported, not refused by default.** Refusing would make `store backup` contradict phase 6 section 6.2's "no write freeze". It would also leave a one-machine deployer two bad choices: downtime for every backup, or no backups.
2. **Count the copied changes whose journal entry is not in the copy** (section 3.3), whoever wrote them: a server, a scheduled CLI job, or a server that started and stopped inside the backup.
3. **Probe for servers separately** (section 3.4), so a server that was running but wrote nothing is still named.
4. **An opt-in strict mode, `requireQuiet: true`** (section 3.5), for a scheduled job that must produce a copy in which every recent change has its journal entry.

### 3.3 Counting unjournaled changes in `workspace backup`

Heads alone are not enough. A write that commits just before C appends its journal entry after C, because the cut holds the lock the append waits for, so a head read at C already includes it. The count is therefore taken on the copy itself, by trace id, as `store-check`'s `missing_from_journal` does (`src/commands/store_check.rs:105`), but without its 60-second filter:

- **H0.** Before requesting the cut's locks, read every declared space's documents head and memory head (`DocumentStore::head`, `store-embedded/src/documents.rs:444`; `MemoryStore::head`, `store-embedded/src/memory/mod.rs:431`) through read-only opens. A store that does not exist yet reads as 0.
- **The count.** After the copies, open each copied database read-only and list its changes with a revision above H0, with their trace ids. Both stores keep one per change (memory's `changes.trace_id`, `store-embedded/src/memory/schema.rs:79, 87`). A change whose trace id is not in the copied journal, or that has no trace id, is counted as `unjournaled` for that store. Its journal entry and event are missing from the copy (section 2, cost 1). Journaled reads and refusals (D230) add no change, so they are never counted.
- A space whose stores first appear after H0 has an H0 of 0, so all its changes are checked.
- **Not counted:**
  - a write that committed before H0 whose journal append was still waiting when the backup began. That happens only while an append is blocked or the journal cannot be written (D224's buffer), a state the doctor's journal checks report;
  - writes that add no change row: `hold_document` (`store-embedded/src/documents.rs:258`) and `forget_record_history` (line 724);
  - changes to the state stores (section 3.1 says what each costs).

  The guide names all three.

### 3.4 Server presence, without touching admission

**One file per process, held by its guards.** Every path that admits a single-mode server takes `acquire_single_serve_guard` (`store-embedded/src/state/mod.rs:107`): `src/surfaces/http.rs:407`, `src/surfaces/mcp.rs:334`, and `Host::mcp_server` (`src/host/helpers.rs:236`), which takes a guard per request and two per task (`packages/rust/src/server.rs:793` and 815). So the presence file belongs to the process, not to one guard. A process-wide registry in `store-embedded`, keyed by the state directory, creates the file when the first guard for that directory is acquired. It counts the live guards, including those held through `Arc` by detached handlers, tasks and the usage writer, and removes the file when the last one drops. A request then costs a counter increment, not a file. `try_lock_no_single_serve` (line 431) registers nothing.

**Creating the file.** Open `state`, `state/locks` and `state/locks/serve` in turn with `O_DIRECTORY|O_NOFOLLOW` through `openat` (creating `serve` with `mkdirat`, mode 0700). This needs a sibling of `open_state_lock_file_nofollow`, which handles one level below `locks/` only. Then:

1. Create `.<pid>-<random>.tmp` in `serve/` with `O_CREAT|O_EXCL|O_NOFOLLOW`, mode 0600 (on Windows, with `FILE_SHARE_DELETE`).
2. Take an exclusive lock on it.
3. Rename it to `<pid>-<random>.lock`. If the rename fails because a sweep removed the temporary name, close it and start again with a new name.

A presence file is therefore never visible under its final name without its lock held.

**Sweeping stale files.** Only a starting server sweeps, after its own file is in place. It sweeps a `.lock` entry it can lock exclusively, and a `.tmp` entry older than one minute it can lock exclusively. Before unlinking, it checks that the name still refers to the inode it locked (`fstat` against `lstat` of the name). It unlinks while holding the lock, then closes. A probe that meets a file being swept sees `WouldBlock` and reports a server. That error is on the safe side: strict mode refuses and can be retried.

**Clean exit.** On Unix, unlink while holding the lock, then unlock and close (matching `lock_guards.rs`'s unlock-before-close pattern). On Windows, release the lock, then delete with POSIX semantics (`FILE_DISPOSITION_POSIX_SEMANTICS`, so the name disappears at once even while a probe holds a handle), then close. Where POSIX semantics are unavailable, use an ordinary delete; the probe's retry below covers the window while the deletion is pending.

**The probe** (`state::probe_servers(state_dir) -> ServerPresence`) never creates or removes anything:

- It opens the three directories as above, without creating any. `NotFound` (`ENOENT`) at any of the three levels (`state`, `state/locks`, or `state/locks/serve`) means `none` (so fresh config-only and pre-`locks` workspaces pass strict mode). Any other error on any of the three (`ELOOP`, `ENOTDIR`, `EACCES`) means `unknown`.
- It skips names beginning with `.`. It opens each other entry with `O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC`, and on Windows with `FILE_FLAG_OPEN_REPARSE_POINT` and `FILE_SHARE_DELETE`. It then checks that the handle is a regular file and not a reparse point. Anything else means `unknown`.
- It tries a shared, non-blocking lock. `WouldBlock` counts a live server. Success means a stale file, and the lock is released at once. `NotFound` means the server has exited, and the entry is skipped. On Windows, `ERROR_ACCESS_DENIED` is retried up to three times, 50 ms apart, rereading the directory each time. If the entry is gone, it is skipped; if it is still there, the answer is `unknown`. Any other error means `unknown`.
- **A shared deployment** is never probed. The caller checks `Workspace::is_shared_deployment` (`src/workspace/mod.rs:432`) first and reports `notApplicable`, because that deployment's servers run on other machines and take no single-serve guard (`src/surfaces/http.rs:517`). `probe_servers` itself cannot tell, and would answer `none`.

The probe never opens `single-serve.lock`, so serve admission and `store-move --state` are unaffected. Two backups probing together take only shared locks and cannot see each other.

Both commands probe at the start and at the end.

### 3.5 Result and strict mode

`live` is added to the **command result only**, not to either manifest. Both `workspace-backup.v1` and `space-archive.v1` are closed schemas (`additionalProperties: false`), and `ArchiveManifest` enforces `deny_unknown_fields` at `store/src/archive.rs:99` (while `workspace-restore` reads its manifest into `Value` at `store_restore.rs:75` / `workspace_backup.rs:710`). Adding `live` to either manifest would break its published v1 schema, and older builds would refuse `space-archive.v1` at deserialization. Carrying it in a manifest waits for a version 2.

```json
"live": {
  "servers": {
    "atStart": { "state": "running", "count": 1 },
    "atEnd": { "state": "unknown", "reason": "state/locks/serve: permission denied" }
  },
  "unjournaled": { "ada": { "documents": 2 } }
}
```

`state` is one of `running`, `none`, `unknown` or `notApplicable`. `count` is the number of server processes, and appears only with `running`; `reason` appears only with `unknown`. `unjournaled` lists only stores with a count above zero, and appears in `workspace backup` only.

Warnings, with codes added to `store::codes`:

- `BACKUP_SERVERS_RUNNING`: a server was running when the backup started (or ended). It never says "during", because presence is sampled at two points only.
- `BACKUP_CHANGES_UNJOURNALED`: "N changes in the copied stores have no journal entry in the backup, so their events are missing too; after a restore, `store-check` reports the document ones that carry a trace id, fall within journal retention, and are over a minute old". This one is measured (`store_check.rs:119, 129`).
- `BACKUP_PRESENCE_UNKNOWN`: the probe answered `unknown`, with its reason, or `notApplicable` in a shared deployment.

**`requireQuiet: true`** refuses at the start with `WORKSPACE_LIVE` (retryable: "Stop every `serve` on this workspace and retry") unless `atStart` is `none`. At the end, it fails with the same code, and removes the backup's directory, if `atEnd` is not `none` or any `unjournaled` count is above zero. The probe at the end is included because a server that starts mid-backup can write state stores the count does not cover. A strict copy therefore has no counted change without its journal entry, and no server was seen at either end. It makes no claim about what section 3.3 lists as not counted. `workspace migrate` (`src/commands/workspace_migrate.rs:226`) passes `requireQuiet: true` when taking its pre-migration backup, so the backup refuses when a live server is detected by the start/end presence probes or unjournaled writes occur during the copy; because those probes do not hold a lock across `collapse::apply` (line 246) or `replace_file` (line 250), and a pre-`#4251` binary holds only `single-serve.lock` with no presence file, operators must still stop older servers and keep servers stopped through migration.

### 3.6 Shared deployments

A shared deployment with a declared space is already refused: `check_shared` (`src/workspace/backends.rs:696`) puts every space on PostgreSQL, and `backup()` refuses PostgreSQL spaces (`workspace_backup.rs:248`, `StoreError::Unsupported`). Add an explicit check before that one, for a shared deployment with no spaces and for a clearer message. Use the same `StoreError::Unsupported` path, so the code is the one already returned, and suggest `store backup` per space plus the deployer's PostgreSQL backup. `workspace-restore` gets the same check.

### 3.7 `store backup`

An archive is one snapshot per store (phase 6 section 6.2). A write after the export is newer than the archive, not a gap in it, and documents and memory are independent stores. So `store backup` gets the presence probe, the `servers` part of `live`, `requireQuiet` on presence alone, and no `unjournaled` count. In a shared deployment, presence is `notApplicable`, and `requireQuiet` refuses. Listing the deployment's live instances from PostgreSQL could replace that later; it is out of scope here. The guide states the per-store guarantee and keeps `store backup`'s archive apart from `workspace backup`'s physical copy.

## 4. Tests

Tests 5 and 6 exercise `probe_servers` and the registry directly, so they go in `store-embedded`'s tests. `umbel.yml`'s `windows` job runs that crate (`.github/workflows/umbel.yml:346`), and it is the only place the Windows protocol is tested. That job runs on a schedule or on demand, so a Windows defect shows there, not on the pull request; the implementation's pull request runs it on demand once. The rest go in `tests/it/` beside the existing backup tests, which run in `umbel.yml`'s `check` job (`.github/workflows/umbel.yml:213`, matrix at lines 151–153: Linux on pull requests, and Linux plus macOS on schedule or manual dispatch; not yet on Windows, lines 308–310). Test 9's PostgreSQL case needs a `backup` entry added to the `backends` job's `tests/it` filters (line 711). Hooks that pause a backup between steps sit behind the existing testkit feature, not `#[cfg(test)]`, which integration tests do not see.

1. **Server running.** A real `serve --http` child: `workspace backup` and `store backup` succeed with `atStart.state = "running"` and the warning. With `requireQuiet`, both refuse with `WORKSPACE_LIVE` and leave no directory. For `workspace migrate`, run against a `config_version = 10` workspace carrying a retired state shape that `collapse::plan` picks up while `serve --http` runs (for example, a v0 cursor file under `state/spaces/<space>/cursors/`): it refuses with retryable `WORKSPACE_LIVE`, leaves the migration inputs unchanged, and leaves no backup directory; a current workspace with nothing to migrate still succeeds with `backup: null` before calling backup (`workspace_migrate.rs:197`).
2. **Unjournaled writes.** A hook after C performs one document write through the host, with no server running (a CLI writer). `unjournaled` is 1 for that space's documents, and 0 for a write made before H0. With `requireQuiet`, the backup fails and removes its directory. Also: a write committed between H0 and C whose append is held until the cut is over counts; a write whose journal append is made to fail (D66) counts; a memory write counts; and a space created after H0 is checked in full.
3. **A server inside the window.** A hook after the first probe starts a server, which writes and stops before the last probe. `atStart` and `atEnd` are both `none`, and `unjournaled` is above zero.
4. **No contention.** While a probe holds its shared lock (a hook pauses it), a new `serve` starts and `store-move --state`'s guard is unaffected. Two concurrent backups both answer `none`.
5. **Presence protocol.** A sweep racing a server's start never leaves the server with an unlinked lock: run it in a loop with a hook between create and rename. A stale `.lock` counts as `none`, and the next server removes it. Many guards in one process make one file, which is removed when the last guard drops, and `count` is 1.
6. **Fail closed.** Missing `state/`, missing `state/locks/`, and missing `state/locks/serve/` each give `none` (covering config-only and pre-`locks` migration workspaces). These give `unknown`, never `none`: an entry the probe cannot open (Unix mode 000, skipped as root and registered as skipped per `maintain-gates`); a symlink in `serve/` or in place of `serve/` or `locks/`; a FIFO, which must not hang; and a directory entry. On Windows, a clean exit during a probe gives `none` after the retry.
7. **Order.** With required policies set, a hook after C runs a required call. The copy holds its intent in `journal.ahead.jsonl`. A required call whose effect commits after its store's copy, with its outcome appended before the ahead file's copy, restores unsettled: its outcome past L is dropped. An approval spent after C whose effect is in the copy restores as spent. A partial last line in `journal.ahead.jsonl` is not copied.
8. **Restore.** Restore test 2's backup, then run `store-check` under a host clock moved 61 seconds past the write (the command reads `context.clock()`, `src/commands/store_check.rs:360`). It reports the one document change with no journal entry. This pins section 2's claim.
9. **Shared deployment.** `workspace backup` and `workspace-restore` refuse a shared deployment with no spaces before touching `state/`. `store backup` reports `notApplicable`, and refuses under `requireQuiet` (in the `backends` job, which has PostgreSQL).

## 5. Documents to change with the implementation

- [first-hosted-install.md](first-hosted-install.md) section 6.1, step 1 becomes: "A backup may be taken while servers run. Read `live` in the result. An `unjournaled` count above zero means the copy holds changes whose journal entries and events it lacks; after a restore, `store-check` reports the document ones that carry a trace id, fall within journal retention, and are over a minute old. Not counted: a write whose append was already waiting when the backup began, holds and history erasures, and the state stores (a task may restore completed without its effect, and limits and usage may undercount). For a copy with nothing counted, stop every `serve` and scheduled job, or pass `requireQuiet=true` so the backup refuses instead." Also change the line under section 6 that cites #4251.
- [Phase 6 specification](phases/6-backends/spec.md) section 6.2: an amendment naming `live` and `requireQuiet`.
- [decisions.md](decisions.md): [D270](decisions.md) is already recorded (2026-12-12, amending D214); no new D-number is needed unless the implementation amends it.
- The module comment of `workspace_backup.rs`: the new order, and the stale "as `store-backup` copies them" corrected.
- [first-hosted-install-plan.md](first-hosted-install-plan.md), the step X follow-up line, and [STATUS.md](STATUS.md)'s row: done, with the pull request.

## 6. Risks

- The rename from the temporary name and the Windows POSIX delete need NTFS on Windows 10 1709 or later. Older or FAT volumes use the retry path, where a slow pending delete answers `unknown`. That fails closed, never open.
- The count opens each copied database again and reads its changes above H0, which adds time after the cut, not inside it. Under D66, appends wait while the cut runs, and can be dropped if it runs past `journal.lock_timeout_ms`. That is no worse than today, and the count catches each such change.

## 7. The 2026-12-06 review, point by point

| Review point | Answer here |
| --- | --- |
| The probe takes `single-serve.lock` exclusively and contends with admission and `store-move --state` | Section 3.4: one presence file per process per state directory, held by its guards, never visible unlocked. The probe takes only shared, non-blocking locks on existing files, and never opens `single-serve.lock`. Test 4 |
| The probe fails open on `EACCES` or other lock errors, and its open can recreate the file | Section 3.4: no-follow directory traversal, opens that never create, regular-file checks, and `unknown` for any other error. Test 6 |
| "During" is checked only before and after | Section 3.3 counts, on the copy, the changes whose journal entry it lacks, which catches a server that started and stopped inside the backup (test 3). Section 3.5 keeps "during" out of the presence warning |
| Scheduled CLI jobs and shared-mode servers are not detected | CLI writes are caught by the count (test 2). Shared deployments report `notApplicable` and are refused by `workspace backup` and by strict mode (section 3.6, test 9). No narrowing of the issue is needed |
| `store backup` gets no warning, and "one consistent snapshot" overstates it | Section 3.7 gives it the presence report and strict mode, and the guide states its per-store guarantee. Section 1 states that documents and memory are separate transactions |
| The plan and STATUS do not record the work | Both carry a line for this design now; section 5 marks them done with the implementation |

## 8. Left out

- **A write freeze for an exact live copy**, by holding the workspace lock for the whole backup. Mutations write their store before their journal entry, so holding the lock would not stop store writes. It would only make their journal appends time out and be dropped, which is worse. A copy with nothing counted is what stopping writers, or `requireQuiet`, is for.
- **Resetting tasks that completed while the stores were copied** (section 3.1). Revisit if a restore shows it matters.
- **Teaching `store-check`** to tell a live backup's unjournaled changes apart from other missing journal entries, and to check memory. The warning at backup time explains them. Revisit after a real restore.
