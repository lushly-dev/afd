# Store `meta` read through a kept connection on every platform (#4534)

- Date: 2026-12-08
- Area: phase 6, backends
- Pull request: [#4692](https://github.com/lushly-dev/afd/pull/4692), on `t3/umbel-meta-read-connection`

[#4534](https://github.com/lushly-dev/afd/issues/4534) measured an empty-store `ideas-capture` on idle Linux
(shadow-3, 2026-12-07). Most of its processor time went to opening read-only SQLite connections just to read a
database's `meta`:

- The host's identity probes (`Stores::space`) open one on each store call.
- The move gate's `verify_handle_binding` opens another.
- Each open parses the schema again.

The owner approved option B on 2026-12-07: read `meta` from a kept connection, as long as a file replaced at the same
path is still detected (D240).

[#4520](https://github.com/lushly-dev/afd/issues/4520) had already done this on Windows (`store-embedded/src/idle.rs`):

- Each connection set notes the identity of the file its connections opened.
- While the path still names that file, the gate reads through the operation's own connection.
- While the path still names that file, a read by path (`read_db_meta_unlocked`) borrows an idle connection.

#4520 limited this to Windows because elsewhere an open file can be renamed, unlinked or replaced at its path. This
change extends it to Unix, with the device and inode as the identity. The argument that it holds:

- An inode is not freed while a connection holds it open, so no other file can have the identity of a file a
  connection still holds open.
- If the path names that identity, the connection is to the file at the path.
- While a connection holds it open, a file renamed, unlinked or replaced at the path has another identity there, or
  none, so the read opens the file by path as before.
- Once a set's last connection closes, the inode number can go to a new file at the path. A connection the set keeps
  after that noted the new file when it opened it, so the identity is never trusted without a connection held open.
- The argument needs a local filesystem. A space on NFS, SMB or a FUSE filesystem that makes up inode numbers is not
  supported; the store's SQLite WAL mode is not supported on a network filesystem either.
- The set notes the identity before and after each open, as on Windows, and a set whose connections opened
  different files keeps no identity.

Only Windows keeps the lease and the background timer, because only there does an open file stop a deletion. On
Unix, an unleased set is listed as a lender the first time it keeps a connection. A lender now reads the set's
identity again after taking a connection, because a concurrent open to another file marks the set without one before
it puts its connection back. That race existed on Windows too.

**Verified.** On Hero (Windows), `umbel-store-embedded`'s `idle` and `move_gate` unit tests and clippy passed, and
`pnpm verify` ran on the final tree. On shadow-3 (Linux), all of `umbel-store-embedded`'s tests passed (79 unit tests and
340 integration tests), and clippy was clean. That includes the two Unix-only tests:

- In the first, a file is renamed away, replaced, deleted and put back while a set holds it open. A kept connection
  is lent only while the path names the file it holds.

- In the second, a kept connection reads a commit still in the WAL. A file made after the set closed is read as
  itself, whether or not it took the old inode number; nothing forces that number's reuse.

The host's `moves`, `admin_review`, `archive` and `certify` integration tests also passed there. The `doctor` filter
matched three component tests that failed only because that machine had not built the WASM components.

**Not measured.** shadow-3 was under agent load (load average about 16), so the processor time saved was not timed.
