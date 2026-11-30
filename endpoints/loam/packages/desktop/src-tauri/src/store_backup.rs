//! Copies of the store file (phase 6 specification, 10.5): the automatic backup at each start (D182, "Automatic
//! backups"), `loam-desktop store backup --out <file>` and `loam-desktop store path`, both decided from the arguments
//! before Tauri starts, as `mcp` is. Every copy uses SQLite's online backup API, so it is one consistent snapshot of
//! records and journal, and includes the frames of an un-checkpointed `-wal`.
use crate::store::{BACKUP_FAILED, FILE};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The folder beside the file that keeps the automatic copies.
pub const BACKUPS: &str = "backups";
/// How many renamed copies the automatic backup keeps.
pub const KEEP: usize = 5;

/// The page load's lease: 32 random bytes, base64url without padding.
pub fn lease() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("the operating system's random source");
    base64url(&bytes)
}

fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut text = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        let digits = chunk.len() + 1;
        for index in 0..digits {
            text.push(ALPHABET[((n >> (18 - 6 * index)) & 63) as usize] as char);
        }
    }
    text
}

/// A time's UTC fields: year, month, day, hour, minute, second, millisecond.
fn utc(time: SystemTime) -> (i64, u32, u32, u32, u32, u32, u32) {
    let since = time.duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO);
    let millis = since.as_millis() as i64;
    let (days, rest) = (millis.div_euclid(86_400_000), millis.rem_euclid(86_400_000));
    // Howard Hinnant's `civil_from_days`.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    let rest = rest as u32;
    (
        year,
        month,
        day,
        rest / 3_600_000,
        rest / 60_000 % 60,
        rest / 1000 % 60,
        rest % 1000,
    )
}

/// ISO 8601 in UTC to the millisecond, as JavaScript's `toISOString` writes it.
pub fn iso_time(time: SystemTime) -> String {
    let (year, month, day, hour, minute, second, milli) = utc(time);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{milli:03}Z")
}

/// A copy's name: `loam-<YYYYMMDDTHHMMSSmmmZ>.sqlite`, fixed width, so the names sort as the times do.
pub fn copy_name(time: SystemTime) -> String {
    let (year, month, day, hour, minute, second, milli) = utc(time);
    format!("loam-{year:04}{month:02}{day:02}T{hour:02}{minute:02}{second:02}{milli:03}Z.sqlite")
}

/// Whether `name` is a renamed copy (`partial` false) or one still being made (`partial` true). Nothing else in
/// `backups/` is ever touched.
pub fn is_copy_name(name: &str, partial: bool) -> bool {
    let Some(stem) = name.strip_prefix("loam-") else {
        return false;
    };
    let Some(time) = stem.strip_suffix(if partial {
        "Z.sqlite.partial"
    } else {
        "Z.sqlite"
    }) else {
        return false;
    };
    let bytes = time.as_bytes();
    bytes.len() == 18
        && bytes[8] == b'T'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| index == 8 || byte.is_ascii_digit())
}

/// This start's automatic backup, as `store_open` answers it: `{ at, ok }`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LastBackup {
    pub at: String,
    pub ok: bool,
}

impl LastBackup {
    pub fn to_value(&self) -> Value {
        json!({ "at": self.at, "ok": self.ok })
    }
}

/// Creates `path` with `create_new`, owner-only on POSIX, so an existing file is refused and never replaced.
fn create_new_owner_only(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

/// Syncs a folder after a rename into it, where the platform can (POSIX); Windows commits the rename with the file.
fn sync_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::fs::File::open(dir)?.sync_all()
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        Ok(())
    }
}

