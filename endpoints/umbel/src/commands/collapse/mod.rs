//! The collapse of events, provenance envelopes, proposals, memory records and cursors to one
//! version each (the phase 7 specification, section 1; D259;
//! [#1931](https://github.com/lushly-dev/afd/issues/1931)): what `umbel workspace migrate`
//! rewrites under `state/` after its backup.
//!
//! - The journal (`state/journal.jsonl` and its closed segments): each line that becomes an event and was stamped with event version 0 to 4 has its `dev.umbel/` envelope
//!   keys rewritten so version 5 reads the envelope its own version read (`retired`), and
//!   nothing else of it; every other line keeps its bytes. The write-ahead file of the required
//!   journal policy (`state/journal.ahead.jsonl`) holds intents, outcomes and approvals, none of
//!   them a journal entry or a versioned shape, and is left as it is.
//! - Each space's event stream: each line of version 0 to 4 becomes version 5, its envelope as
//!   every stored envelope moves, D233's writer-only access made explicit, and checked against
//!   what the moved journal entry projects, when the journal still holds it. Every line's cursor
//!   of version 0 becomes version 2's (`streams`). The derived `events.idx` and
//!   `events.vis.sqlite3` are removed; they are rebuilt from the stream.
//! - Each space's cursor files (`cursors`): version 0 holding a version 0 cursor becomes version 1
//!   holding cursor version 2, at the same position. A cursor a client holds is not the
//!   workspace's: the host refuses it (section 1 item 6). Principals and locators are on the wire
//!   only, so nothing here moves them.
//! - Each embedded space's stores (`umbel_store_embedded::collapse`): every envelope a row holds,
//!   the knowledge plugin's proposals (`proposal`), and store traits version 5.
//!
//! [`plan`] reads everything and writes nothing, refusing any line or row it does not know or
//! cannot place; the command takes its backup only after it, and [`apply`] then writes under the
//! workspace lock and every space's projection lock. A file is replaced whole, by rename, only
//! when a line of it changed, so a second run finds nothing to do and an interrupted one can run
//! again.

mod cursors;
mod proposal;
mod retired;
mod streams;

use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, BufReader, Write as _};
use std::path::{Path, PathBuf};
use std::time::Duration;

use afd::CommandError;
use serde_json::{Value, json};
use umbel_store_embedded::collapse::{CollapseError, SpacePlan};

use crate::versions::{CURSOR_FILE_VERSION, CURSOR_VERSION, EVENT_VERSION, PROVENANCE_VERSION};
use crate::workspace::{SpaceId, Workspace, codes};

use retired::LineRefusal;

/// What the collapse of one workspace rewrites: see the module's description.
#[derive(Default)]
pub(super) struct Collapse {
    /// Journal lines to move, by the version each was stamped with.
    journal: BTreeMap<u32, usize>,
    /// Event lines to move, by space and version.
    events: BTreeMap<(String, u32), usize>,
    /// Each embedded space's store plan, when it has something to do.
    stores: Vec<(String, SpacePlan)>,
    /// Proposals to move, by space and version.
    proposals: BTreeMap<(String, u64), usize>,
    /// Version 0 cursors on event lines to move, by the stream file that holds them.
    cursors: BTreeMap<String, usize>,
    /// Version 0 cursor files to move to version 1, by the cursors directory that holds them.
    cursor_files: BTreeMap<String, usize>,
}

impl Collapse {
    /// Whether the workspace needs nothing.
    pub(super) fn is_empty(&self) -> bool {
        self.journal.is_empty()
            && self.events.is_empty()
            && self.stores.is_empty()
            && self.proposals.is_empty()
            && self.cursors.is_empty()
            && self.cursor_files.is_empty()
    }

