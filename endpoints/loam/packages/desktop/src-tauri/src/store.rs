//! The desktop's store file (phase 6 specification, 10.5; D160): `<store dir>/loam.sqlite`, which the Rust host owns
//! and the kernel in the webview reaches through four IPC commands. The host is a transport and a file owner with no
//! Loam logic of its own: every rule of local-db's contract stays in TypeScript (`web`'s `desktop-store.ts`), and the
//! webview names a table, an id, a JSON text and a lease, never a path, a file name or SQL.
//!
//! One connection on one thread ([`StoreHandle`]): each command sends it a request over a channel and awaits the
//! answer, so a long read never holds Tauri's async runtime. Across processes, `store.lock` ([`StoreLock`]) keeps one
//! writer; within the webview, the page load's lease does.
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

pub use crate::store_backup::{LastBackup, auto_backup};

/// The store file, beside `-wal` and `-shm`.
pub const FILE: &str = "loam.sqlite";
/// The lock another process meets (`DESKTOP_STORE_LOCKED`).
pub const LOCK_FILE: &str = "store.lock";

/// Another process holds `store.lock`.
pub const LOCKED: &str = "DESKTOP_STORE_LOCKED";
/// An ended or unknown lease, or a second `store_open` in one page load.
pub const STALE: &str = "DESKTOP_STORE_STALE";
/// A journal `seq` that is not the next.
pub const JOURNAL_CONFLICT: &str = "DESKTOP_JOURNAL_CONFLICT";
/// The file cannot be opened or was not made by Loam.
pub const UNAVAILABLE: &str = "DESKTOP_STORE_UNAVAILABLE";
/// A step of the move refused, or its check failed.
pub const MOVE_FAILED: &str = "DESKTOP_STORE_MOVE_FAILED";
/// `loam-desktop store backup`, or the automatic backup at start.
pub const BACKUP_FAILED: &str = "DESKTOP_STORE_BACKUP_FAILED";
/// local-db's code for a failed write or read, status 500.
pub const STORAGE_ERROR: &str = "STORAGE_ERROR";
/// A request over [`MAX_REQUEST`].
pub const REQUEST_TOO_LARGE: &str = "REQUEST_TOO_LARGE";

/// The largest request a command reads: 64 MiB.
pub const MAX_REQUEST: usize = 64 * 1024 * 1024;
/// The move's chunk, which `begin` answers (`LOAM_DESKTOP_STORE_CHUNK_BYTES` in a debug build).
pub const CHUNK_BYTES: usize = 4 * 1024 * 1024;

/// `PRAGMA user_version` of a file the store made: `SqliteAdapter`'s schema, so `@lushly-dev/local-db/sqlite` reads it.
const SCHEMA_VERSION: i64 = 1;

/// `SqliteAdapter`'s table, then the desktop's own two, which `SqliteAdapter` ignores. No expression index and no
/// custom SQL function: `sqlite3` and `SqliteAdapter` read every row.
const SCHEMA: &str = "CREATE TABLE records (
	tbl TEXT NOT NULL,
	id TEXT NOT NULL,
	value TEXT NOT NULL,
	PRIMARY KEY (tbl, id)
) WITHOUT ROWID;
CREATE TABLE journal (seq INTEGER PRIMARY KEY, entry TEXT NOT NULL);
CREATE TABLE desktop_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
INSERT INTO desktop_meta (key, value) VALUES ('store_state', 'empty');
PRAGMA user_version = 1;";

/// What a failed command answers over IPC: a code, a fixed message and, for local-db's codes, the status the adapter
/// maps to `DataAdapterError`. SQLite's own message goes to the log, never here.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StoreError {
    pub code: &'static str,
    pub message: &'static str,
}

impl StoreError {
    pub const fn new(code: &'static str, message: &'static str) -> Self {
        Self { code, message }
    }

    fn storage(message: &'static str) -> Self {
        Self::new(STORAGE_ERROR, message)
    }

    fn moving(message: &'static str) -> Self {
        Self::new(MOVE_FAILED, message)
    }

    fn stale() -> Self {
        Self::new(
            STALE,
            "This page's lease has ended: reload Loam to read and write the store again.",
        )
    }

    /// The answer: `{ code, message }`, with `status` for local-db's `STORAGE_ERROR`.
    pub fn to_value(&self) -> Value {
        if self.code == STORAGE_ERROR {
            json!({ "code": self.code, "message": self.message, "status": 500 })
        } else {
            json!({ "code": self.code, "message": self.message })
        }
    }
}

/// The answer to a start whose lock or file failed: every command answers it, and no lease is issued.
fn start_failure(code: &'static str) -> StoreError {
    match code {
        LOCKED => StoreError::new(
            LOCKED,
            "Loam is open in another window: use it, or close it and start Loam again.",
        ),
        _ => StoreError::new(
            UNAVAILABLE,
            "Loam's store file could not be opened. `loam-desktop store path` names it: move it aside and restart, or restore a backup.",
        ),
    }
}

