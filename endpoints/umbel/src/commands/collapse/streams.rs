//! A space's event stream moved to event version 5: each line of version 0 to 4 becomes version 5
//! with its envelope moved as every stored envelope is ([`umbel_store::collapse::stored_envelope`]),
//! D233's version 3 plugin event made its writer's alone, and a version 0 event given the plugin
//! the gate stamped on its journal entry. When the journal still holds that entry, the moved event
//! must be the event version 5 projects from the moved entry, or the stream is refused: a rebuild
//! gives the stream the migrator wrote.
//!
//! Every line's `cursor`, whatever its event version, of version 0's plain form becomes version
//! 2's with the same space and position (`v0:<space>:<seq>` to `v2:<space>:<seq>`, D259), and
//! nothing else of a version 5 line changes; a cursor of neither form is refused.

use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;

use afd::{CommandError, JournalEntry};
use serde_json::Value;
use umbel_store::collapse::{Collapsed, Refusal, stored_envelope};

use super::retired::{self, LineRefusal};
use super::{journal_files, journal_line, linked, rewrite_lines, unknown, unplaceable};
use crate::events::{Cursor, Event};
use crate::versions::EVENT_VERSION;
use crate::workspace::{SpaceId, Workspace};

/// The journal's entries of one space in order, each as version 5 reads it once moved.
struct JournalWalk<'a> {
    space: &'a SpaceId,
    files: std::vec::IntoIter<PathBuf>,
    current: Option<(PathBuf, BufReader<fs::File>, usize)>,
}

impl<'a> JournalWalk<'a> {
    fn new(workspace: &Workspace, space: &'a SpaceId) -> Result<Self, CommandError> {
        Ok(Self {
            space,
            files: journal_files(workspace)?.into_iter(),
            current: None,
        })
    }

    /// The next entry of the space, moved.
    fn next_entry(&mut self) -> Result<Option<JournalEntry>, CommandError> {
        loop {
            if self.current.is_none() {
                let Some(path) = self.files.next() else {
                    return Ok(None);
                };
                let file = fs::File::open(&path).map_err(|error| super::io(&path, error))?;
                self.current = Some((path, BufReader::new(file), 0));
            }
            let Some((path, reader, number)) = self.current.as_mut() else {
                continue;
            };
            let mut line = Vec::new();
            let read = reader
                .read_until(b'\n', &mut line)
                .map_err(|error| super::io(path, error))?;
            if read == 0 || line.last() != Some(&b'\n') {
                self.current = None;
                continue;
            }
            *number += 1;
            let body = &line[..line.len() - 1];
            if body.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let Some((line, space)) = journal_line(path, *number, body)? else {
                continue;
            };
            if &space != self.space {
                continue;
            }
            return match retired::migrate_line(&line, &space) {
                Ok(None) => Ok(Some(line.entry)),
                Ok(Some(moved)) => serde_json::from_value(moved).map(Some).map_err(|error| {
                    unplaceable(format!("{} line {number}: {error}", path.display()))
                }),
                // The journal's own pass reports these with their line.
                Err(LineRefusal::Unknown(what) | LineRefusal::Unplaceable(what)) => Err(
                    unplaceable(format!("{} line {number} {what}", path.display())),
                ),
            };
        }
    }

    /// The space's entry with journal sequence `seq`, when the journal still holds it. Calls must
    /// ask for increasing `seq`.
    fn find(
        &mut self,
        seq: u64,
        held: &mut Option<JournalEntry>,
    ) -> Result<Option<JournalEntry>, CommandError> {
        loop {
            match held.take() {
                Some(entry) if entry.seq == seq => return Ok(Some(entry)),
                Some(entry) if entry.seq > seq => {
                    *held = Some(entry);
                    return Ok(None);
                }
                _ => {}
            }
            match self.next_entry()? {
                Some(entry) => *held = Some(entry),
                None => return Ok(None),
            }
        }
    }
}

