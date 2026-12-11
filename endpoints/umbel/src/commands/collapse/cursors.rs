//! A space's cursor files moved to cursor file version 1 and cursor version 2 (the phase 7
//! specification, section 1 item 6; D234, D259): each
//! `state/spaces/<space>/cursors/<key>.json` at version 0 holding cursor version 0's plain form,
//! `v0:<space>:<seq>`, becomes version 1 holding cursor version 2's, `v2:<space>:<seq>`, with the
//! same space and position; nothing else of the file changes. The host's own files are workspace
//! data, so they are migrated; a cursor a client holds is not, and the host refuses it.
//!
//! A file is read whole and checked before anything is written: cursor file version 0 holding a
//! version 0 cursor, or version 1 holding a version 2 cursor, with every field the host reads and
//! no other. A newer file version is refused as unknown; anything else the migrator cannot place
//! without changing what it means is refused as unhealthy, naming the file, as is a symbolic link
//! (the backup does not follow one). A cursor of a newer version is refused as unknown. Hidden
//! files are the host's temporaries and are left as they are, as is a file not named like a
//! cursor key, which the host never reads.

use std::fs;
use std::path::Path;

use afd::CommandError;
use serde_json::Value;
use umbel_store::state::{CursorRecord, CursorStore};
use umbel_store_embedded::state::FileCursors;

use super::{io, unknown, unplaceable};
use crate::events::Cursor;
use crate::versions::{CURSOR_FILE_VERSION, RETIRED_CURSOR_FILE_VERSIONS};
use crate::workspace::{SpaceId, Workspace};

/// Whether `stem` is a cursor key: the lowercase hex SHA-256 the host names each file by.
fn is_key(stem: &str) -> bool {
    stem.len() == 64
        && stem
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// The record in the file at `path` (`at` names it), moved to cursor file version 1 and cursor
/// version 2 when it is version 0 holding a version 0 cursor; `None` when it is current.
fn moved(path: &Path, at: &str) -> Result<Option<CursorRecord>, CommandError> {
    let bytes = fs::read(path).map_err(|error| io(path, error))?;
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|error| unplaceable(format!("{at} is not JSON ({error})")))?;
    let version = match value.get("version").and_then(Value::as_u64) {
        Some(version) => match u32::try_from(version) {
            Ok(v) if v == CURSOR_FILE_VERSION || RETIRED_CURSOR_FILE_VERSIONS.contains(&v) => v,
            _ => {
                return Err(unknown(format!(
                    "{at} is cursor file version {version}, which this umbel does not know"
                )));
            }
        },
        None => return Err(unknown(format!("{at} has no cursor file version"))),
    };
    let record: CursorRecord = serde_json::from_value(value.clone())
        .map_err(|error| unplaceable(format!("{at} is not a cursor file ({error})")))?;
    if serde_json::to_value(&record).ok().as_ref() != Some(&value) {
        return Err(unplaceable(format!(
            "{at} holds a field a cursor file does not"
        )));
    }
    if let Some(newer) = Cursor::newer_version(&record.cursor) {
        return Err(unknown(format!(
            "{at} holds a cursor of version {newer}, which this umbel does not know"
        )));
    }
    if version == CURSOR_FILE_VERSION {
        if Cursor::parse(&record.cursor).is_ok() {
            return Ok(None);
        }
        return Err(unplaceable(format!(
            "{at} holds `{}`, not a cursor",
            record.cursor.chars().take(64).collect::<String>()
        )));
    }
    match Cursor::parse_retired(&record.cursor) {
        Ok(cursor) => Ok(Some(CursorRecord {
            version: CURSOR_FILE_VERSION,
            cursor: cursor.to_string(),
            ..record
        })),
        Err(_) => Err(unplaceable(format!(
            "{at} holds `{}`, not a version 0 cursor",
            record.cursor.chars().take(64).collect::<String>()
        ))),
    }
}