/// Copies `source` into the new, empty file at `to` with the online backup API, leaves the copy in the rollback
/// journal (one file, no `-wal`), checks it with `PRAGMA integrity_check` and syncs it. Answers the copy's counts.
fn copy_into(source: &Connection, to: &Path) -> Result<(i64, i64), String> {
    // The file `create_new` reserved, by its absolute path and never as a URI.
    let mut copy = Connection::open_with_flags(absolute(to), crate::store::PATH_FLAGS)
        .map_err(|error| error.to_string())?;
    {
        let backup =
            rusqlite::backup::Backup::new(source, &mut copy).map_err(|error| error.to_string())?;
        // Every page in one step, on one read of the source: a step-by-step copy restarts whenever another
        // connection writes, so a busy app could starve it. On WAL the read never blocks the writer.
        use rusqlite::backup::StepResult;
        let mut tries = 0;
        loop {
            match backup.step(-1).map_err(|error| error.to_string())? {
                StepResult::Done => break,
                StepResult::More => {}
                StepResult::Busy | StepResult::Locked if tries < 500 => {
                    tries += 1;
                    std::thread::sleep(Duration::from_millis(10));
                }
                _ => return Err("the store stayed locked during the copy".into()),
            }
        }
    }
    let mode: String = copy
        .query_row("PRAGMA journal_mode = DELETE", [], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    if !mode.eq_ignore_ascii_case("delete") {
        return Err(format!("the copy's journal_mode is {mode}"));
    }
    let check: String = copy
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    if check != "ok" {
        return Err(format!("integrity_check answered {check}"));
    }
    let records: i64 = copy
        .query_row("SELECT count(*) FROM records", [], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    let journal: i64 = copy
        .query_row("SELECT count(*) FROM journal", [], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    copy.close().map_err(|(_, error)| error.to_string())?;
    std::fs::OpenOptions::new()
        .write(true)
        .open(to)
        .and_then(|file| file.sync_all())
        .map_err(|error| error.to_string())?;
    Ok((records, journal))
}

/// Deletes each `.partial` a crash left in `<dir>/backups/` during a copy or its check. Only names matching the
/// pattern are touched.
pub fn sweep_partials(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir.join(BACKUPS)) else {
        return;
    };
    for entry in entries.flatten() {
        if entry
            .file_name()
            .to_str()
            .is_some_and(|name| is_copy_name(name, true))
            && let Err(error) = std::fs::remove_file(entry.path())
        {
            eprintln!("loam-desktop: a leftover backup could not be deleted ({error})");
        }
    }
}

/// Creates `<dir>/backups/` owner-only (0700 on POSIX, a mode never reset afterwards) when it is missing.
fn backups_dir(dir: &Path) -> std::io::Result<PathBuf> {
    let backups = dir.join(BACKUPS);
    if !backups.is_dir() {
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match builder.create(&backups) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    Ok(backups)
}

/// The automatic backup (D182): a copy of a `ready` file at `now`, made on the host's own connection right after it
/// opens and before the window. A failure removes the `.partial`, keeps the older copies, logs
/// `DESKTOP_STORE_BACKUP_FAILED` and answers `ok: false`; the app starts anyway. A name already taken, `.partial` or
/// not, skips the copy (`None`). Once a copy is renamed and the folder synced, only the five newest copies by the time
/// in their names are kept, never deleting the copy just made.
pub fn auto_backup(connection: &Connection, dir: &Path, now: SystemTime) -> Option<LastBackup> {
    let at = iso_time(now);
    let name = copy_name(now);
    let failed = |reason: String| {
        eprintln!("loam-desktop: {BACKUP_FAILED}: the backup at start failed ({reason})");
        Some(LastBackup {
            at: at.clone(),
            ok: false,
        })
    };
    let backups = match backups_dir(dir) {
        Ok(backups) => backups,
        Err(error) => return failed(error.to_string()),
    };
    let copy = backups.join(&name);
    let partial = backups.join(format!("{name}.partial"));
    if std::fs::symlink_metadata(&copy).is_ok() || std::fs::symlink_metadata(&partial).is_ok() {
        eprintln!("loam-desktop: the backup at start was skipped: {name} is taken");
        return None;
    }
    if let Err(error) = create_new_owner_only(&partial) {
        if error.kind() == std::io::ErrorKind::AlreadyExists {
            return None;
        }
        return failed(error.to_string());
    }
    if let Err(reason) = copy_into(connection, &partial) {
        let _ = std::fs::remove_file(&partial);
        return failed(reason);
    }
    if let Err(error) = std::fs::rename(&partial, &copy).and_then(|()| sync_dir(&backups)) {
        let _ = std::fs::remove_file(&partial);
        return failed(error.to_string());
    }
    prune(&backups, &name);
    Some(LastBackup { at, ok: true })
}

/// Keeps the [`KEEP`] newest renamed copies and `made`, deleting the rest of the copies; nothing else is touched.
fn prune(backups: &Path, made: &str) {
    let Ok(entries) = std::fs::read_dir(backups) else {
        return;
    };
    let mut copies: Vec<String> = entries
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| is_copy_name(name, false))
        .collect();
    copies.sort_unstable_by(|a, b| b.cmp(a));
    for old in copies
        .iter()
        .skip(KEEP)
        .filter(|name| name.as_str() != made)
    {
        if let Err(error) = std::fs::remove_file(backups.join(old)) {
            // The copy was made and checked, so `lastBackup` stays `ok`; the log says the folder is growing.
            eprintln!(
                "loam-desktop: {BACKUP_FAILED}: an old copy, {old}, could not be deleted ({error}); more than five are kept"
            );
        }
    }
}

// ─── `loam-desktop store` ─────────────────────────────────────────────────────

const USAGE: &str = "usage: loam-desktop store backup --out <file> | loam-desktop store path";

/// `loam-desktop store backup --out <file>` and `loam-desktop store path`. Neither takes `store.lock` or writes the
/// store file. Answers the exit status.
pub fn run(args: &[String]) -> i32 {
    let Some(dir) = crate::store::store_dir() else {
        eprintln!("loam-desktop: no data directory: set LOAM_DESKTOP_DATA_DIR");
        return 2;
    };
    let (status, out) = run_in(&dir, args);
    print!("{out}");
    status
}

/// [`run`] against `<store dir>` `dir`: the exit status and what goes to stdout. Refusals go to stderr.
pub fn run_in(dir: &Path, args: &[String]) -> (i32, String) {
    match args {
        [command] if command == "path" => (0, format!("{}\n", absolute(&dir.join(FILE)).display())),
        [command, flag, out] if command == "backup" && flag == "--out" => {
            match backup(dir, Path::new(out)) {
                Ok(report) => (0, format!("{report}\n")),
                Err(reason) => {
                    eprintln!(
                        "{}",
                        json!({ "code": BACKUP_FAILED, "message": "The backup was not made.", "reason": reason })
                    );
                    (1, String::new())
                }
            }
        }
        _ => {
            eprintln!("{USAGE}");
            (2, String::new())
        }
    }
}

fn absolute(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Opens `loam.sqlite` read-only and copies it to `out`, created with `create_new` (an existing file is refused and
/// never removed), then checked with `PRAGMA integrity_check`. A failure after the copy began removes it. Answers
/// `{ path, bytes, records, journal }`.
pub fn backup(dir: &Path, out: &Path) -> Result<Value, String> {
    let file = dir.join(FILE);
    if !file.is_file() {
        return Err(format!("{} does not exist", file.display()));
    }
    let source = Connection::open_with_flags(
        absolute(&file),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| format!("{FILE} could not be opened: {error}"))?;
    source
        .busy_timeout(Duration::from_millis(5000))
        .map_err(|error| error.to_string())?;
    let version: i64 = source
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|error| format!("{FILE} could not be read: {error}"))?;
    if version != 1 {
        return Err(format!("{FILE} was not made by Loam"));
    }
    create_new_owner_only(out).map_err(|error| {
        if error.kind() == std::io::ErrorKind::AlreadyExists {
            format!("{} already exists", out.display())
        } else {
            format!("{} could not be created: {error}", out.display())
        }
    })?;
    match copy_into(&source, out) {
        Ok((records, journal)) => {
            let bytes = std::fs::metadata(out)
                .map(|metadata| metadata.len())
                .unwrap_or(0);
            Ok(json!({
                "path": absolute(out).display().to_string(),
                "bytes": bytes,
                "records": records,
                "journal": journal,
            }))
        }
        Err(reason) => {
            let _ = std::fs::remove_file(out);
            Err(reason)
        }
    }
}

// ─── macOS: the webview's IndexedDB per data directory ───────────────────────

/// The main webview's `data_store_identifier` when `LOAM_DESKTOP_DATA_DIR` is set: the first 16 bytes of the SHA-256
/// of the data directory's canonical path. WKWebView ignores `data_directory`, so without it every such run on a Mac
/// shares the default store.
pub fn data_store_identifier(data: &Path) -> [u8; 16] {
    use sha2::{Digest, Sha256};
    let canonical = std::fs::canonicalize(data).unwrap_or_else(|_| data.to_path_buf());
    let digest = Sha256::digest(canonical.to_string_lossy().as_bytes());
    let mut identifier = [0u8; 16];
    identifier.copy_from_slice(&digest[..16]);
    identifier
}

/// macOS's major version from `SystemVersion.plist`, or `None` when it cannot be read.
pub fn macos_major(plist: &str) -> Option<u32> {
    let after = plist.split("<key>ProductVersion</key>").nth(1)?;
    let value = after.split("<string>").nth(1)?.split("</string>").next()?;
    value.trim().split('.').next()?.parse().ok()
}

/// Whether the shell's IndexedDB is another data directory's (10.5's macOS paragraph): `LOAM_DESKTOP_DATA_DIR` is set
/// and wry cannot give the webview its own store, below macOS 14 (or a version that cannot be read). Never elsewhere.
pub fn shared_webview_store(data_dir_set: bool) -> bool {
    if !cfg!(target_os = "macos") || !data_dir_set {
        return false;
    }
    std::fs::read_to_string("/System/Library/CoreServices/SystemVersion.plist")
        .ok()
        .as_deref()
        .and_then(macos_major)
        .is_none_or(|major| major < 14)
}
