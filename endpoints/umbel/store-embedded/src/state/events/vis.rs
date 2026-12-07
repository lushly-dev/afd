//! Derived per-access-token visibility index beside an event stream,
//! `state/spaces/<space>/events.vis.sqlite3` (#3298): maps `(token, seq) -> byte_offset` so
//! sealed `event-list`, `event-ack`, and `space-list` answer in work proportional only to the
//! caller's readable events returned, visiting zero hidden events in `events.jsonl`.
//!
//! Follows D209's safety model for `events.idx`:
//! - `events.jsonl` remains the sole source of truth; `events.vis.sqlite3` is derived, never
//!   fsynced (`synchronous = OFF`, `journal_mode = DELETE`), excluded from backups, and safe to
//!   delete.
//! - Maintained under the space's `projection.lock` during catch-up (`VisWriter`) and atomic
//!   rebuild (`VisBuilder`), flushing in bounded batches (`BATCH_ROWS`) for O(1) memory (D230).
//! - Every read runs inside one SQLite read transaction and verifies `meta` against the opened
//!   `events.jsonl` handle using bounded O(1) stream identity (`(dev, ino)` on Unix, `len >=
//!   end_offset`, and fixed <=64-byte prefixes at offset `0` and `tail_offset`, never parsing any
//!   hidden event line); if missing, stale, behind, or corrupt, readers fall back transparently to
//!   `stream.rs` (`events.idx` / linear scan).

use std::path::{Path, PathBuf};

/// `events.vis.sqlite3`, beside the stream at `path`.
pub(crate) fn vis_path(path: &Path) -> PathBuf {
    path.with_extension("vis.sqlite3")
}

/// Remove `events.vis.sqlite3` and any SQLite sidecars (`-journal`, `-wal`, `-shm`) beside `path`.
pub(crate) fn remove_vis(path: &Path) {
    let base = vis_path(path);
    let _ = std::fs::remove_file(&base);
    for suffix in ["-journal", "-wal", "-shm"] {
        let mut sidecar = base.as_os_str().to_os_string();
        sidecar.push(suffix);
        let _ = std::fs::remove_file(PathBuf::from(sidecar));
    }
}

#[cfg(feature = "sqlite")]
mod imp {
    use std::collections::BTreeMap;
    use std::fs::{self, File};
    use std::io::{BufRead, BufReader, ErrorKind, Read, Seek, SeekFrom};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    use rusqlite::{
        Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params,
        params_from_iter,
    };
    use umbel_store::ReaderFilter;
    use umbel_store::state::{
        EventView, Projection, ReadableCount, ReadableRange, ReadableScan, event_readable,
    };

    use super::{remove_vis, vis_path};
    use crate::state::events::LogError as EventsError;
    use crate::state::events::stream::parse_line;

    /// Schema version stored in `PRAGMA user_version`.
    const VIS_SCHEMA_VERSION: u32 = 2;
    /// Sentinel token for v0 events whose `access` is `None` (readable by every reader);
    /// `umbel_store::validate_token` rejects empty strings so this never collides.
    const V0_TOKEN: &str = "";
    /// Busy timeout for short derived-index reads and writes.
    const BUSY_TIMEOUT: Duration = Duration::from_secs(5);
    /// Bounded batch size for streaming writes in `VisWriter` and `VisBuilder` (O(1) memory, D230).
    const BATCH_ROWS: usize = 4_096;
    /// Fixed byte prefix sampled at stream start and tail offset for O(1) identity checks (never
    /// reads or parses a hidden event's full line).
    const PREFIX_BYTES: usize = 64;

    static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