/// `value`, an event of `space` older than version 5 (`at` names its line), as version 5.
fn migrate_event(
    space: &SpaceId,
    value: &Value,
    version: u64,
    entry: Option<&JournalEntry>,
    at: &str,
) -> Result<Event, CommandError> {
    let mut moved = value.clone();
    let mut provenance = value.get("provenance").cloned().unwrap_or(Value::Null);
    // The notice on a memory-erase event is the host's, which no stored envelope holds: it is
    // carried past the collapse as written, and the journal comparison below checks it.
    let erasure = provenance
        .as_object_mut()
        .and_then(|map| map.remove("erasure"));
    let mut provenance = match stored_envelope(&provenance) {
        Ok(Collapsed::Current) => provenance,
        Ok(Collapsed::Migrated { envelope, .. }) => envelope,
        Err(Refusal::UnknownVersion(what)) => {
            return Err(unknown(format!("{at}: its provenance {what}")));
        }
        Err(Refusal::Unreadable(what)) => {
            return Err(unplaceable(format!("{at}: its provenance {what}")));
        }
    };
    if let Some(erasure) = erasure {
        provenance["erasure"] = erasure;
    }
    moved["provenance"] = provenance;
    let version = u32::try_from(version).unwrap_or(EVENT_VERSION);
    let access: Vec<String> = moved["provenance"]["access"]
        .as_array()
        .map(|tokens| {
            tokens
                .iter()
                .filter_map(|token| token.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    if let Some(access) = retired::d233(
        version,
        moved["provenance"]["plugin"].as_str(),
        &access,
        moved["provenance"]["principal"].as_str(),
    ) {
        moved["provenance"]["access"] =
            Value::Array(access.into_iter().map(Value::String).collect());
    }
    if version == 0
        && moved["provenance"]["plugin"].is_null()
        && let Some(plugin) = entry.and_then(crate::provenance::plugin_id)
    {
        moved["provenance"]["plugin"] = Value::String(plugin);
    }
    moved["version"] = Value::from(EVENT_VERSION);
    let event: Event = serde_json::from_value(moved)
        .map_err(|error| unplaceable(format!("{at} is not an event ({error})")))?;
    if let Some(entry) = entry {
        let mut projected = Event::from_entry(entry, space, event.seq)
            .map_err(|what| unplaceable(format!("{at} {what}")))?;
        projected.cursor.clone_from(&event.cursor);
        if projected != event {
            return Err(unplaceable(format!(
                "{at} is not what its journal entry {} projects at version {EVENT_VERSION}",
                entry.seq
            )));
        }
    }
    Ok(event)
}

/// A version 5 event's envelope must be version 5 too: a newer one is refused as unknown, and an
/// older one, which no host writes in a version 5 event, as unplaceable.
fn current_provenance(value: &Value, at: &str) -> Result<(), CommandError> {
    match value.pointer("/provenance/version").and_then(Value::as_u64) {
        Some(version) if version == u64::from(umbel_store::ENVELOPE_VERSION) => Ok(()),
        Some(version) if version < u64::from(umbel_store::ENVELOPE_VERSION) => Err(unplaceable(
            format!("{at} is event version {EVENT_VERSION} with an envelope of version {version}"),
        )),
        _ => Err(unknown(format!(
            "{at} is event version {EVENT_VERSION} with an envelope of version `{}`, not a version this umbel knows",
            value.pointer("/provenance/version").unwrap_or(&Value::Null)
        ))),
    }
}

/// The cursor version 2 gives the line `value` (`at` names it) when it holds version 0's, the same
/// space and position; `None` when it holds version 2's.
fn moved_cursor(value: &Value, at: &str) -> Result<Option<String>, CommandError> {
    let text = value.get("cursor").and_then(Value::as_str).unwrap_or("");
    if Cursor::parse(text).is_ok() {
        return Ok(None);
    }
    if let Some(version) = Cursor::newer_version(text) {
        return Err(unknown(format!(
            "{at} holds a cursor of version {version}, which this umbel does not know"
        )));
    }
    Cursor::parse_retired(text)
        .map(|cursor| Some(cursor.to_string()))
        .map_err(|_| {
            unplaceable(format!(
                "{at} holds `{}`, not a cursor",
                text.chars().take(64).collect::<String>()
            ))
        })
}

/// `value`, a version 5 line, with its version 0 cursor moved to `cursor`: the same line in every
/// other field, or refused when the host's event does not hold every field it does.
fn with_cursor(value: &Value, cursor: String, at: &str) -> Result<Vec<u8>, CommandError> {
    let mut event: Event = serde_json::from_value(value.clone())
        .map_err(|error| unplaceable(format!("{at} is not an event ({error})")))?;
    if serde_json::to_value(&event).ok().as_ref() != Some(value) {
        return Err(unplaceable(format!(
            "{at} holds a field an event version {EVENT_VERSION} does not"
        )));
    }
    event.cursor = cursor;
    Ok(event.to_line().into_bytes())
}

/// What moving one stream moves: its lines by the event version each held, and how many lines'
/// cursors move from version 0 to 2.
#[derive(Default)]
pub(super) struct Moved {
    pub(super) events: BTreeMap<u32, usize>,
    pub(super) cursors: usize,
}

/// Move (or, without `write`, count) `space`'s event stream, by the version each line held.
pub(super) fn stream(
    workspace: &Workspace,
    space: &SpaceId,
    write: bool,
) -> Result<Moved, CommandError> {
    let space_dir = workspace.layout().space_state_dir(space);
    match fs::symlink_metadata(&space_dir) {
        Ok(meta) if meta.file_type().is_symlink() => return Err(linked(&space_dir)),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Moved::default());
        }
        Err(error) => return Err(super::io(&space_dir, error)),
    }
    let path = workspace.layout().events_file(space);
    // `workspace backup` does not follow a link, so a stream read through one would be rewritten
    // without a copy (#5159).
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.file_type().is_symlink() => return Err(linked(&path)),
        Ok(meta) if !meta.file_type().is_file() => return Ok(Moved::default()),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Moved::default());
        }
        Err(error) => return Err(super::io(&path, error)),
    }
    let mut walk = JournalWalk::new(workspace, space)?;
    let mut held = None;
    let mut versions: BTreeMap<u32, usize> = BTreeMap::new();
    let mut cursors = 0;
    let changed = rewrite_lines(&path, write, |number, body| {
        let at = || format!("{} line {number}", path.display());
        let mut value: Value = serde_json::from_slice(body)
            .map_err(|error| unplaceable(format!("{} is not JSON ({error})", at())))?;
        let cursor = match value.get("version").and_then(Value::as_u64) {
            Some(version) if version <= u64::from(EVENT_VERSION) => moved_cursor(&value, &at())?,
            _ => None,
        };
        cursors += usize::from(cursor.is_some());
        let version = match value.get("version").and_then(Value::as_u64) {
            Some(version) if version == u64::from(EVENT_VERSION) => {
                current_provenance(&value, &at())?;
                return cursor
                    .map(|cursor| with_cursor(&value, cursor, &at()))
                    .transpose();
            }
            Some(version) if version < u64::from(EVENT_VERSION) => version,
            Some(version) => {
                return Err(unknown(format!(
                    "{} is event version {version}, newer than this umbel reads ({EVENT_VERSION})",
                    at()
                )));
            }
            None => {
                return Err(unknown(format!("{} has no event version", at())));
            }
        };
        let journal_seq = value
            .get("journalSeq")
            .and_then(Value::as_u64)
            .ok_or_else(|| unplaceable(format!("{} names no journal entry", at())))?;
        let entry = walk.find(journal_seq, &mut held)?;
        if let Some(cursor) = cursor {
            value["cursor"] = Value::String(cursor);
        }
        let event = migrate_event(space, &value, version, entry.as_ref(), &at())?;
        *versions
            .entry(u32::try_from(version).unwrap_or(EVENT_VERSION))
            .or_default() += 1;
        Ok(Some(event.to_line().into_bytes()))
    })?;
    if write && changed > 0 {
        // Derived from the stream, and rebuilt from it when absent.
        let name = |suffix: &str| path.with_extension(suffix);
        for derived in [
            name("idx"),
            name("vis.sqlite3"),
            name("vis.sqlite3-wal"),
            name("vis.sqlite3-shm"),
            name("vis.sqlite3-journal"),
        ] {
            match fs::remove_file(&derived) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(super::io(&derived, error)),
            }
        }
    }
    Ok(Moved {
        events: versions,
        cursors,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn example(name: &str) -> Value {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("schemas/examples")
            .join(format!("{name}.json"));
        serde_json::from_str(&fs::read_to_string(path).expect("the example")).expect("JSON")
    }

    fn space() -> SpaceId {
        SpaceId::parse("main").expect("a space")
    }

    #[test]
    fn a_memory_erase_event_keeps_its_notice() {
        let old = example("event.v3.erasure");
        let event = migrate_event(&space(), &old, 3, None, "line 1").expect("it moves");
        let moved = serde_json::to_value(&event).expect("an event");
        assert_eq!(moved["version"], json!(EVENT_VERSION));
        assert_eq!(moved["provenance"]["version"], json!(5));
        assert_eq!(moved["provenance"]["erasure"], old["provenance"]["erasure"]);
    }

    #[test]
    fn a_lines_version_0_cursor_becomes_version_2_at_the_same_position() {
        let code = |error: CommandError| error.code;
        let mut line = example("event.v5");
        assert_eq!(moved_cursor(&line, "l").map_err(code), Ok(None));
        line["cursor"] = json!("v0:main:88");
        assert_eq!(
            moved_cursor(&line, "l").map_err(code),
            Ok(Some("v2:main:88".to_owned()))
        );
        // The same space and position, whatever they are: only the prefix changes.
        line["cursor"] = json!("v0:other:87");
        assert_eq!(
            moved_cursor(&line, "l").map_err(code),
            Ok(Some("v2:other:87".to_owned()))
        );
        line["cursor"] = json!("v0:main:88");
        let moved: Value =
            serde_json::from_slice(&with_cursor(&line, "v2:main:88".to_owned(), "l").unwrap())
                .unwrap();
        assert_eq!(
            moved,
            example("event.v5"),
            "nothing else of the line changes"
        );
        for wrong in ["v0:main:01", "v1.AAAA", "v2.AAAA", ""] {
            line["cursor"] = json!(wrong);
            assert_eq!(
                moved_cursor(&line, "l").map_err(code),
                Err("WORKSPACE_UNHEALTHY".to_owned()),
                "{wrong}"
            );
        }
        line["cursor"] = json!("v3:main:88");
        assert_eq!(
            moved_cursor(&line, "l").map_err(code),
            Err("WORKSPACE_VERSION_UNKNOWN".to_owned())
        );
        // A field the host's event does not hold is not dropped by the move.
        let mut extra = example("event.v5");
        extra["cursor"] = json!("v0:main:88");
        extra["extra"] = json!(1);
        assert_eq!(
            with_cursor(&extra, "v2:main:88".to_owned(), "l").map_err(code),
            Err("WORKSPACE_UNHEALTHY".to_owned())
        );
    }

    #[test]
    fn an_unknown_envelope_in_an_event_is_refused_as_unknown() {
        let code = |error: CommandError| error.code;
        let mut old = example("event.v3");
        old["provenance"]["version"] = json!(9);
        let refused = migrate_event(&space(), &old, 3, None, "line 1").map(|_| ());
        assert_eq!(
            refused.map_err(code),
            Err("WORKSPACE_VERSION_UNKNOWN".to_owned())
        );
        let mut current = example("event.v5");
        assert_eq!(current_provenance(&current, "line 1").map_err(code), Ok(()));
        current["provenance"]["version"] = json!(6);
        assert_eq!(
            current_provenance(&current, "line 1").map_err(code),
            Err("WORKSPACE_VERSION_UNKNOWN".to_owned())
        );
        current["provenance"]["version"] = json!(3);
        assert_eq!(
            current_provenance(&current, "line 1").map_err(code),
            Err("WORKSPACE_UNHEALTHY".to_owned())
        );
    }
}