    /// The `migrated` entries of the command's result.
    pub(super) fn migrated(&self) -> Vec<Value> {
        let mut out = Vec::new();
        for (from, count) in &self.journal {
            out.push(json!({
                "shape": "event", "file": "state/journal.jsonl", "from": from, "to": EVENT_VERSION, "count": count,
            }));
        }
        for ((space, from), count) in &self.events {
            out.push(json!({
                "shape": "event", "file": format!("state/spaces/{space}/events.jsonl"), "from": from, "to": EVENT_VERSION, "count": count,
            }));
        }
        for (space, plan) in &self.stores {
            for (from, count) in &plan.envelope_versions {
                out.push(json!({
                    "shape": "provenance-envelope", "file": format!("state/spaces/{space}/store"), "from": from, "to": PROVENANCE_VERSION, "count": count,
                }));
            }
            for (file, from) in &plan.traits {
                out.push(json!({
                    "shape": "store-traits", "file": format!("state/spaces/{space}/store/{file}"), "from": from, "to": umbel_store::STORE_TRAITS_VERSION,
                }));
            }
            // Memory record version 1 held envelope version 2 or older, and version 2 held 3 or 4.
            let mut records: BTreeMap<u32, usize> = BTreeMap::new();
            for (envelope, count) in &plan.memory_versions {
                *records
                    .entry(if *envelope <= 2 { 1 } else { 2 })
                    .or_default() += count;
            }
            for (from, count) in records {
                out.push(json!({
                    "shape": "memory-record", "file": format!("state/spaces/{space}/store/{}", umbel_store_embedded::MEMORY_FILE), "from": from, "to": crate::versions::MEMORY_VERSION, "count": count,
                }));
            }
        }
        for ((space, from), count) in &self.proposals {
            out.push(json!({
                "shape": "proposal", "file": format!("state/spaces/{space}/store/store.sqlite3"), "from": from, "to": 5, "count": count,
            }));
        }
        for (file, count) in &self.cursors {
            out.push(json!({
                "shape": "cursor", "file": file, "from": 0, "to": CURSOR_VERSION, "count": count,
            }));
        }
        for (file, count) in &self.cursor_files {
            out.push(json!({
                "shape": "cursor-file", "file": file, "from": 0, "to": CURSOR_FILE_VERSION, "count": count,
            }));
        }
        out
    }
}

fn refused(code: &'static str, what: String, suggestion: &str) -> CommandError {
    CommandError::new(code, format!("{what}; nothing was changed"))
        .with_suggestion(suggestion)
        .with_retryable(false)
}

/// A version this umbel does not know: newer, or none.
fn unknown(what: String) -> CommandError {
    refused(
        codes::WORKSPACE_VERSION_UNKNOWN,
        what,
        "A newer version was written by a newer umbel: run that umbel, or restore the backup taken before it upgraded the workspace.",
    )
}

/// Something the migrator cannot place without changing what it means.
fn unplaceable(what: String) -> CommandError {
    refused(
        codes::WORKSPACE_UNHEALTHY,
        format!("{what}, which the migration cannot move without changing what it means"),
        "Run `umbel workspace doctor` and repair what it reports, or restore a backup, then run umbel workspace migrate again; report the line or row if the workspace is healthy.",
    )
}

fn io(path: &Path, error: impl std::fmt::Display) -> CommandError {
    crate::workspace::WorkspaceError::unwritable(path, error).to_command_error()
}

/// A directory or file under `state/` that is a symbolic link: `workspace backup` copies what is
/// there without following a link, so the migrator would rewrite it with no backup taken.
fn linked(path: &Path) -> CommandError {
    unplaceable(format!(
        "{} is a symbolic link, which the backup does not copy",
        path.display()
    ))
}