/// Logs SQLite's message for `action` and answers `error`, so nothing SQLite says crosses IPC.
fn logged(action: &str, cause: impl std::fmt::Display, error: StoreError) -> StoreError {
    eprintln!("loam-desktop: store: {action} failed ({cause})");
    error
}

fn sqlite_failed(action: &str, cause: rusqlite::Error) -> StoreError {
    logged(
        action,
        cause,
        StoreError::storage("The store file could not complete the request."),
    )
}

// ─── Where the file lives ─────────────────────────────────────────────────────

/// The platform's local data directory for [`crate::connection::IDENTIFIER`], by the rule Tauri's
/// `app_local_data_dir()` uses, `dirs::data_local_dir()`: the Local AppData known folder on Windows (not the Roaming
/// `%APPDATA%` that `connection.rs` reads for `<app data>`), `~/Library/Application Support` on macOS and
/// `$XDG_DATA_HOME` (else `~/.local/share`) on Linux.
pub fn platform_dir() -> Option<PathBuf> {
    dirs::data_local_dir().map(|base| base.join(crate::connection::IDENTIFIER))
}

/// SQLite's flags for a file named by a path. The bundled SQLite reads URIs whatever the flags say (it is built with
/// `SQLITE_USE_URI`), so a `file:` name is kept from reading as one by passing absolute paths, never relative ones.
pub(crate) const PATH_FLAGS: OpenFlags = OpenFlags::SQLITE_OPEN_READ_WRITE
    .union(OpenFlags::SQLITE_OPEN_CREATE)
    .union(OpenFlags::SQLITE_OPEN_NO_MUTEX);

/// `<store dir>` for a mode decided before Tauri starts (`store backup`, `store path`): `LOAM_DESKTOP_DATA_DIR` when
/// set, as for every file the host keeps, else [`platform_dir`].
pub fn store_dir() -> Option<PathBuf> {
    std::env::var_os(crate::DATA_DIRECTORY)
        .map(PathBuf::from)
        .or_else(platform_dir)
        .map(|dir| std::path::absolute(&dir).unwrap_or(dir))
}

/// Creates `path` owner-only (0600 on POSIX) when it is missing, so SQLite opens a file whose `-wal` and `-shm` take
/// its mode. On Windows the file inherits the per-user `AppData` ACL.
fn create_owner_only(path: &Path) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(path) {
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error),
    }
}

// ─── The lock ─────────────────────────────────────────────────────────────────

/// `store.lock`, held for the process's life, as the hosted server holds `lock.sqlite` (section 4): an exclusive
/// lock in the rollback journal, so it ends however the process ends.
pub struct StoreLock(#[allow(dead_code)] Connection);

impl StoreLock {
    /// Takes the lock in `dir`, or answers [`LOCKED`] when another process holds it and [`UNAVAILABLE`] when the file
    /// cannot be opened at all.
    pub fn acquire(dir: &Path) -> Result<Self, &'static str> {
        let unavailable = |cause: &dyn std::fmt::Display| {
            eprintln!("loam-desktop: store.lock could not be opened ({cause})");
            UNAVAILABLE
        };
        std::fs::create_dir_all(dir).map_err(|error| unavailable(&error))?;
        let path = dir.join(LOCK_FILE);
        create_owner_only(&path).map_err(|error| unavailable(&error))?;
        let connection =
            Connection::open_with_flags(&path, PATH_FLAGS).map_err(|error| unavailable(&error))?;
        let held = connection.execute_batch(
            "PRAGMA busy_timeout = 0;
             PRAGMA locking_mode = EXCLUSIVE;
             PRAGMA journal_mode = DELETE;
             CREATE TABLE IF NOT EXISTS holder (id INTEGER PRIMARY KEY CHECK (id = 1), at TEXT NOT NULL);
             INSERT OR REPLACE INTO holder (id, at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));",
        );
        match held {
            Ok(()) => Ok(Self(connection)),
            Err(rusqlite::Error::SqliteFailure(failure, _))
                if matches!(
                    failure.code,
                    rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
                ) =>
            {
                Err(LOCKED)
            }
            Err(error) => Err(unavailable(&error)),
        }
    }
}

// ─── The file ─────────────────────────────────────────────────────────────────

/// `store_state` in `desktop_meta`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Empty,
    Moving,
    Ready,
}

impl State {
    fn as_str(self) -> &'static str {
        match self {
            State::Empty => "empty",
            State::Moving => "moving",
            State::Ready => "ready",
        }
    }

    fn parse(text: &str) -> Option<Self> {
        match text {
            "empty" => Some(State::Empty),
            "moving" => Some(State::Moving),
            "ready" => Some(State::Ready),
            _ => None,
        }
    }
}