/// Move (or, without `write`, count) the cursor files of `space` whose cursor is version 0's.
pub(super) fn files(
    workspace: &Workspace,
    space: &SpaceId,
    write: bool,
) -> Result<usize, CommandError> {
    let layout = workspace.layout();
    let dir = layout.cursors_dir(space);
    // `workspace backup` copies what is under `state/` without following a link, so a link here
    // would be written through without its backup.
    if fs::symlink_metadata(&dir).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Err(unplaceable(format!(
            "{} is a symbolic link, which the backup does not copy",
            dir.display()
        )));
    }
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(io(&dir, error)),
    };
    let mut keys = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| io(&dir, error))?;
        let name = entry.file_name();
        let Some(stem) = name.to_str().and_then(|name| name.strip_suffix(".json")) else {
            continue;
        };
        if !is_key(stem) {
            continue;
        }
        let kind = entry
            .file_type()
            .map_err(|error| io(&entry.path(), error))?;
        if kind.is_symlink() {
            return Err(unplaceable(format!(
                "{} is a symbolic link, which the backup does not copy",
                entry.path().display()
            )));
        }
        if !kind.is_file() {
            continue;
        }
        keys.push(stem.to_owned());
    }
    keys.sort();
    let cursors = FileCursors::new(&layout.space_states_dir());
    let mut count = 0;
    for key in keys {
        let path = dir.join(format!("{key}.json"));
        let at = path.display().to_string();
        let Some(record) = moved(&path, &at)? else {
            continue;
        };
        count += 1;
        if write {
            crate::store::run_off_runtime(|| cursors.write(space.as_str(), &key, &record))
                .map_err(|error| io(&path, error))?;
        }
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(dir: &Path, text: &str) -> std::path::PathBuf {
        let path = dir.join(format!("{}.json", "a".repeat(64)));
        fs::write(&path, text).expect("written");
        path
    }

    fn code(dir: &Path, text: &str) -> Result<bool, String> {
        let path = file(dir, text);
        moved(&path, "the file")
            .map(|moved| moved.is_some())
            .map_err(|error| error.code)
    }

    #[test]
    fn only_a_version_0_cursor_moves_as_it_was_written() {
        let dir = tempfile::tempdir().expect("a directory");
        let line = |cursor: &str, version: u32| {
            format!(
                r#"{{"version":{version},"actor":{{"kind":"human","id":"local"}},"consumer":"default","cursor":"{cursor}","updatedAt":"t"}}"#
            )
        };
        assert_eq!(code(dir.path(), &line("v0:main:2", 0)), Ok(true));
        assert_eq!(code(dir.path(), &line("v2:main:2", 1)), Ok(false));
        let unhealthy = Err("WORKSPACE_UNHEALTHY".to_owned());
        assert_eq!(code(dir.path(), &line("v0:other:2", 0)), Ok(true));
        assert_eq!(code(dir.path(), &line("v2:main:2", 0)), unhealthy);
        assert_eq!(code(dir.path(), &line("v0:main:2", 1)), unhealthy);
        assert_eq!(code(dir.path(), &line("v0:main:02", 0)), unhealthy);
        assert_eq!(code(dir.path(), &line("v1.AAAA", 0)), unhealthy);
        assert_eq!(code(dir.path(), "{"), unhealthy);
        let unknown = Err("WORKSPACE_VERSION_UNKNOWN".to_owned());
        assert_eq!(code(dir.path(), &line("v0:main:2", 2)), unknown);
        assert_eq!(code(dir.path(), &line("v2:main:2", 2)), unknown);
        assert_eq!(code(dir.path(), &line("v3:main:2", 0)), unknown);
        assert_eq!(code(dir.path(), &line("v3:main:2", 1)), unknown);
        assert_eq!(code(dir.path(), &line("v3.AAAA", 0)), unknown);
        let extra = line("v0:main:2", 0).replace("\"updatedAt\"", "\"extra\":1,\"updatedAt\"");
        assert_eq!(code(dir.path(), &extra), unhealthy);
        let moved = moved(&file(dir.path(), &line("v0:main:2", 0)), "f")
            .expect("it moves")
            .expect("it changed");
        assert_eq!(moved.version, CURSOR_FILE_VERSION);
        assert_eq!(moved.cursor, "v2:main:2");
        assert_eq!(moved.updated_at, "t");
    }
}
