# The desktop's store file

Reader: **Operator**. Loam on the desktop keeps your workspace in one file, `loam.sqlite`, which the app itself
owns. This guide says where it is, how to back it up and restore it, how a script or an agent
can read it, and what happens the first time a profile that kept its data in the webview moves
into it. The rules behind it are in the phase 6 specification's
[10.5](../phases/6-hosts/spec.md#105-the-store-and-d52s-measurement).

## Where it is

<!-- not-run: requires an installed loam-desktop binary -->
```sh
loam-desktop store path
```

This prints the file's absolute path. By default it is under your local data folder:

| System | Folder |
| --- | --- |
| Windows | `%LOCALAPPDATA%\dev.lushly.loam` |
| macOS | `~/Library/Application Support/dev.lushly.loam` |
| Linux | `$XDG_DATA_HOME/dev.lushly.loam`, else `~/.local/share/dev.lushly.loam` |

`LOAM_DESKTOP_DATA_DIR` moves it, with every other file the app keeps. Beside it are
`loam.sqlite-wal` and `loam.sqlite-shm`, which SQLite uses while the app runs, `store.lock`, and
`backups/`.

Keep the folder on a local disk. A folder a sync service copies while the app writes can corrupt
the file.

## Backups

**Each start makes one.** When the app starts on a file that is already in use, it copies the
file into `backups/` beside it before the window opens, checks the copy, and keeps the five
newest. If a copy cannot be made (a full disk, a folder it cannot write), the app starts anyway,
keeps the older copies, and shows a notice. These copies sit on the same disk as the file, so
they protect against a bad write or a fault in a later version, not against losing the disk.

**Make your own, to another disk, at any time:**

<!-- not-run: requires an installed loam-desktop binary and an initialized desktop store -->
```sh
loam-desktop store backup --out /path/to/loam-backup.sqlite
```

This works while the app runs. It copies one consistent snapshot of your records and the
journal, checks the copy, and prints its path, size and counts as one line of JSON. It refuses
an `--out` that already exists and never overwrites one. If anything fails it removes the
partial copy and exits with `DESKTOP_STORE_BACKUP_FAILED`.

**Export local workspace**, in Settings, still writes the workspace as JSON, in the same format
as the browser's.

## Restoring

With the app closed:

1. Put the backup in place of `loam.sqlite`. A copy from `backups/` or from `store backup`
   will do.
2. Delete `loam.sqlite-wal` and `loam.sqlite-shm` if they are there.
3. Start the app.

After a clean exit, a copy of `loam.sqlite` alone is complete, unless a tool was reading the
file as the app closed: then, as after a crash, copy `loam.sqlite-wal` with it, or use
`store backup`.

## Reading the file from outside the app

While the app runs, a tool may read the file but must not write it. The app keeps what it has
read in memory, and would not see the change.

<!-- not-run: opens an interactive sqlite3 shell against an operator's loam.sqlite file -->
```sh
sqlite3 'file:/path/to/loam.sqlite?mode=ro'
```

From Node.js, `new SqliteAdapter({ path, readOnly: true })` from `@lushly-dev/local-db/sqlite`
reads the same records the app does.

**An agent works through Loam's commands** (`loam-desktop mcp`), never through the file. With
the app closed, the file is yours to change.

## Moving from the webview's store

Before this file, the desktop kept its workspace in the webview's own storage (IndexedDB), as
the browser does. The first start of a version with the file moves that data into it once:

1. It copies every record and journal entry into the file.
2. It reads them all back and checks that each one is identical, and that the counts match.
3. It commits the move.
4. Only then does it delete the old storage, and only while it holds exactly what was
   checked. No copy of it is kept.

If anything goes wrong before the commit, nothing is lost. The workspace stays where it was
for that run, a notice says the move did not happen, and the next start tries again. An
interrupted move (a crash, a forced quit) starts again from the beginning at the next start.
A deletion that was interrupted, or that another window held up, finishes at the next start.
If Loam cannot tell whether the move committed, it shows a notice in place of the workspace:
start it again, and nothing is lost.

If the old storage holds something the move did not check, for example records an older
version of Loam wrote after the move, Loam keeps that part, and shows a notice at each start.
Each of the two databases is judged on its own: one that holds exactly what was moved is
still deleted. Loam does not add the kept records to the file, which is already your workspace:
the file is unaffected, and the kept storage stays as it is.

## When the app cannot open the file

| Code | What it means | What to do |
| --- | --- | --- |
| `DESKTOP_STORE_LOCKED` | Another Loam has the file open. | Use that window, or close it and start Loam again. |
| `DESKTOP_STORE_UNAVAILABLE` | The file cannot be opened, or Loam did not make it. | Move it aside (`store path` says where) and restart, or restore a backup. |
| None: "Update or reinstall Loam." | The app refused to open its store, or answered unlike it, for example an app older than its shell. Loam does not start, so nothing is written where the next start would not see it. | Update or reinstall Loam. The log names the app's answer. |
| `DESKTOP_STORE_MOVE_FAILED` | The move from the webview's store did not complete. | Nothing was lost. Restart Loam to try again. |
| `DESKTOP_STORE_BACKUP_FAILED` | A backup could not be made. | For `store backup`, read the reason it printed. At start, check the disk and the `backups/` folder. |