/// Reads `store_state`, refusing a file whose schema is not the store's.
fn read_state(connection: &Connection) -> Result<State, String> {
    let state: Option<String> = connection
        .query_row(
            "SELECT value FROM desktop_meta WHERE key = 'store_state'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    state
        .as_deref()
        .and_then(State::parse)
        .ok_or_else(|| "no store_state".into())
}

/// Opens `<dir>/loam.sqlite` read-write, creating the schema in a new file, and refusing ([`UNAVAILABLE`], with the
/// reason logged) a file whose `user_version` is not 1, or that lacks the desktop's tables after a non-zero version,
/// as `SqliteAdapter` refuses one it did not create. Ownership is decided before WAL, since the switch persists.
pub fn open_file(dir: &Path) -> Result<Connection, &'static str> {
    let refuse = |cause: &dyn std::fmt::Display| {
        eprintln!("loam-desktop: {FILE} refused ({cause})");
        UNAVAILABLE
    };
    std::fs::create_dir_all(dir).map_err(|error| refuse(&error))?;
    let path = dir.join(FILE);
    create_owner_only(&path).map_err(|error| refuse(&error))?;
    let mut connection = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| refuse(&error))?;
    connection
        .busy_timeout(std::time::Duration::from_millis(5000))
        .map_err(|error| refuse(&error))?;
    prepare_schema(&mut connection).map_err(|cause| refuse(&cause))?;
    let mode: String = connection
        .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
        .map_err(|error| refuse(&error))?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(refuse(&format!("journal_mode is {mode}, not wal")));
    }
    // D102's durability: a committed write survives a power loss.
    connection
        .execute_batch("PRAGMA synchronous = FULL")
        .map_err(|error| refuse(&error))?;
    read_state(&connection).map_err(|cause| refuse(&cause))?;
    Ok(connection)
}

fn prepare_schema(connection: &mut Connection) -> Result<(), String> {
    let version = |connection: &Connection| -> Result<i64, String> {
        connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|error| error.to_string())
    };
    let has_tables = |connection: &Connection| -> Result<bool, String> {
        let found: i64 = connection
            .query_row(
                "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('records', 'journal', 'desktop_meta')",
                [],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        Ok(found == 3)
    };
    if version(connection)? == SCHEMA_VERSION {
        return if has_tables(connection)? {
            Ok(())
        } else {
            Err("user_version 1 without the desktop's tables: not made by Loam".into())
        };
    }
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| error.to_string())?;
    let found = version(&transaction)?;
    if found == SCHEMA_VERSION {
        let whole = has_tables(&transaction)?;
        transaction.commit().map_err(|error| error.to_string())?;
        return if whole {
            Ok(())
        } else {
            Err("user_version 1 without the desktop's tables: not made by Loam".into())
        };
    }
    let tables: i64 = transaction
        .query_row(
            "SELECT count(*) FROM sqlite_schema WHERE type = 'table'",
            [],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if found != 0 || tables != 0 {
        return Err(format!(
            "schema version {found} with {tables} tables: not made by Loam"
        ));
    }
    transaction
        .execute_batch(SCHEMA)
        .map_err(|error| error.to_string())?;
    transaction.commit().map_err(|error| error.to_string())
}

// ─── Requests ─────────────────────────────────────────────────────────────────

/// One of the four commands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Command {
    Open,
    Read,
    Write,
    Move,
}