/// The journal's files, oldest first: the closed segments, then the active file. The write-ahead
/// file holds no journal entry and is not one of them.
fn journal_files(workspace: &Workspace) -> Result<Vec<PathBuf>, CommandError> {
    let layout = workspace.layout();
    let mut segments: Vec<(u64, PathBuf)> = Vec::new();
    let dir = layout.journal_segments_dir();
    // `workspace backup` does not follow a link, so the journal read through one, the folder, a
    // segment or the active file, would be rewritten without a copy (#4872).
    if fs::symlink_metadata(&dir).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Err(linked(&dir));
    }
    match fs::read_dir(&dir) {
        Ok(entries) => {
            for entry in entries {
                let entry = entry.map_err(|error| io(&dir, error))?;
                let name = entry.file_name();
                if let Some((first, _)) = name.to_str().and_then(crate::journal::parse_segment_name)
                {
                    if entry.file_type().is_ok_and(|kind| kind.is_symlink()) {
                        return Err(linked(&entry.path()));
                    }
                    segments.push((first, entry.path()));
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(io(&dir, error)),
    }
    segments.sort();
    let mut files: Vec<PathBuf> = segments.into_iter().map(|(_, path)| path).collect();
    let active = layout.journal_file();
    if fs::symlink_metadata(&active).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Err(linked(&active));
    }
    if active.is_file() {
        files.push(active);
    }
    Ok(files)
}

/// The spaces with a directory under `state/spaces/`, sorted.
fn space_dirs(workspace: &Workspace) -> Result<Vec<SpaceId>, CommandError> {
    let dir = workspace.layout().space_states_dir();
    if fs::symlink_metadata(&dir).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Err(linked(&dir));
    }
    let mut spaces = Vec::new();
    match fs::read_dir(&dir) {
        Ok(entries) => {
            for entry in entries {
                let entry = entry.map_err(|error| io(&dir, error))?;
                let named_space = entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| SpaceId::parse(name).is_ok());
                if named_space && entry.file_type().is_ok_and(|kind| kind.is_symlink()) {
                    return Err(linked(&entry.path()));
                }
                if entry.file_type().is_ok_and(|kind| kind.is_dir())
                    && let Some(space) = entry
                        .file_name()
                        .to_str()
                        .and_then(|name| SpaceId::parse(name).ok())
                {
                    spaces.push(space);
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(io(&dir, error)),
    }
    spaces.sort();
    Ok(spaces)
}

/// Each complete line of `path` through `each`, which returns the line's replacement or `None`;
/// a last line without its newline is kept as it is. With `write`, the file is replaced, by
/// rename, when a line changed. Returns how many changed.
fn rewrite_lines(
    path: &Path,
    write: bool,
    mut each: impl FnMut(usize, &[u8]) -> Result<Option<Vec<u8>>, CommandError>,
) -> Result<usize, CommandError> {
    let file = fs::File::open(path).map_err(|error| io(path, error))?;
    let mut reader = BufReader::new(file);
    let temp = path.with_file_name(format!(
        ".{}.migrating",
        path.file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default()
    ));
    let left = || {
        io(
            &temp,
            "it is left from an interrupted run; remove it when no other run is in progress, then run the command again",
        )
    };
    // Found by the plan too, so the refusal comes before the backup is taken.
    if !write && fs::symlink_metadata(&temp).is_ok() {
        return Err(left());
    }
    let mut out = if write {
        let file = crate::archive::create_file_0600(&temp).map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                left()
            } else {
                io(&temp, error)
            }
        })?;
        Some(std::io::BufWriter::new(file))
    } else {
        None
    };
    let result = (|| {
        let mut changed = 0;
        let mut line = Vec::new();
        let mut number = 0;
        loop {
            line.clear();
            let read = reader
                .read_until(b'\n', &mut line)
                .map_err(|error| io(path, error))?;
            if read == 0 {
                break;
            }
            number += 1;
            let complete = line.last() == Some(&b'\n');
            let body = if complete {
                &line[..line.len() - 1]
            } else {
                &line[..]
            };
            let replaced = if complete && !body.iter().all(u8::is_ascii_whitespace) {
                each(number, body)?
            } else {
                None
            };
            if let Some(out) = out.as_mut() {
                match &replaced {
                    Some(new) => {
                        out.write_all(new).map_err(|error| io(&temp, error))?;
                        out.write_all(b"\n").map_err(|error| io(&temp, error))?;
                    }
                    None => out.write_all(&line).map_err(|error| io(&temp, error))?,
                }
            }
            changed += usize::from(replaced.is_some());
        }
        Ok(changed)
    })();
    let Some(out) = out else {
        return result;
    };
    let finish =
        |out: std::io::BufWriter<fs::File>, changed: usize| -> Result<usize, CommandError> {
            let file = out.into_inner().map_err(|error| io(&temp, error.error()))?;
            if changed == 0 {
                drop(file);
                let _ = fs::remove_file(&temp);
                return Ok(0);
            }
            let permissions = fs::metadata(path)
                .map_err(|error| io(path, error))?
                .permissions();
            file.set_permissions(permissions)
                .map_err(|error| io(&temp, error))?;
            file.sync_all().map_err(|error| io(&temp, error))?;
            drop(file);
            fs::rename(&temp, path).map_err(|error| io(path, error))?;
            if let Some(parent) = path.parent()
                && let Ok(dir) = fs::File::open(parent)
            {
                let _ = dir.sync_all();
            }
            Ok(changed)
        };
    match result {
        Ok(changed) => finish(out, changed).inspect_err(|_| {
            let _ = fs::remove_file(&temp);
        }),
        Err(error) => {
            drop(out);
            let _ = fs::remove_file(&temp);
            Err(error)
        }
    }
}