    const VIS_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS meta (
        id          INTEGER PRIMARY KEY CHECK (id = 1),
        seq         INTEGER NOT NULL,
        end_offset  INTEGER NOT NULL,
        tail_offset INTEGER NOT NULL,
        head_prefix BLOB NOT NULL,
        tail_prefix BLOB NOT NULL,
        dev         INTEGER NOT NULL,
        ino         INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS event_access (
        token  TEXT NOT NULL,
        seq    INTEGER NOT NULL,
        offset INTEGER NOT NULL,
        PRIMARY KEY (token, seq)
    ) STRICT, WITHOUT ROWID;
    ";

    #[derive(Debug, Clone, PartialEq, Eq)]
    struct StreamIdentity {
        end_offset: u64,
        tail_offset: u64,
        head_prefix: Vec<u8>,
        tail_prefix: Vec<u8>,
        dev: i64,
        ino: i64,
    }

    fn file_dev_ino(file: &File, meta: &fs::Metadata) -> Result<(i64, i64), String> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let _ = file;
            Ok((meta.dev() as i64, meta.ino() as i64))
        }
        #[cfg(windows)]
        {
            // The 128-bit file id, not the 64-bit index ReFS does not keep unique (#4588), folded
            // into the two 64-bit columns: its high half into the volume serial number. The check
            // reads one path on one volume, where the fold is one-to-one.
            let _ = meta;
            let (vol, id) = umbel_windows::file_id::file_id_128(file).map_err(|e| e.to_string())?;
            let (high, low) = ((id >> 64) as u64, id as u64);
            Ok(((vol ^ high).cast_signed(), low.cast_signed()))
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = (file, meta);
            Ok((0, 0))
        }
    }

    /// Read up to `want` raw bytes at `offset` without scanning for newlines or parsing JSON.
    fn read_prefix(file: &mut File, offset: u64, want: usize) -> Result<Vec<u8>, String> {
        if want == 0 {
            return Ok(Vec::new());
        }
        file.seek(SeekFrom::Start(offset))
            .map_err(|e| e.to_string())?;
        let mut buf = vec![0u8; want];
        let mut total = 0usize;
        while total < want {
            let n = file.read(&mut buf[total..]).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            total += n;
        }
        buf.truncate(total);
        Ok(buf)
    }

    fn stream_identity(
        file: &mut File,
        end_offset: u64,
        tail_offset: u64,
    ) -> Result<StreamIdentity, String> {
        let meta = file.metadata().map_err(|e| e.to_string())?;
        if meta.len() < end_offset {
            return Err(format!(
                "stream length {} shorter than expected end_offset {end_offset}",
                meta.len()
            ));
        }
        let (dev, ino) = file_dev_ino(file, &meta)?;
        let head_len = usize::try_from(end_offset.min(PREFIX_BYTES as u64)).unwrap_or(PREFIX_BYTES);
        let tail_avail = end_offset.saturating_sub(tail_offset);
        let tail_len = usize::try_from(tail_avail.min(PREFIX_BYTES as u64)).unwrap_or(PREFIX_BYTES);
        let head_prefix = read_prefix(file, 0, head_len)?;
        let tail_prefix = read_prefix(file, tail_offset, tail_len)?;
        Ok(StreamIdentity {
            end_offset,
            tail_offset,
            head_prefix,
            tail_prefix,
            dev,
            ino,
        })
    }

    fn open_rw(path: &Path) -> Result<Connection, String> {
        let conn = Connection::open(path).map_err(|e| e.to_string())?;
        crate::busy::set_busy_timeout(&conn, BUSY_TIMEOUT).map_err(|e| e.to_string())?;
        // DELETE mode (not WAL) ensures SQLITE_OPEN_READ_ONLY readers never create `-shm`
        // sidecars or write to the filesystem while reading.
        conn.query_row("PRAGMA journal_mode=DELETE", [], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        conn.pragma_update(None, "synchronous", "OFF")
            .map_err(|e| e.to_string())?;
        let version: u32 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if version != VIS_SCHEMA_VERSION {
            let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            tx.execute_batch("DROP TABLE IF EXISTS event_access; DROP TABLE IF EXISTS meta;")
                .map_err(|e| e.to_string())?;
            tx.execute_batch(VIS_SCHEMA).map_err(|e| e.to_string())?;
            tx.pragma_update(None, "user_version", VIS_SCHEMA_VERSION)
                .map_err(|e| e.to_string())?;
            tx.commit().map_err(|e| e.to_string())?;
        }
        Ok(conn)
    }

    fn tokens_slice(access: Option<&[String]>) -> Vec<String> {
        match access {
            None => vec![V0_TOKEN.to_owned()],
            Some(tokens) => tokens.to_vec(),
        }
    }

    fn to_i64(value: u64) -> Result<i64, String> {
        i64::try_from(value).map_err(|_| format!("sequence or offset {value} overflows i64"))
    }

    fn to_u64(value: i64) -> Option<u64> {
        u64::try_from(value).ok()
    }

    fn write_meta(tx: &Transaction<'_>, seq: u64, id: &StreamIdentity) -> Result<(), String> {
        tx.execute(
            "INSERT INTO meta (id, seq, end_offset, tail_offset, head_prefix, tail_prefix, dev, ino) \
             VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7) \
             ON CONFLICT (id) DO UPDATE SET \
               seq = excluded.seq, \
               end_offset = excluded.end_offset, \
               tail_offset = excluded.tail_offset, \
               head_prefix = excluded.head_prefix, \
               tail_prefix = excluded.tail_prefix, \
               dev = excluded.dev, \
               ino = excluded.ino",
            params![
                to_i64(seq)?,
                to_i64(id.end_offset)?,
                to_i64(id.tail_offset)?,
                &id.head_prefix,
                &id.tail_prefix,
                id.dev,
                id.ino,
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn insert_batch(
        conn: &mut Connection,
        rows: &[(u64, u64, Vec<String>)],
        meta: Option<(u64, &StreamIdentity)>,
    ) -> Result<(), String> {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        {
            let mut insert = tx
                .prepare_cached(
                    "INSERT OR REPLACE INTO event_access (token, seq, offset) VALUES (?1, ?2, ?3)",
                )
                .map_err(|e| e.to_string())?;
            for (seq, offset, tokens) in rows {
                let seq_i = to_i64(*seq)?;
                let off_i = to_i64(*offset)?;
                for token in tokens {
                    insert
                        .execute(params![token, seq_i, off_i])
                        .map_err(|e| e.to_string())?;
                }
            }
        }
        if let Some((seq, id)) = meta {
            write_meta(&tx, seq, id)?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Verify `meta` inside an active SQLite transaction against `stream_file`.
    /// When `exact_end` is `Some(len)` (writer check), requires `meta.seq == required &&
    /// meta.end_offset == len`. When `None` (reader check), requires `meta.seq >= required &&
    /// file.len() >= meta.end_offset`. Never reads more than `2 * PREFIX_BYTES` bytes.
    struct MetaRow {
        seq: i64,
        end_offset: i64,
        tail_offset: i64,
        head_prefix: Vec<u8>,
        tail_prefix: Vec<u8>,
        dev: i64,
        ino: i64,
    }

    fn verify_meta(
        tx: &Transaction<'_>,
        stream_file: &mut File,
        required: u64,
        exact_end: Option<u64>,
    ) -> Result<bool, String> {
        // The schema version, read in the same transaction as the meta row and the visibility
        // rows after it: a host of another schema (an older one during an upgrade, which stores
        // other access tokens) may rebuild the file between opening it and reading it (#3415).
        let version: u32 = tx
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if version != VIS_SCHEMA_VERSION {
            return Ok(false);
        }
        let row: Option<MetaRow> = tx
            .query_row(
                "SELECT seq, end_offset, tail_offset, head_prefix, tail_prefix, dev, ino \
                 FROM meta WHERE id = 1",
                [],
                |r| {
                    Ok(MetaRow {
                        seq: r.get(0)?,
                        end_offset: r.get(1)?,
                        tail_offset: r.get(2)?,
                        head_prefix: r.get(3)?,
                        tail_prefix: r.get(4)?,
                        dev: r.get(5)?,
                        ino: r.get(6)?,
                    })
                },
            )
            .optional()
            .map_err(|e| e.to_string())?;
        match row {
            None => {
                if required != 0 {
                    return Ok(false);
                }
                if exact_end.is_some_and(|len| len != 0) {
                    return Ok(false);
                }
                let count: i64 = tx
                    .query_row("SELECT COUNT(*) FROM event_access", [], |r| r.get(0))
                    .map_err(|e| e.to_string())?;
                Ok(count == 0)
            }
            Some(MetaRow {
                seq: seq_i,
                end_offset: end_i,
                tail_offset: tail_i,
                head_prefix,
                tail_prefix,
                dev,
                ino,
            }) => {
                let (Some(seq), Some(end_offset), Some(tail_offset)) =
                    (to_u64(seq_i), to_u64(end_i), to_u64(tail_i))
                else {
                    return Ok(false);
                };
                if let Some(expected_end) = exact_end {
                    if seq != required || end_offset != expected_end {
                        return Ok(false);
                    }
                } else if seq < required {
                    return Ok(false);
                }
                let file_meta = stream_file.metadata().map_err(|e| e.to_string())?;
                if file_meta.len() < end_offset {
                    return Ok(false);
                }
                let (cur_dev, cur_ino) = file_dev_ino(stream_file, &file_meta)?;
                if cur_dev != dev || cur_ino != ino {
                    return Ok(false);
                }
                if head_prefix.len() > PREFIX_BYTES || tail_prefix.len() > PREFIX_BYTES {
                    return Ok(false);
                }
                let cur_head = read_prefix(stream_file, 0, head_prefix.len())?;
                if cur_head != head_prefix {
                    return Ok(false);
                }
                let cur_tail = read_prefix(stream_file, tail_offset, tail_prefix.len())?;
                Ok(cur_tail == tail_prefix)
            }
        }
    }

    /// Rebuild `conn` completely from `stream_file` (up to `complete_len` bytes) in O(1) memory.
    fn rebuild_from_stream(
        conn: &mut Connection,
        projection: &dyn Projection,
        stream_file: &mut File,
        complete_len: u64,
        expected_tail: u64,
    ) -> Result<(), String> {
        stream_file
            .seek(SeekFrom::Start(0))
            .map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(&*stream_file);
        let mut buf = Vec::with_capacity(4_096);
        let mut pos = 0u64;
        let mut last_seq = 0u64;
        let mut last_offset = 0u64;
        let mut last_end = 0u64;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM event_access", [])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM meta", [])
            .map_err(|e| e.to_string())?;
        {
            let mut insert = tx
                .prepare_cached(
                    "INSERT OR REPLACE INTO event_access (token, seq, offset) VALUES (?1, ?2, ?3)",
                )
                .map_err(|e| e.to_string())?;
            while pos < complete_len {
                buf.clear();
                let read = reader
                    .read_until(b'\n', &mut buf)
                    .map_err(|e| e.to_string())?;
                if read == 0 {
                    break;
                }
                let line_offset = pos;
                pos += read as u64;
                if pos > complete_len {
                    break;
                }
                let mut trimmed: &[u8] = &buf;
                if trimmed.ends_with(b"\n") {
                    trimmed = &trimmed[..trimmed.len() - 1];
                }
                if trimmed.ends_with(b"\r") {
                    trimmed = &trimmed[..trimmed.len() - 1];
                }
                if trimmed.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                let event = projection
                    .event(trimmed)
                    .map_err(|_| format!("unparseable event at offset {line_offset}"))?;
                let seq = event.seq();
                let seq_i = to_i64(seq)?;
                let off_i = to_i64(line_offset)?;
                for token in tokens_slice(event.access()) {
                    insert
                        .execute(params![token, seq_i, off_i])
                        .map_err(|e| e.to_string())?;
                }
                last_seq = seq;
                last_offset = line_offset;
                last_end = pos;
            }
        }
        drop(reader);
        if last_seq != expected_tail {
            return Err(format!(
                "stream tail mismatch while building visibility index: saw {last_seq}, expected {expected_tail}"
            ));
        }
        if last_seq > 0 {
            let id = stream_identity(stream_file, last_end, last_offset)?;
            write_meta(&tx, last_seq, &id)?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    fn open_and_sync(
        events_path: &Path,
        stream_file: &mut File,
        complete_len: u64,
        tail_seq: u64,
        projection: &dyn Projection,
    ) -> Result<Connection, String> {
        let path = vis_path(events_path);
        let mut conn = open_rw(&path)?;
        let valid = {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Deferred)
                .map_err(|e| e.to_string())?;
            verify_meta(&tx, stream_file, tail_seq, Some(complete_len))?
        };
        if !valid {
            rebuild_from_stream(&mut conn, projection, stream_file, complete_len, tail_seq)?;
        }
        Ok(conn)
    }

    /// Maintains `events.vis.sqlite3` under `projection.lock` during catch-up appends, flushing in
    /// bounded batches (`BATCH_ROWS`) for O(1) memory.
    pub(crate) struct VisWriter {
        events_path: PathBuf,
        vis_path: PathBuf,
        conn: Connection,
        pending: Vec<(u64, u64, Vec<String>)>,
        last: Option<(u64, u64, u64)>,
    }

    impl VisWriter {
        pub(crate) fn open(
            events_path: &Path,
            stream_file: &mut File,
            complete_len: u64,
            tail_seq: u64,
            projection: &dyn Projection,
        ) -> Result<Self, String> {
            let conn =
                match open_and_sync(events_path, stream_file, complete_len, tail_seq, projection) {
                    Ok(conn) => conn,
                    Err(_) => {
                        // Self-heal any corrupt database or stale `-journal` by deleting and
                        // rebuilding once from `events.jsonl`.
                        remove_vis(events_path);
                        open_and_sync(events_path, stream_file, complete_len, tail_seq, projection)?
                    }
                };
            Ok(Self {
                events_path: events_path.to_path_buf(),
                vis_path: vis_path(events_path),
                conn,
                pending: Vec::new(),
                last: None,
            })
        }

        pub(crate) fn push(
            &mut self,
            seq: u64,
            offset: u64,
            end_offset: u64,
            access: Option<&[String]>,
        ) -> Result<(), String> {
            self.pending.push((seq, offset, tokens_slice(access)));
            self.last = Some((seq, offset, end_offset));
            if self.pending.len() >= BATCH_ROWS {
                self.flush()?;
            }
            Ok(())
        }

        pub(crate) fn flush(&mut self) -> Result<(), String> {
            if self.pending.is_empty() {
                return Ok(());
            }
            let meta = if let Some((seq, tail_offset, end_offset)) = self.last {
                let mut file = File::open(&self.events_path).map_err(|e| e.to_string())?;
                let id = stream_identity(&mut file, end_offset, tail_offset)?;
                Some((seq, id))
            } else {
                None
            };
            insert_batch(
                &mut self.conn,
                &self.pending,
                meta.as_ref().map(|(seq, id)| (*seq, id)),
            )?;
            self.pending.clear();
            Ok(())
        }
    }

    impl Drop for VisWriter {
        fn drop(&mut self) {
            if let Err(error) = self.flush() {
                tracing::warn!(
                    "{}: the event visibility index could not be flushed ({error}); reads fall back to the stream",
                    self.vis_path.display()
                );
            }
        }
    }

    /// Streams a replacement `events.vis.sqlite3` beside a rebuilt stream (`rebuild_spaces`) in
    /// bounded `BATCH_ROWS` chunks (O(1) memory, D230).
    pub(crate) struct VisBuilder {
        temp_path: PathBuf,
        final_path: PathBuf,
        conn: Option<Connection>,
        pending: Vec<(u64, u64, Vec<String>)>,
        last: Option<(u64, u64, u64)>,
        failed: Option<String>,
    }

    impl VisBuilder {
        pub(crate) fn create(events_path: &Path) -> Result<Self, String> {
            let final_path = vis_path(events_path);
            let dir = final_path.parent().unwrap_or_else(|| Path::new("."));
            let n = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let temp_path = dir.join(format!(".events.vis.{}.{n}.tmp", std::process::id()));
            let conn = open_rw(&temp_path)?;
            Ok(Self {
                temp_path,
                final_path,
                conn: Some(conn),
                pending: Vec::new(),
                last: None,
                failed: None,
            })
        }

        pub(crate) fn line(
            &mut self,
            seq: u64,
            offset: u64,
            end_offset: u64,
            access: Option<&[String]>,
        ) {
            if self.failed.is_some() {
                return;
            }
            self.pending.push((seq, offset, tokens_slice(access)));
            self.last = Some((seq, offset, end_offset));
            if self.pending.len() >= BATCH_ROWS
                && let Err(error) = self.flush_batch()
            {
                self.pending.clear();
                self.failed = Some(error);
            }
        }

        fn flush_batch(&mut self) -> Result<(), String> {
            if self.pending.is_empty() {
                return Ok(());
            }
            let conn = self
                .conn
                .as_mut()
                .ok_or_else(|| "visibility builder already finished".to_owned())?;
            insert_batch(conn, &self.pending, None)?;
            self.pending.clear();
            Ok(())
        }

        /// Finalise the visibility index against the already-renamed `final_events_path` so `meta`
        /// captures the new stream file's `(dev, ino)` and bounded prefixes before atomic rename.
        pub(crate) fn finish(mut self, final_events_path: &Path) -> Result<(), String> {
            if let Some(error) = self.failed.take() {
                return Err(error);
            }
            self.flush_batch()?;
            let mut conn = self
                .conn
                .take()
                .ok_or_else(|| "visibility builder already finished".to_owned())?;
            if let Some((seq, tail_offset, end_offset)) = self.last {
                let mut file = File::open(final_events_path).map_err(|e| e.to_string())?;
                let id = stream_identity(&mut file, end_offset, tail_offset)?;
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|e| e.to_string())?;
                write_meta(&tx, seq, &id)?;
                tx.commit().map_err(|e| e.to_string())?;
            }
            drop(conn);
            // Remove any stale sidecars (`-journal`, `-wal`, `-shm`) before renaming into place.
            remove_vis(final_events_path);
            fs::rename(&self.temp_path, &self.final_path).map_err(|e| e.to_string())?;
            Ok(())
        }
        pub(crate) fn abort(self) {
            drop(self);
        }
    }

    impl Drop for VisBuilder {
        fn drop(&mut self) {
            drop(self.conn.take());
            let _ = fs::remove_file(&self.temp_path);
            for suffix in ["-journal", "-wal", "-shm"] {
                let mut sidecar = self.temp_path.as_os_str().to_os_string();
                sidecar.push(suffix);
                let _ = fs::remove_file(PathBuf::from(sidecar));
            }
        }
    }

    // ── Read helpers ────────────────────────────────────────────────────────────────────────────

    /// Tokens to match in `event_access` for a filtered reader (`""` for v0 + caller tokens).
    /// Returns `None` for a derivation filter (nothing hidden; caller uses stream scan).
    fn query_tokens(reader: &ReaderFilter) -> Option<Vec<&str>> {
        let tokens = reader.token_list()?;
        let mut out = Vec::with_capacity(tokens.len() + 1);
        out.push(V0_TOKEN);
        for token in tokens {
            out.push(token.as_str());
        }
        Some(out)
    }

    /// Open `events.vis.sqlite3` read-only and verify its schema version.
    fn open_ro(events_path: &Path) -> Option<Connection> {
        let path = vis_path(events_path);
        let conn = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .ok()?;
        crate::busy::set_busy_timeout(&conn, BUSY_TIMEOUT).ok()?;
        let version: u32 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .ok()?;
        (version == VIS_SCHEMA_VERSION).then_some(conn)
    }

    fn placeholders(n: usize) -> String {
        let mut s = String::with_capacity(n * 2);
        for i in 0..n {
            if i > 0 {
                s.push(',');
            }
            s.push('?');
        }
        s
    }

    fn max_readable_upto(tx: &Transaction<'_>, tokens: &[&str], upto: u64) -> Option<u64> {
        if upto == 0 {
            return Some(0);
        }
        let upto_i = to_i64(upto).ok()?;
        let mut stmt = tx
            .prepare_cached(
                "SELECT seq FROM event_access WHERE token = ?1 AND seq <= ?2 ORDER BY seq DESC LIMIT 1",
            )
            .ok()?;
        let mut best = 0u64;
        for token in tokens {
            let found: Option<i64> = stmt
                .query_row(params![token, upto_i], |r| r.get(0))
                .optional()
                .ok()?;
            if let Some(seq_i) = found {
                best = best.max(to_u64(seq_i)?);
            }
        }
        Some(best)
    }

    fn read_event_at(
        projection: &dyn Projection,
        events_path: &Path,
        file: &mut File,
        expected_seq: u64,
        offset: u64,
        lines_read: Option<&AtomicU64>,
    ) -> Result<Option<Box<dyn EventView>>, EventsError> {
        let io = |error| EventsError::io(events_path, error);
        if offset > 0 {
            let mut before = [0u8; 1];
            file.seek(SeekFrom::Start(offset - 1)).map_err(io)?;
            if Read::read(file, &mut before).map_err(io)? != 1 || before[0] != b'\n' {
                return Ok(None);
            }
        } else {
            file.seek(SeekFrom::Start(0)).map_err(io)?;
        }
        let mut line = Vec::new();
        BufReader::new(&*file)
            .read_until(b'\n', &mut line)
            .map_err(io)?;
        if line.last() != Some(&b'\n') {
            return Ok(None);
        }
        if let Some(counter) = lines_read {
            counter.fetch_add(1, Ordering::Relaxed);
        }
        let mut trimmed: &[u8] = &line;
        if trimmed.ends_with(b"\n") {
            trimmed = &trimmed[..trimmed.len() - 1];
        }
        if trimmed.ends_with(b"\r") {
            trimmed = &trimmed[..trimmed.len() - 1];
        }
        // Any parse error on a derived offset falls back to `stream.rs`, which either recovers
        // around a stale offset or authoritatively reports real stream damage.
        let Ok(event) = parse_line(projection, events_path, expected_seq, trimmed) else {
            return Ok(None);
        };
        if event.seq() != expected_seq {
            return Ok(None);
        }
        Ok(Some(event))
    }

    /// Try to answer `scan_readable` using `events.vis.sqlite3` inside one SQLite read
    /// transaction. Returns `Ok(None)` when the visibility index cannot be used (missing, behind,
    /// corrupt, or derivation filter) so the caller falls back to `stream::scan_readable`.
    pub(crate) fn try_scan_readable(
        projection: &dyn Projection,
        events_path: &Path,
        range: ReadableRange,
        reader: &ReaderFilter,
        lines_read: Option<&AtomicU64>,
    ) -> Result<Option<ReadableScan>, EventsError> {
        let Some(tokens) = query_tokens(reader) else {
            return Ok(None);
        };
        if range.head == 0 {
            return Ok(Some(ReadableScan::default()));
        }
        let mut file = match File::open(events_path) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Ok(Some(ReadableScan::default()));
            }
            Err(error) => return Err(EventsError::io(events_path, error)),
        };
        let Some(mut conn) = open_ro(events_path) else {
            return Ok(None);
        };
        let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Deferred) else {
            return Ok(None);
        };
        if !verify_meta(&tx, &mut file, range.head, None).unwrap_or(false) {
            return Ok(None);
        }
        let mut pairs: Vec<(u64, u64)> = Vec::new();
        if range.limit > 0 {
            let Ok(start_i) = to_i64(range.start) else {
                return Ok(None);
            };
            let Ok(head_i) = to_i64(range.head) else {
                return Ok(None);
            };
            let Ok(limit_i) = i64::try_from(range.limit) else {
                return Ok(None);
            };
            let Ok(mut stmt) = tx.prepare_cached(
                "SELECT seq, offset FROM event_access \
                 WHERE token = ?1 AND seq > ?2 AND seq <= ?3 \
                 ORDER BY seq ASC LIMIT ?4",
            ) else {
                return Ok(None);
            };
            let mut merged: BTreeMap<u64, u64> = BTreeMap::new();
            for token in &tokens {
                let Ok(rows) = stmt.query_map(params![token, start_i, head_i, limit_i], |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
                }) else {
                    return Ok(None);
                };
                for row in rows {
                    let Ok((seq_i, off_i)) = row else {
                        return Ok(None);
                    };
                    let (Some(seq), Some(offset)) = (to_u64(seq_i), to_u64(off_i)) else {
                        return Ok(None);
                    };
                    merged.insert(seq, offset);
                }
            }
            pairs.extend(merged.into_iter().take(range.limit));
        }
        let Some(head) = max_readable_upto(&tx, &tokens, range.head) else {
            return Ok(None);
        };
        let base = if pairs.is_empty() {
            let Some(base) = max_readable_upto(&tx, &tokens, range.start.min(range.head)) else {
                return Ok(None);
            };
            base
        } else {
            0
        };
        let mark_cap = range.mark.min(range.head);
        let Some(marked) = max_readable_upto(&tx, &tokens, mark_cap) else {
            return Ok(None);
        };
        drop(tx);
        drop(conn);

        let mut scan = ReadableScan {
            events: Vec::with_capacity(pairs.len()),
            cursor: base,
            head,
            marked,
        };
        for (seq, offset) in pairs {
            let Some(event) =
                read_event_at(projection, events_path, &mut file, seq, offset, lines_read)?
            else {
                return Ok(None);
            };
            if !event_readable(reader, event.access()) {
                return Ok(None);
            }
            scan.events.push(event);
        }
        if let Some(last) = scan.events.last() {
            scan.cursor = last.seq();
        }
        Ok(Some(scan))
    }

    /// Try to answer `last_readable_at` with zero `events.jsonl` event-line reads.
    pub(crate) fn try_last_readable_at(
        events_path: &Path,
        upto: u64,
        reader: &ReaderFilter,
    ) -> Result<Option<u64>, EventsError> {
        let Some(tokens) = query_tokens(reader) else {
            return Ok(None);
        };
        if upto == 0 {
            return Ok(Some(0));
        }
        let mut file = match File::open(events_path) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Some(0)),
            Err(error) => return Err(EventsError::io(events_path, error)),
        };
        let Some(mut conn) = open_ro(events_path) else {
            return Ok(None);
        };
        let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Deferred) else {
            return Ok(None);
        };
        if !verify_meta(&tx, &mut file, upto, None).unwrap_or(false) {
            return Ok(None);
        }
        Ok(max_readable_upto(&tx, &tokens, upto))
    }

    /// Try to answer `count_readable` (`space-list`) with zero `events.jsonl` event-line reads
    /// and zero hidden events visited.
    pub(crate) fn try_count_readable(
        events_path: &Path,
        head: u64,
        reader: &ReaderFilter,
    ) -> Result<Option<ReadableCount>, EventsError> {
        let Some(tokens) = query_tokens(reader) else {
            return Ok(None);
        };
        if head == 0 {
            return Ok(Some(ReadableCount::default()));
        }
        let mut file = match File::open(events_path) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Ok(Some(ReadableCount::default()));
            }
            Err(error) => return Err(EventsError::io(events_path, error)),
        };
        let Some(mut conn) = open_ro(events_path) else {
            return Ok(None);
        };
        let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Deferred) else {
            return Ok(None);
        };
        if !verify_meta(&tx, &mut file, head, None).unwrap_or(false) {
            return Ok(None);
        }
        let Ok(head_i) = to_i64(head) else {
            return Ok(None);
        };
        let sql = format!(
            "SELECT COUNT(DISTINCT seq), COALESCE(MAX(seq), 0) FROM event_access \
             WHERE token IN ({}) AND seq <= ?",
            placeholders(tokens.len())
        );
        let Ok(mut stmt) = tx.prepare_cached(&sql) else {
            return Ok(None);
        };
        let mut params: Vec<rusqlite::types::Value> = tokens
            .iter()
            .map(|t| rusqlite::types::Value::Text((*t).to_owned()))
            .collect();
        params.push(rusqlite::types::Value::Integer(head_i));
        let Ok((count_i, max_i)) = stmt.query_row(params_from_iter(params), |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
        }) else {
            return Ok(None);
        };
        let (Some(count), Some(max_seq)) = (to_u64(count_i), to_u64(max_i)) else {
            return Ok(None);
        };
        Ok(Some(ReadableCount {
            count,
            head: max_seq,
        }))
    }

    #[cfg(all(test, windows))]
    mod windows_identity_tests {
        use std::fs::{self, File};

        use super::file_dev_ino;

        /// A stream replaced at its path never matches the identity the index recorded, and the
        /// fold keeps every bit of the 128-bit file id ReFS keeps unique (#4588).
        #[test]
        fn a_replaced_stream_has_a_different_identity() {
            let dir = tempfile::tempdir().expect("tempdir");
            let path = dir.path().join("events.jsonl");
            fs::write(&path, b"same-length-body-a").expect("write stream");
            let first = File::open(&path).expect("open stream");
            let before = file_dev_ino(&first, &first.metadata().expect("meta")).expect("id");
            let (vol, id) = umbel_windows::file_id::file_id_128(&first).expect("long id");
            assert_eq!(
                before,
                (
                    (vol ^ ((id >> 64) as u64)).cast_signed(),
                    (id as u64).cast_signed()
                )
            );
            drop(first);

            let swap = dir.path().join("events.jsonl.swap");
            fs::write(&swap, b"same-length-body-b").expect("write swap");
            fs::rename(&swap, &path).expect("replace stream");
            let replaced = File::open(&path).expect("open replaced");
            let after = file_dev_ino(&replaced, &replaced.metadata().expect("meta")).expect("id");
            assert_ne!(before, after, "a replaced stream must not match");
        }
    }
}