impl Command {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "store_open" => Some(Command::Open),
            "store_read" => Some(Command::Read),
            "store_write" => Some(Command::Write),
            "store_move" => Some(Command::Move),
            _ => None,
        }
    }

    /// What a request this command cannot read answers: `store_move`'s refusals are the move's.
    fn malformed(self) -> StoreError {
        match self {
            Command::Move => StoreError::moving("The move's request could not be read."),
            _ => StoreError::storage("The store's request could not be read."),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OpenRequest {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadRequest {
    lease: String,
    op: ReadOp,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase", deny_unknown_fields)]
enum ReadOp {
    Get {
        table: String,
        id: String,
    },
    Query(crate::store_query::Query),
    Snapshot {},
    Count {},
    Journal {
        from: Option<f64>,
        to: Option<f64>,
        last: Option<u64>,
    },
    Health {},
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Put {
    table: String,
    id: String,
    value: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Remove {
    table: String,
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct JournalEntry {
    seq: i64,
    entry: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WriteRequest {
    lease: String,
    #[serde(default)]
    puts: Vec<Put>,
    #[serde(default)]
    removes: Vec<Remove>,
    journal: Option<JournalEntry>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MoveRequest {
    lease: String,
    step: MoveStep,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase", deny_unknown_fields)]
enum MoveStep {
    Begin {},
    Rows {
        puts: Vec<Put>,
    },
    Journal {
        entries: Vec<JournalEntry>,
    },
    Commit {
        counts: Value,
        digests: Option<Value>,
    },
    Abort {},
}

#[derive(Deserialize, PartialEq, Eq, Debug)]
#[serde(deny_unknown_fields)]
struct Counts {
    records: BTreeMap<String, u64>,
    journal: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Digests {
    #[serde(rename = "loam-store")]
    store: String,
    #[serde(rename = "loam-journal")]
    journal: String,
}

/// Whether `text` is JSON, checked without decoding its strings, at any depth (`store_json`).
fn is_json(text: &str) -> bool {
    crate::store_json::is_json(text)
}

/// The most equality keys one `query` takes: the adapter sends at most `MAX_PUSHED` (16) and lets `queryRows` apply
/// the rest, so SQLite's expression depth is never reached.
const MAX_FILTERS: usize = 64;

fn hex64(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

// ─── The store, on its thread ─────────────────────────────────────────────────

/// What the host fixed at start, which every page load's `store_open` reads the same.
#[derive(Debug, Clone, Default)]
pub struct StartFacts {
    /// macOS below 14 with `LOAM_DESKTOP_DATA_DIR` set: the webview's IndexedDB is the default store, another data
    /// directory's, so the shell neither moves nor drops.
    pub shared_webview_store: bool,
    /// This start's automatic backup, or `None` when no copy was due or the name was taken.
    pub last_backup: Option<LastBackup>,
}

/// The connection and the page load's lease. Only the store's thread touches it.
pub struct Store {
    connection: Connection,
    facts: StartFacts,
    lease: Option<String>,
    /// Whether this page load has called `store_open`.
    opened: bool,
    chunk_bytes: usize,
    chunks: u64,
}

impl Store {
    pub fn new(connection: Connection, facts: StartFacts) -> Self {
        Self {
            connection,
            facts,
            lease: None,
            opened: false,
            chunk_bytes: chunk_bytes(),
            chunks: 0,
        }
    }

    /// The main webview started a page load: the lease ends, and the next `store_open` issues a new one.
    pub fn page_started(&mut self) {
        self.lease = None;
        self.opened = false;
    }

    /// Answers one command's request body, as JSON. Bounded at [`MAX_REQUEST`] before it is read.
    pub fn handle(&mut self, command: Command, body: &[u8]) -> Result<Value, StoreError> {
        if body.len() > MAX_REQUEST {
            return Err(StoreError::new(
                REQUEST_TOO_LARGE,
                "The request is over 64 MiB.",
            ));
        }
        match command {
            Command::Open => {
                serde_json::from_slice::<OpenRequest>(body).map_err(|_| command.malformed())?;
                self.open()
            }
            Command::Read => {
                let request: ReadRequest =
                    serde_json::from_slice(body).map_err(|_| command.malformed())?;
                self.check_lease(&request.lease)?;
                self.read(request.op)
            }
            Command::Write => {
                let request: WriteRequest =
                    serde_json::from_slice(body).map_err(|_| command.malformed())?;
                self.check_lease(&request.lease)?;
                self.write(request)
            }
            Command::Move => {
                let request: MoveRequest =
                    serde_json::from_slice(body).map_err(|_| command.malformed())?;
                self.check_lease(&request.lease)?;
                self.step(request.step)
            }
        }
    }

    /// Checked here, on the store's thread, in the order requests and the page-load event arrive, so a write that
    /// passed an early check cannot land after the lease ended.
    fn check_lease(&self, lease: &str) -> Result<(), StoreError> {
        match &self.lease {
            Some(held) if held == lease => Ok(()),
            _ => Err(StoreError::stale()),
        }
    }

    fn state(&self) -> Result<State, StoreError> {
        read_state(&self.connection).map_err(|cause| {
            logged(
                "read store_state",
                cause,
                StoreError::storage("The store file could not complete the request."),
            )
        })
    }

    fn journal_last(connection: &Connection) -> rusqlite::Result<i64> {
        connection.query_row("SELECT coalesce(max(seq), 0) FROM journal", [], |row| {
            row.get(0)
        })
    }

    fn open(&mut self) -> Result<Value, StoreError> {
        if self.opened {
            return Err(StoreError::stale());
        }
        let state = self.state()?;
        let moved_from: Option<String> = self
            .connection
            .query_row(
                "SELECT value FROM desktop_meta WHERE key = 'moved_from'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| sqlite_failed("read moved_from", error))?;
        let moved_from = match moved_from {
            Some(text) => serde_json::from_str::<Value>(&text).map_err(|error| {
                logged(
                    "read moved_from",
                    error,
                    StoreError::storage("The store file could not complete the request."),
                )
            })?,
            None => Value::Null,
        };
        let journal_last = Self::journal_last(&self.connection)
            .map_err(|error| sqlite_failed("read the journal", error))?;
        let lease = crate::store_backup::lease();
        self.lease = Some(lease.clone());
        self.opened = true;
        Ok(json!({
            "lease": lease,
            "state": state.as_str(),
            "movedFrom": moved_from,
            "journalLast": journal_last,
            "sharedWebviewStore": self.facts.shared_webview_store,
            "lastBackup": self.facts.last_backup.as_ref().map(LastBackup::to_value),
        }))
    }

    fn read(&mut self, op: ReadOp) -> Result<Value, StoreError> {
        let connection = &self.connection;
        let failed = |error| sqlite_failed("read", error);
        match op {
            ReadOp::Get { table, id } => {
                let value: Option<String> = connection
                    .prepare_cached("SELECT value FROM records WHERE tbl = ?1 AND id = ?2")
                    .and_then(|mut statement| {
                        statement
                            .query_row(params![table, id], |row| row.get(0))
                            .optional()
                    })
                    .map_err(failed)?;
                Ok(value.map_or(Value::Null, Value::String))
            }
            ReadOp::Query(query) => {
                if query.filters.len() > MAX_FILTERS {
                    return Err(StoreError::storage("A query names too many keys."));
                }
                crate::store_query::run(connection, &query).map_err(failed)
            }
            ReadOp::Snapshot {} => {
                let mut statement = connection
                    .prepare_cached("SELECT tbl, id, value FROM records ORDER BY tbl, id")
                    .map_err(failed)?;
                let rows = statement
                    .query_map([], |row| {
                        Ok(json!({
                            "table": row.get::<_, String>(0)?,
                            "id": row.get::<_, String>(1)?,
                            "value": row.get::<_, String>(2)?,
                        }))
                    })
                    .map_err(failed)?
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(failed)?;
                Ok(Value::Array(rows))
            }
            ReadOp::Count {} => count(connection).map_err(failed),
            ReadOp::Journal { from, to, last } => {
                if last.is_some_and(|last| last > 9_007_199_254_740_991) {
                    return Err(StoreError::storage(
                        "The journal range's last must be a safe integer, 0 or more.",
                    ));
                }
                let from = from.unwrap_or(f64::NEG_INFINITY);
                let to = to.unwrap_or(f64::INFINITY);
                if from.is_nan() || to.is_nan() || from > to || last == Some(0) {
                    return Ok(json!([]));
                }
                // Bounds outside SQLite's integers stay as wide as they say.
                let from = if from.is_finite() { from } else { -1e300 };
                let to = if to.is_finite() { to } else { 1e300 };
                let entries = match last {
                    None => connection
                        .prepare_cached(
                            "SELECT entry FROM journal WHERE seq >= ?1 AND seq <= ?2 ORDER BY seq",
                        )
                        .and_then(|mut statement| {
                            statement
                                .query_map(params![from, to], |row| row.get::<_, String>(0))?
                                .collect::<rusqlite::Result<Vec<_>>>()
                        }),
                    Some(last) => connection
                        .prepare_cached(
                            "SELECT entry FROM (SELECT seq, entry FROM journal WHERE seq >= ?1 AND seq <= ?2 ORDER BY seq DESC LIMIT ?3) ORDER BY seq",
                        )
                        .and_then(|mut statement| {
                            statement
                                .query_map(params![from, to, last as i64], |row| {
                                    row.get::<_, String>(0)
                                })?
                                .collect::<rusqlite::Result<Vec<_>>>()
                        }),
                }
                .map_err(failed)?;
                Ok(json!(entries))
            }
            ReadOp::Health {} => {
                let tables: i64 = connection
                    .query_row("SELECT count(DISTINCT tbl) FROM records", [], |row| {
                        row.get(0)
                    })
                    .map_err(failed)?;
                Ok(
                    json!({ "status": "ok", "version": SCHEMA_VERSION, "tables": tables, "uptime": 0 }),
                )
            }
        }
    }

    fn write(&mut self, request: WriteRequest) -> Result<Value, StoreError> {
        if self.state()? != State::Ready {
            return Err(StoreError::storage(
                "The store is not ready for writes yet.",
            ));
        }
        if request.puts.iter().any(|put| !is_json(&put.value))
            || request
                .journal
                .as_ref()
                .is_some_and(|journal| !is_json(&journal.entry))
        {
            return Err(StoreError::storage("A value is not JSON."));
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| sqlite_failed("begin a write", error))?;
        if let Some(journal) = &request.journal {
            let last = Self::journal_last(&transaction)
                .map_err(|error| sqlite_failed("read the journal", error))?;
            if journal.seq != last + 1 {
                return Err(StoreError::new(
                    JOURNAL_CONFLICT,
                    "The journal entry is not the next: reload Loam.",
                ));
            }
        }
        {
            let mut put = transaction
                .prepare_cached(
                    "INSERT OR REPLACE INTO records (tbl, id, value) VALUES (?1, ?2, ?3)",
                )
                .map_err(|error| sqlite_failed("write a record", error))?;
            for row in &request.puts {
                put.execute(params![row.table, row.id, row.value])
                    .map_err(|error| sqlite_failed("write a record", error))?;
            }
            let mut remove = transaction
                .prepare_cached("DELETE FROM records WHERE tbl = ?1 AND id = ?2")
                .map_err(|error| sqlite_failed("delete a record", error))?;
            for row in &request.removes {
                remove
                    .execute(params![row.table, row.id])
                    .map_err(|error| sqlite_failed("delete a record", error))?;
            }
            if let Some(journal) = &request.journal {
                transaction
                    .prepare_cached("INSERT INTO journal (seq, entry) VALUES (?1, ?2)")
                    .and_then(|mut statement| {
                        statement.execute(params![journal.seq, journal.entry])
                    })
                    .map_err(|error| sqlite_failed("append to the journal", error))?;
            }
        }
        transaction
            .commit()
            .map_err(|error| sqlite_failed("commit a write", error))?;
        Ok(Value::Null)
    }

    fn step(&mut self, step: MoveStep) -> Result<Value, StoreError> {
        let state = self.state()?;
        if state == State::Ready {
            return Err(StoreError::moving("The store is ready: it takes no move."));
        }
        let failed = |error| {
            logged(
                "move",
                error,
                StoreError::moving("The move's step could not be written."),
            )
        };
        match step {
            MoveStep::Begin {} => {
                let transaction = self
                    .connection
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(failed)?;
                transaction
                    .execute_batch(
                        "DELETE FROM records; DELETE FROM journal; UPDATE desktop_meta SET value = 'moving' WHERE key = 'store_state';",
                    )
                    .map_err(failed)?;
                transaction.commit().map_err(failed)?;
                self.chunks = 0;
                eprintln!("loam-desktop: store move: begun");
                Ok(json!({ "chunkBytes": self.chunk_bytes }))
            }
            MoveStep::Rows { puts } => {
                if state != State::Moving {
                    return Err(StoreError::moving("Rows arrive only while moving."));
                }
                if puts.iter().any(|put| !is_json(&put.value)) {
                    return Err(StoreError::moving("A value is not JSON."));
                }
                let transaction = self
                    .connection
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(failed)?;
                {
                    let mut put = transaction
                        .prepare_cached(
                            "INSERT OR REPLACE INTO records (tbl, id, value) VALUES (?1, ?2, ?3)",
                        )
                        .map_err(failed)?;
                    for row in &puts {
                        put.execute(params![row.table, row.id, row.value])
                            .map_err(failed)?;
                    }
                }
                transaction.commit().map_err(failed)?;
                self.chunk_written();
                Ok(Value::Null)
            }
            MoveStep::Journal { entries } => {
                if state != State::Moving {
                    return Err(StoreError::moving(
                        "Journal entries arrive only while moving.",
                    ));
                }
                if entries.iter().any(|entry| !is_json(&entry.entry)) {
                    return Err(StoreError::moving("An entry is not JSON."));
                }
                let transaction = self
                    .connection
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(failed)?;
                {
                    let mut insert = transaction
                        .prepare_cached("INSERT INTO journal (seq, entry) VALUES (?1, ?2)")
                        .map_err(failed)?;
                    for entry in &entries {
                        insert
                            .execute(params![entry.seq, entry.entry])
                            .map_err(failed)?;
                    }
                }
                transaction.commit().map_err(failed)?;
                self.chunk_written();
                Ok(Value::Null)
            }
            MoveStep::Commit { counts, digests } => self.commit(counts, digests),
            MoveStep::Abort {} => {
                let transaction = self
                    .connection
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(failed)?;
                transaction
                    .execute_batch(
                        "DELETE FROM records; DELETE FROM journal; UPDATE desktop_meta SET value = 'empty' WHERE key = 'store_state';",
                    )
                    .map_err(failed)?;
                transaction.commit().map_err(failed)?;
                eprintln!("loam-desktop: store move: aborted");
                Ok(Value::Null)
            }
        }
    }

    fn chunk_written(&mut self) {
        self.chunks += 1;
        eprintln!("loam-desktop: store move: chunk {} written", self.chunks);
    }

    fn commit(&mut self, counts_given: Value, digests: Option<Value>) -> Result<Value, StoreError> {
        let counts: Counts = serde_json::from_value(counts_given.clone())
            .map_err(|_| StoreError::moving("The move's counts could not be read."))?;
        let zero = counts.journal == 0 && counts.records.values().all(|&count| count == 0);
        match (&digests, zero) {
            (Some(_), true) => {
                return Err(StoreError::moving(
                    "A move with nothing in it takes no digests.",
                ));
            }
            (None, false) => return Err(StoreError::moving("The move's digests are missing.")),
            (Some(given), false) => {
                let read: Digests = serde_json::from_value(given.clone())
                    .map_err(|_| StoreError::moving("The move's digests could not be read."))?;
                if !hex64(&read.store) || !hex64(&read.journal) {
                    return Err(StoreError::moving(
                        "Each digest is a lowercase SHA-256 in hex.",
                    ));
                }
            }
            (None, true) => {}
        }
        let failed = |error| {
            logged(
                "commit the move",
                error,
                StoreError::moving("The move could not be committed."),
            )
        };
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(failed)?;
        let found = count(&transaction).map_err(failed)?;
        let found: Counts =
            serde_json::from_value(found).expect("the store's own counts read back");
        if found != counts {
            eprintln!(
                "loam-desktop: store move: the recount differs (records {:?}, journal {})",
                found.records.values().sum::<u64>(),
                found.journal
            );
            return Err(StoreError::moving(
                "The move's recount differs from its counts.",
            ));
        }
        let check: String = transaction
            .query_row("PRAGMA quick_check", [], |row| row.get(0))
            .map_err(failed)?;
        if check != "ok" {
            eprintln!("loam-desktop: store move: quick_check failed");
            return Err(StoreError::moving("The store file did not pass its check."));
        }
        if let Some(digests) = digests {
            let moved_from = json!({
                "from": "indexeddb",
                "at": crate::store_backup::iso_time(SystemTime::now()),
                "counts": counts_given,
                "digests": digests,
            });
            transaction
                .execute(
                    "INSERT OR REPLACE INTO desktop_meta (key, value) VALUES ('moved_from', ?1)",
                    params![moved_from.to_string()],
                )
                .map_err(failed)?;
        }
        transaction
            .execute(
                "UPDATE desktop_meta SET value = 'ready' WHERE key = 'store_state'",
                [],
            )
            .map_err(failed)?;
        let journal_last = Self::journal_last(&transaction).map_err(failed)?;
        transaction.commit().map_err(failed)?;
        eprintln!("loam-desktop: store move: committed");
        Ok(json!({ "journalLast": journal_last }))
    }

    /// At exit: checkpoint the WAL into the file and truncate it, so a cleanly closed file is whole without its `-wal`.
    /// Answers whether it is: a reader outside the app holding an older snapshot (a tool, `store backup`) can keep the
    /// checkpoint from finishing, and SQLite says so in its answer's `busy` column rather than as an error, so that
    /// case is logged too, since then a copy of `loam.sqlite` alone would miss the frames still in its `-wal`.
    pub fn close(self) -> bool {
        let checkpoint = self
            .connection
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            });
        let whole = match checkpoint {
            Ok((0, _, _)) => true,
            Ok((_, log, done)) => {
                eprintln!(
                    "loam-desktop: store: the exit checkpoint was blocked by a reader ({done} of {log} frames); copy loam.sqlite-wal with loam.sqlite, or use `loam-desktop store backup`"
                );
                false
            }
            Err(error) => {
                eprintln!("loam-desktop: store: the exit checkpoint failed ({error})");
                false
            }
        };
        if let Err((_, error)) = self.connection.close() {
            eprintln!("loam-desktop: store: closing the file failed ({error})");
        }
        whole
    }
}

/// Rows per table (a table with none absent) and the journal's count, as `count` and `commit` read them.
fn count(connection: &Connection) -> rusqlite::Result<Value> {
    let mut statement =
        connection.prepare_cached("SELECT tbl, count(*) FROM records GROUP BY tbl")?;
    let records = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?
        .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
    let journal: i64 =
        connection.query_row("SELECT count(*) FROM journal", [], |row| row.get(0))?;
    Ok(json!({ "records": records, "journal": journal }))
}

/// The move's chunk: 4 MiB, or `LOAM_DESKTOP_STORE_CHUNK_BYTES` in a debug build, so a test makes many.
fn chunk_bytes() -> usize {
    if cfg!(debug_assertions)
        && let Some(bytes) = std::env::var("LOAM_DESKTOP_STORE_CHUNK_BYTES")
            .ok()
            .and_then(|text| text.parse::<usize>().ok())
            .filter(|&bytes| bytes > 0)
    {
        return bytes;
    }
    CHUNK_BYTES
}

// ─── The thread ───────────────────────────────────────────────────────────────

enum Job {
    Call {
        command: Command,
        body: Vec<u8>,
        reply: tokio::sync::oneshot::Sender<Result<Value, StoreError>>,
    },
    PageStarted,
    Close(std::sync::mpsc::Sender<()>),
}

/// The store's thread and its channel, or the code its start failed with, which every command then answers.
pub struct StoreHandle {
    jobs: Result<std::sync::Mutex<std::sync::mpsc::Sender<Job>>, StoreError>,
    worker: std::sync::Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl StoreHandle {
    /// Starts the store's thread over `store`.
    pub fn start(store: Store) -> Self {
        let (sender, receiver) = std::sync::mpsc::channel::<Job>();
        let worker = std::thread::Builder::new()
            .name("loam-store".into())
            .spawn(move || {
                let mut store = store;
                while let Ok(job) = receiver.recv() {
                    match job {
                        Job::Call {
                            command,
                            body,
                            reply,
                        } => {
                            let _ = reply.send(store.handle(command, &body));
                        }
                        Job::PageStarted => store.page_started(),
                        Job::Close(done) => {
                            let _ = store.close();
                            let _ = done.send(());
                            return;
                        }
                    }
                }
                let _ = store.close();
            })
            .expect("the store's thread");
        Self {
            jobs: Ok(std::sync::Mutex::new(sender)),
            worker: std::sync::Mutex::new(Some(worker)),
        }
    }

    /// A store whose start failed with `code` ([`LOCKED`] or [`UNAVAILABLE`]).
    pub fn failed(code: &'static str) -> Self {
        Self {
            jobs: Err(start_failure(code)),
            worker: std::sync::Mutex::new(None),
        }
    }

    /// The code the start failed with, if it did.
    pub fn failure(&self) -> Option<&'static str> {
        self.jobs.as_ref().err().map(|error| error.code)
    }

    fn send(&self, job: Job) -> bool {
        match &self.jobs {
            Ok(jobs) => jobs
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .send(job)
                .is_ok(),
            Err(_) => false,
        }
    }

    /// Sends one request to the store's thread and awaits its answer. A request over [`MAX_REQUEST`] is refused here,
    /// before it is queued.
    pub async fn call(&self, command: Command, body: Vec<u8>) -> Result<Value, StoreError> {
        if let Err(error) = &self.jobs {
            return Err(*error);
        }
        if body.len() > MAX_REQUEST {
            return Err(too_large());
        }
        let (reply, answer) = tokio::sync::oneshot::channel();
        if !self.send(Job::Call {
            command,
            body,
            reply,
        }) {
            return Err(StoreError::storage("The store has closed."));
        }
        answer
            .await
            .unwrap_or_else(|_| Err(StoreError::storage("The store has closed.")))
    }

    /// [`StoreHandle::call`], for a caller outside an async runtime (the test harness).
    pub fn call_blocking(&self, command: Command, body: Vec<u8>) -> Result<Value, StoreError> {
        if let Err(error) = &self.jobs {
            return Err(*error);
        }
        if body.len() > MAX_REQUEST {
            return Err(too_large());
        }
        let (reply, answer) = tokio::sync::oneshot::channel();
        if !self.send(Job::Call {
            command,
            body,
            reply,
        }) {
            return Err(StoreError::storage("The store has closed."));
        }
        answer
            .blocking_recv()
            .unwrap_or_else(|_| Err(StoreError::storage("The store has closed.")))
    }

    /// The main webview started a page load (Tauri's `on_page_load` `Started`): queued behind every request already
    /// sent, so the lease ends in the order the thread sees.
    pub fn page_started(&self) {
        self.send(Job::PageStarted);
    }

    /// Checkpoints and closes the file, then joins the thread. Later calls answer that the store has closed.
    pub fn close(&self) {
        let (done, wait) = std::sync::mpsc::channel();
        if self.send(Job::Close(done)) {
            let _ = wait.recv();
        }
        if let Some(worker) = self
            .worker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
        {
            let _ = worker.join();
        }
    }
}

fn too_large() -> StoreError {
    StoreError::new(REQUEST_TOO_LARGE, "The request is over 64 MiB.")
}

/// A writer that refuses to hold more than [`MAX_REQUEST`] bytes, so an oversized JSON body is never written out whole.
struct Bounded(Vec<u8>);

impl std::io::Write for Bounded {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if self.0.len() + bytes.len() > MAX_REQUEST {
            return Err(std::io::Error::other("over the bound"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// `value` written out as JSON, refused once it passes [`MAX_REQUEST`].
pub(crate) fn bounded_json(value: &Value) -> Result<Vec<u8>, StoreError> {
    let mut out = Bounded(Vec::new());
    serde_json::to_writer(&mut out, value).map_err(|_| too_large())?;
    Ok(out.0)
}

/// The request body of an IPC call: Tauri's parsed JSON written back out, or raw bytes as sent, refused over
/// [`MAX_REQUEST`] before a copy of the whole is made.
pub fn body_of(request: &tauri::ipc::Request<'_>) -> Result<Vec<u8>, StoreError> {
    match request.body() {
        tauri::ipc::InvokeBody::Json(value) => bounded_json(value),
        tauri::ipc::InvokeBody::Raw(bytes) if bytes.len() > MAX_REQUEST => Err(too_large()),
        tauri::ipc::InvokeBody::Raw(bytes) => Ok(bytes.clone()),
    }
}

/// Opens the store at start, after `store.lock` is held, and runs the automatic backup when the start is the app's
/// default mode (`backup`), before any IPC command and any write of this run.
pub fn start(dir: &Path, backup: bool, shared_webview_store: bool) -> StoreHandle {
    let existed = dir.join(FILE).is_file();
    match open_file(dir) {
        Ok(connection) => {
            let ready = matches!(read_state(&connection), Ok(State::Ready));
            let last_backup = if backup {
                crate::store_backup::sweep_partials(dir);
                if existed && ready {
                    auto_backup(&connection, dir, SystemTime::now())
                } else {
                    None
                }
            } else {
                None
            };
            StoreHandle::start(Store::new(
                connection,
                StartFacts {
                    shared_webview_store,
                    last_backup,
                },
            ))
        }
        Err(code) => StoreHandle::failed(code),
    }
}

#[cfg(test)]
#[path = "store_tests.rs"]
mod tests;
