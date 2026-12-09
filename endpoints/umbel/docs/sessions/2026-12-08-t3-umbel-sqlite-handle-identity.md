# A kept connection's file identity read from its own handle (#4684)

- Date: 2026-12-08
- Area: phase 6, backends
- Pull request: [#4764](https://github.com/lushly-dev/afd/pull/4764), on `t3/umbel-sqlite-handle-identity`

[#4684](https://github.com/lushly-dev/afd/issues/4684) came from the security review of #4534. `Idle::connect`
(`store-embedded/src/idle.rs`) noted the file a kept connection opened by reading the identity of the file at the
path before and after the open. Suppose another file is swapped in at the path for the open and swapped back out after
it. Both reads then name the original file, while the connection holds the other one. The move gate (`on_disk_id`)
and `read_db_meta_unlocked` would then read `meta` through a connection to the wrong file. Only a process that can
change what the path names can do this: a writer to the space's `store/` directory, or to a directory above it, such
as one that holds a link to the space. That writer could edit `meta` directly, so this is hardening, not a defect in
D240's model.

The identity now comes from the connection's own handle, in a new module, `store-embedded/src/opened_file.rs`:

- **Windows.** `sqlite3_file_control(…, SQLITE_FCNTL_WIN32_GET_HANDLE, …)` gives the main database's `HANDLE`.
- **Unix.** `SQLITE_FCNTL_FILESTAT` appends a description of the main database's file, which for the unix VFS
  begins with its own descriptor (`{"h":<fd>,"vfs":"unix…`). SQLite compiles it only with
  `SQLITE_ENABLE_FILESTAT`, so the repository's `.cargo/config.toml` passes that flag to the bundled SQLite's
  build through `LIBSQLITE3_FLAGS`, which reaches every workspace here that builds the bundled SQLite: Umbel's, the Loam OS host's (the other
  one that uses the identity), Loam desktop's, the mail engine's and the mail store bench's. It also passes `SQLITE_ENABLE_WALSTAT`, because SQLite 3.54.1 does not compile
  with `SQLITE_ENABLE_FILESTAT` alone. SQLite documents the file control as diagnostic, so only that exact form of
  the description is read. A build without the flag, or a description in any other form, leaves the connection's
  file unknown, and the set then reads by path.
- In both cases the handle or descriptor is borrowed and its identity read in place, never duplicated or closed:
  closing any descriptor of the file, even a duplicate, releases every POSIX lock the process holds on it.
- `connect` no longer opens a second time when its first open created the file, and no longer takes a path.

Two other Unix routes were tried first and dropped. Both are recorded on
[the issue](https://github.com/lushly-dev/afd/issues/4684):

- Wrapping the unix VFS's `open` alone, through `xSetSystemCall`, lost the identity in ordinary use. In WAL mode a
  connection holds a lock for as long as it is open. So SQLite reuses a descriptor held back from any other
  connection that closed, and calls no `open`.
- Wrapping `stat` as well fixed that. But the first review found that installing the wrappers races every other
  thread's use of SQLite. That is a data race in C, and on aarch64 an open could reach the wrapper before the
  function it wraps was visible, and fail.

The crate's `unsafe_code` lint keeps `deny`. This module is its second scoped exception, after
`memory/exclusion.rs`, and the lint comment in `store-embedded/Cargo.toml` now says so.

**Verified** on shadow-1 (Linux), 2026-12-08: `cargo test -p umbel-store-embedded --lib -- idle opened_file` passed
17 tests, seven of them new:

- A directory link above the space is pointed at another store for the open and back after it. The set notes the
  other store's file, and no connection is lent for the path. With the old before-and-after reads this test fails:
  the set noted the first store's inode.
- Another database is renamed onto the path for the open and away after it. The set notes the file the connection
  holds and lends nothing. This test also fails with the old reads.
- In WAL mode, a set's second connection gets the descriptor SQLite held back. The test reads that descriptor's
  number from `SQLITE_FCNTL_FILESTAT` before the connection is made. The set notes the file and lends as before.
- A connection here holds the file's shared lock while a set opens another, and a child process then cannot take
  the exclusive lock (the child is the seventh test, which does nothing without its variable). The second review
  round found the first version of this change read the identity from a duplicate of the descriptor and closed it,
  which released the process's POSIX locks on the file. Against that version the child took the lock and the test
  failed.
- The bundled SQLite describes a connection's file, so the build flag is in effect.
- Only a unix VFS's description in the exact form gives a descriptor.

`cargo clippy -p umbel-store -p umbel-store-embedded -p umbel-windows --all-targets -- -D warnings` was clean. A
`cargo build -vv -p libsqlite3-sys` from `endpoints/loam-os` showed both flags reaching the Loam OS host's SQLite. The Windows code was not
compiled here: the `x86_64-pc-windows-msvc` target, and the Windows headers that bundled SQLite needs, are not
installed.