/// The line, read as a journal entry, and the space whose event it becomes.
fn journal_line(
    path: &Path,
    number: usize,
    body: &[u8],
) -> Result<Option<(retired::Line, SpaceId)>, CommandError> {
    let value: Value = serde_json::from_slice(body).map_err(|error| {
        unplaceable(format!(
            "{} line {number} is not JSON ({error})",
            path.display()
        ))
    })?;
    let entry: afd::JournalEntry = serde_json::from_value(value.clone()).map_err(|error| {
        unplaceable(format!(
            "{} line {number} is not a journal entry ({error})",
            path.display()
        ))
    })?;
    Ok(crate::events::candidate_space(&entry.result)
        .map(|space| (retired::Line { value, entry }, space)))
}

/// Move (or, without `write`, count) the journal's lines.
fn journal(workspace: &Workspace, write: bool) -> Result<BTreeMap<u32, usize>, CommandError> {
    let mut versions: BTreeMap<u32, usize> = BTreeMap::new();
    for path in journal_files(workspace)? {
        rewrite_lines(&path, write, |number, body| {
            let Some((line, space)) = journal_line(&path, number, body)? else {
                return Ok(None);
            };
            let version = retired::stamped(
                line.value
                    .pointer("/result/metadata")
                    .and_then(Value::as_object),
            );
            match retired::migrate_line(&line, &space) {
                Ok(None) => Ok(None),
                Ok(Some(moved)) => {
                    let from = version.and_then(|v| u32::try_from(v).ok()).unwrap_or(0);
                    *versions.entry(from).or_default() += 1;
                    serde_json::to_vec(&moved).map(Some).map_err(|error| {
                        unplaceable(format!("{} line {number}: {error}", path.display()))
                    })
                }
                Err(LineRefusal::Unknown(what)) => Err(unknown(format!(
                    "{} line {number} (journal entry {}) {what}",
                    path.display(),
                    line.entry.seq
                ))),
                Err(LineRefusal::Unplaceable(what)) => Err(unplaceable(format!(
                    "{} line {number} (journal entry {}) {what}",
                    path.display(),
                    line.entry.seq
                ))),
            }
        })?;
    }
    Ok(versions)
}

/// The body hook for a space's store, counting the proposals it moves.
fn store_plan(
    space_dir: &Path,
    space: &SpaceId,
    namespaces: &std::collections::BTreeSet<String>,
    busy: Duration,
    proposals: &mut BTreeMap<(String, u64), usize>,
) -> Result<SpacePlan, CommandError> {
    let counted = std::cell::RefCell::new(BTreeMap::<u64, usize>::new());
    let hook = |ns: &str, kind: &str, body: &Value| {
        let moved = proposal::migrate(namespaces, ns, kind, body)?;
        if moved.is_some()
            && let Some(from) = body.get("version").and_then(Value::as_u64)
        {
            *counted.borrow_mut().entry(from).or_default() += 1;
        }
        Ok(moved)
    };
    let plan =
        umbel_store_embedded::collapse::plan(space_dir, &hook, busy).map_err(
            |error| match error {
                CollapseError::Refused(umbel_store::collapse::Refusal::UnknownVersion(what)) => {
                    unknown(format!("space {space}: {what}"))
                }
                CollapseError::Refused(umbel_store::collapse::Refusal::Unreadable(what)) => {
                    unplaceable(format!("space {space}: {what}"))
                }
                CollapseError::Store(error) => crate::store::command_error(&error),
            },
        )?;
    for (from, count) in counted.into_inner() {
        *proposals.entry((space.to_string(), from)).or_default() += count;
    }
    Ok(plan)
}