#[cfg(not(feature = "sqlite"))]
mod imp {
    use std::fs::File;
    use std::path::Path;
    use std::sync::atomic::AtomicU64;

    use umbel_store::ReaderFilter;
    use umbel_store::state::{Projection, ReadableCount, ReadableRange, ReadableScan};

    use crate::state::events::LogError as EventsError;

    pub(crate) struct VisWriter;

    impl VisWriter {
        pub(crate) fn open(
            _events_path: &Path,
            _stream_file: &mut File,
            _complete_len: u64,
            _tail_seq: u64,
            _projection: &dyn Projection,
        ) -> Result<Self, String> {
            Ok(Self)
        }

        pub(crate) fn push(
            &mut self,
            _seq: u64,
            _offset: u64,
            _end_offset: u64,
            _access: Option<&[String]>,
        ) -> Result<(), String> {
            Ok(())
        }

        pub(crate) fn flush(&mut self) -> Result<(), String> {
            Ok(())
        }
    }

    pub(crate) struct VisBuilder;

    impl VisBuilder {
        pub(crate) fn create(_events_path: &Path) -> Result<Self, String> {
            Ok(Self)
        }

        pub(crate) fn line(
            &mut self,
            _seq: u64,
            _offset: u64,
            _end_offset: u64,
            _access: Option<&[String]>,
        ) {
        }

        pub(crate) fn finish(self, _final_events_path: &Path) -> Result<(), String> {
            Ok(())
        }

        pub(crate) fn abort(self) {}
    }

    pub(crate) fn try_scan_readable(
        _projection: &dyn Projection,
        _events_path: &Path,
        _range: ReadableRange,
        _reader: &ReaderFilter,
        _lines_read: Option<&AtomicU64>,
    ) -> Result<Option<ReadableScan>, EventsError> {
        Ok(None)
    }

    pub(crate) fn try_last_readable_at(
        _events_path: &Path,
        _upto: u64,
        _reader: &ReaderFilter,
    ) -> Result<Option<u64>, EventsError> {
        Ok(None)
    }

    pub(crate) fn try_count_readable(
        _events_path: &Path,
        _head: u64,
        _reader: &ReaderFilter,
    ) -> Result<Option<ReadableCount>, EventsError> {
        Ok(None)
    }
}

pub(crate) use imp::{
    VisBuilder, VisWriter, try_count_readable, try_last_readable_at, try_scan_readable,
};