/// What collapsing the workspace rewrites, reading only.
///
/// # Errors
/// `WORKSPACE_VERSION_UNKNOWN` for a version this umbel does not know, `WORKSPACE_UNHEALTHY` for
/// a line or row it cannot move, or the error reading a file.
pub(super) fn plan(workspace: &Workspace) -> Result<Collapse, CommandError> {
    let busy = Duration::from_millis(workspace.config().store.lock_timeout_ms);
    let namespaces =
        crate::commands::proposal_kind::knowledge_namespaces(&workspace.config().plugins);
    let journal = journal(workspace, false)?;
    let mut events = BTreeMap::new();
    let mut stores = Vec::new();
    let mut proposals = BTreeMap::new();
    let mut cursors = BTreeMap::new();
    let mut cursor_files = BTreeMap::new();
    for space in space_dirs(workspace)? {
        let moved = streams::stream(workspace, &space, false)?;
        for (from, count) in moved.events {
            events.insert((space.to_string(), from), count);
        }
        if moved.cursors > 0 {
            cursors.insert(format!("state/spaces/{space}/events.jsonl"), moved.cursors);
        }
        // Every space's, declared or not: the backup copies every space's events and cursors.
        let files = cursors::files(workspace, &space, false)?;
        if files > 0 {
            cursor_files.insert(format!("state/spaces/{space}/cursors"), files);
        }
        if !workspace.has_space(space.as_str()) {
            continue;
        }
        let dir = workspace.layout().space_state_dir(&space);
        let plan = store_plan(&dir, &space, &namespaces, busy, &mut proposals)?;
        if !plan.is_empty() {
            stores.push((space.to_string(), plan));
        }
    }
    Ok(Collapse {
        journal,
        events,
        stores,
        proposals,
        cursors,
        cursor_files,
    })
}

/// Collapse the workspace, after its backup: the journal under the workspace lock, then each
/// space's stream under its projection lock as well, then each space's stores.
///
/// # Errors
/// As [`plan`]'s, `WORKSPACE_LOCK_TIMEOUT`, and `STORE_CONFLICT` when a store row changed while it
/// was being moved (that database is left as it was; run the command again).
pub(super) fn apply(workspace: &Workspace) -> Result<(), CommandError> {
    let busy = Duration::from_millis(workspace.config().store.lock_timeout_ms);
    let namespaces =
        crate::commands::proposal_kind::knowledge_namespaces(&workspace.config().plugins);
    let spaces = space_dirs(workspace)?;
    {
        let _lock = workspace.lock().map_err(|error| error.to_command_error())?;
        let log = crate::journal::file_log(workspace.layout(), &workspace.config().journal, None);
        let timeout_ms = workspace.config().journal.lock_timeout_ms;
        let mut _space_locks = Vec::with_capacity(spaces.len());
        for space in &spaces {
            _space_locks.push(log.lock_space(space.as_str()).map_err(|error| {
                crate::events::EventsError::from_state(error, timeout_ms).to_command_error()
            })?);
        }
        journal(workspace, true)?;
        for space in &spaces {
            streams::stream(workspace, space, true)?;
            cursors::files(workspace, space, true)?;
        }
    }
    let mut proposals = BTreeMap::new();
    // The stores of a space the configuration no longer declares stay as they are: the backup
    // leaves them out (no host opens them), so moving them would leave no copy to go back to. A
    // run after the space is declared again moves them.
    for space in spaces
        .iter()
        .filter(|space| workspace.has_space(space.as_str()))
    {
        let dir = workspace.layout().space_state_dir(space);
        let plan = store_plan(&dir, space, &namespaces, busy, &mut proposals)?;
        if plan.is_empty() {
            continue;
        }
        umbel_store_embedded::collapse::apply(&dir, &plan, busy).map_err(|error| match error {
            CollapseError::Store(error) => crate::store::command_error(&error),
            CollapseError::Refused(refusal) => unplaceable(format!("space {space}: {refusal}")),
        })?;
    }
    Ok(())
}
