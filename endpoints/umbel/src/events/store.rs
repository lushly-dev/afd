//! Stored cursors: one file per space, principal and consumer, written by atomic rename.
//!
//! `state/spaces/<space>/cursors/<cursor-key>.json`, where `<cursor-key>` is the lowercase hex
//! SHA-256 of `<actor kind>:<actor id>:<consumer>`, so no caller-chosen string becomes a path
//! (`schemas/cursor-file.v1.json`, holding cursor version 2's plain form). For a caller whose positions are sealed (phase 5 section 9.3)
//! the person the actor acts for is part of the key too (`<kind>:<id>`, a NUL byte, the person,
//! `:<consumer>`): every person using one OAuth client is that client acting for them, and each
//! keeps a cursor of their own. No lock: the last writer wins, and a reader sees the old file or
//! the new one, never a mix. The files are the embedded backend's [`FileCursors`], their one
//! implementation (phase 6 specification, section 3.1; #3284); the keys are derived here.

use super::cursor::Cursor;
use super::error::EventsError;
use crate::versions::{CURSOR_FILE_VERSION, CURSOR_VERSION, RETIRED_CURSOR_FILE_VERSIONS};
use crate::workspace::{Layout, SpaceId};
use afd::Actor;
use sha2::{Digest, Sha256};
use umbel_store::state::{CursorActor, CursorRecord, CursorStore, StateError, StoredCursor};
#[cfg(test)]
use umbel_store_embedded::state::FileCursors;

/// A cursor consumer name: `^[a-z0-9][a-z0-9._-]{0,63}$`.
pub(crate) fn valid_consumer(consumer: &str) -> bool {
    let mut chars = consumer.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && consumer.len() <= 64
        && chars
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

/// The name of an actor kind on the wire (`agent`).
fn kind_name(actor: &Actor) -> String {
    serde_json::to_value(actor.kind)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default()
}

/// The file stem for a principal and a consumer.
pub(crate) fn cursor_key(actor: &Actor, id: &str, consumer: &str) -> String {
    key_of(&kind_name(actor), id, consumer)
}

/// The file stem for a principal acting for `person`, when that is part of the key.
fn key_for(actor: &Actor, id: &str, person: Option<&str>, consumer: &str) -> String {
    match person {
        Some(person) => key_of(&kind_name(actor), &format!("{id}\u{0}{person}"), consumer),
        None => cursor_key(actor, id, consumer),
    }
}

/// The file stem for the principal `<kind>:<id>` and a consumer.
fn key_of(kind: &str, id: &str, consumer: &str) -> String {
    let digest = Sha256::digest(format!("{kind}:{id}:{consumer}").as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The workspace's cursor store, `state/spaces/`.
#[cfg(test)]
fn store(layout: &Layout) -> FileCursors {
    FileCursors::new(&layout.space_states_dir())
}

/// A cursor store's failure as the event log reports it, naming the file of `keys` the store's
/// message names (`<key>.json: <problem>`), or else the cursors directory of `space`.
fn events_error(layout: &Layout, space: &SpaceId, keys: &[&str], error: StateError) -> EventsError {
    let located = |message: String| {
        keys.iter()
            .find_map(|key| {
                message
                    .strip_prefix(&format!("{key}.json: "))
                    .map(|problem| (layout.cursor_file(space, key), problem.to_owned()))
            })
            .unwrap_or_else(|| (layout.cursors_dir(space), message))
    };
    match error {
        StateError::Corrupt { message, .. } => {
            let (path, problem) = located(message);
            EventsError::damaged(&path, problem)
        }
        StateError::Failed { message, .. } | StateError::Unavailable { message, .. } => {
            let (path, problem) = located(message);
            EventsError::io(&path, problem)
        }
        other => EventsError::io(&layout.cursors_dir(space), other),
    }
}

/// The cursor `actor` (whose id is `id`) acknowledged for `consumer` in `space`, if any.
#[cfg(test)]
pub(crate) fn read(
    layout: &Layout,
    space: &SpaceId,
    actor: &Actor,
    id: &str,
    consumer: &str,
) -> Result<Option<Cursor>, EventsError> {
    read_keys(layout, space, &cursor_key(actor, id, consumer), &[])
}

/// The cursor `actor` acknowledged for `consumer` in `space`, consulting the legacy principals
/// it stands for (phase 5 section 4.6, `[principal.equivalents]`): its own entry when there is
/// one (keyed with `person` when the caller's positions are sealed), else the first legacy
/// principal's in `legacy`'s order. Writing stays its own, so its first acknowledgement takes
/// over from the legacy cursor, which is never changed.
#[cfg(test)]
#[allow(dead_code)]
pub(crate) fn read_as(
    layout: &Layout,
    space: &SpaceId,
    who: (&Actor, &str, Option<&str>),
    consumer: &str,
    legacy: &[String],
) -> Result<Option<Cursor>, EventsError> {
    read_as_in(&store(layout), layout, space, who, consumer, legacy)
}

/// [`read_as`] backed by a caller-supplied [`CursorStore`] (`FileCursors` or `PgCursorStore`).
pub(crate) fn read_as_in(
    cursors: &dyn CursorStore,
    layout: &Layout,
    space: &SpaceId,
    (actor, id, person): (&Actor, &str, Option<&str>),
    consumer: &str,
    legacy: &[String],
) -> Result<Option<Cursor>, EventsError> {
    let legacy: Vec<String> = legacy
        .iter()
        .filter_map(|principal| principal.split_once(':'))
        .map(|(kind, legacy_id)| key_of(kind, legacy_id, consumer))
        .collect();
    read_keys_in(
        cursors,
        layout,
        space,
        &key_for(actor, id, person, consumer),
        &legacy,
    )
}

/// The first cursor stored under `key` or, when it has none, under `legacy` in order, checked
/// against this host's cursor file version and against `space`.
#[cfg(test)]
fn read_keys(
    layout: &Layout,
    space: &SpaceId,
    key: &str,
    legacy: &[String],
) -> Result<Option<Cursor>, EventsError> {
    read_keys_in(&store(layout), layout, space, key, legacy)
}

fn read_keys_in(
    cursors: &dyn CursorStore,
    layout: &Layout,
    space: &SpaceId,
    key: &str,
    legacy: &[String],
) -> Result<Option<Cursor>, EventsError> {
    let found = crate::store::run_off_runtime(|| cursors.read(space.as_str(), key, legacy))
        .map_err(|error| {
            let keys: Vec<&str> = std::iter::once(key)
                .chain(legacy.iter().map(String::as_str))
                .collect();
            events_error(layout, space, &keys, error)
        })?;
    let Some(StoredCursor { key, record }) = found else {
        return Ok(None);
    };
    let path = layout.cursor_file(space, &key);
    // A newer umbel's file or cursor is for that umbel to read: not damage a caller may replace.
    // Checked before retired file versions so a file carrying a newer cursor version is classified
    // the same way here and in `collapse::cursors::moved`.
    if let Some(version) = Cursor::newer_version(&record.cursor) {
        return Err(EventsError::UpgradeRequired(format!(
            "{} holds a cursor of version {version}; this umbel reads cursor version {CURSOR_VERSION}; upgrade umbel to read it.",
            path.display()
        )));
    }
    // A cursor file written before the collapse (D234, D259) is version 0 holding cursor version
    // 0's plain form, which the migrator moves to version 1; anything else in a retired version is
    // damaged, as before.
    if RETIRED_CURSOR_FILE_VERSIONS.contains(&record.version) {
        if Cursor::parse_retired(&record.cursor).is_ok() {
            return Err(EventsError::MigrationRequired(format!(
                "{} is cursor file version {} holding cursor {}, which this umbel no longer reads; it reads cursor file version {CURSOR_FILE_VERSION} and cursor version {CURSOR_VERSION}. Run `umbel workspace migrate backup=<dir>` to move it.",
                path.display(),
                record.version,
                record.cursor.chars().take(64).collect::<String>()
            )));
        }
        return Err(EventsError::damaged(
            &path,
            format!(
                "cursor file version {} holds `{}`, not a version 0 cursor",
                record.version,
                record.cursor.chars().take(64).collect::<String>()
            ),
        ));
    }
    if record.version != CURSOR_FILE_VERSION {
        return Err(EventsError::UpgradeRequired(format!(
            "{} is cursor file version {}; this umbel reads version {CURSOR_FILE_VERSION}; upgrade umbel to read it.",
            path.display(),
            record.version
        )));
    }
    let cursor =
        Cursor::parse(&record.cursor).map_err(|message| EventsError::damaged(&path, message))?;
    if cursor.space() != space {
        return Err(EventsError::damaged(
            &path,
            format!("it holds a cursor of space {}", cursor.space()),
        ));
    }
    Ok(Some(cursor))
}

/// Store `cursor` for `actor` and `consumer`: a temporary file in the same directory, then a
/// rename over the target.
#[cfg(test)]
pub(crate) fn write(
    layout: &Layout,
    who: (&Actor, &str, Option<&str>),
    consumer: &str,
    cursor: &Cursor,
    updated_at: &str,
) -> Result<(), EventsError> {
    write_in(&store(layout), layout, who, consumer, cursor, updated_at)
}

/// [`write`] backed by a caller-supplied [`CursorStore`] (`FileCursors` or `PgCursorStore`).
pub(crate) fn write_in(
    cursors: &dyn CursorStore,
    layout: &Layout,
    (actor, id, person): (&Actor, &str, Option<&str>),
    consumer: &str,
    cursor: &Cursor,
    updated_at: &str,
) -> Result<(), EventsError> {
    let space = cursor.space();
    let key = key_for(actor, id, person, consumer);
    let record = CursorRecord {
        version: CURSOR_FILE_VERSION,
        actor: CursorActor {
            kind: kind_name(actor),
            id: id.to_owned(),
        },
        consumer: consumer.to_owned(),
        cursor: cursor.to_string(),
        updated_at: updated_at.to_owned(),
    };
    crate::store::run_off_runtime(|| cursors.write(space.as_str(), &key, &record))
        .map_err(|error| events_error(layout, space, &[&key], error))
}

#[cfg(test)]
mod tests {
    use super::*;
    use afd::ActorKind;
    use std::fs;

    #[test]
    fn consumers_follow_the_documented_shape() {
        for ok in ["default", "a", "0", "session-1", "a.b_c-d", &"a".repeat(64)] {
            assert!(valid_consumer(ok), "{ok}");
        }
        for bad in [
            "",
            "A",
            "-a",
            ".a",
            "a b",
            "a/b",
            "../x",
            &"a".repeat(65),
            "é",
        ] {
            assert!(!valid_consumer(bad), "{bad}");
        }
    }

    #[test]
    fn the_key_is_a_hash_of_kind_id_and_consumer() {
        let agent = Actor::new(ActorKind::Agent).with_id("local");
        let human = Actor::new(ActorKind::Human).with_id("local");
        let key = cursor_key(&agent, "local", "default");
        assert_eq!(key.len(), 64);
        assert!(
            key.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        );
        assert_ne!(key, cursor_key(&human, "local", "default"));
        assert_ne!(key, cursor_key(&agent, "local", "other"));
        assert_ne!(key, cursor_key(&agent, "other", "default"));
        let expected = Sha256::digest(b"agent:local:default");
        assert_eq!(
            key,
            expected
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        );
    }

    #[test]
    fn a_cursor_round_trips_and_the_last_write_wins() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(dir.path());
        let main = SpaceId::parse("main").unwrap();
        let actor = Actor::new(ActorKind::Agent).with_id("local");
        assert_eq!(
            read(&layout, &main, &actor, "local", "default").unwrap(),
            None
        );
        write(
            &layout,
            (&actor, "local", None),
            "default",
            &Cursor::new(main.clone(), 3),
            "t1",
        )
        .unwrap();
        write(
            &layout,
            (&actor, "local", None),
            "default",
            &Cursor::new(main.clone(), 1),
            "t2",
        )
        .unwrap();
        let stored = read(&layout, &main, &actor, "local", "default")
            .unwrap()
            .unwrap();
        assert_eq!(stored.seq(), 1);
        let leftovers = fs::read_dir(layout.cursors_dir(&main)).unwrap().count();
        assert_eq!(leftovers, 1, "no temporary file stays behind");
    }

    #[test]
    fn a_damaged_cursor_file_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(dir.path());
        let main = SpaceId::parse("main").unwrap();
        let actor = Actor::new(ActorKind::Agent).with_id("local");
        let path = layout.cursor_file(&main, &cursor_key(&actor, "local", "default"));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "{}").unwrap();
        let Err(EventsError::Damaged(message)) = read(&layout, &main, &actor, "local", "default")
        else {
            panic!("a damaged cursor file is an error");
        };
        assert!(
            message.starts_with(&format!(
                "{} is damaged: not a cursor file: ",
                path.display()
            )),
            "{message}"
        );
    }

    #[test]
    fn a_cursor_file_holding_version_0_needs_the_migrator() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(dir.path());
        let main = SpaceId::parse("main").unwrap();
        let actor = Actor::new(ActorKind::Agent).with_id("local");
        let path = layout.cursor_file(&main, &cursor_key(&actor, "local", "default"));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            &path,
            r#"{"version":0,"actor":{"kind":"agent","id":"local"},"consumer":"default","cursor":"v0:main:2","updatedAt":"t"}"#,
        )
        .unwrap();
        let error = read(&layout, &main, &actor, "local", "default").unwrap_err();
        let refused = error.to_command_error();
        assert_eq!(refused.code, "WORKSPACE_MIGRATION_REQUIRED", "{refused:?}");
        assert!(refused.message.contains("v0:main:2"), "{refused:?}");
        // A sealed caller is told neither the path nor the position.
        let sealed = error.to_sealed_command_error();
        assert_eq!(sealed.code, "WORKSPACE_MIGRATION_REQUIRED", "{sealed:?}");
        assert!(sealed.suggestion.is_some(), "{sealed:?}");
        assert!(
            !sealed.message.contains("v0:")
                && !sealed.message.contains(dir.path().to_str().unwrap()),
            "{sealed:?}"
        );
        // What the migrator cannot move is damaged, which a local event-ack replaces, as before:
        // a malformed version 0 cursor, or a mismatched file/cursor version pair.
        for damaged in [
            r#"{"version":0,"actor":{"kind":"agent","id":"local"},"consumer":"default","cursor":"v0:main:02","updatedAt":"t"}"#,
            r#"{"version":0,"actor":{"kind":"agent","id":"local"},"consumer":"default","cursor":"v2:main:2","updatedAt":"t"}"#,
            r#"{"version":1,"actor":{"kind":"agent","id":"local"},"consumer":"default","cursor":"v0:main:2","updatedAt":"t"}"#,
        ] {
            fs::write(&path, damaged).unwrap();
            let error = read(&layout, &main, &actor, "local", "default").unwrap_err();
            assert!(!error.is_the_operators(), "{damaged}: {error}");
        }
        // A newer cursor file version or newer cursor version asks for an upgrade and is not
        // replaceable damage.
        for newer in [
            r#"{"version":2,"actor":{"kind":"agent","id":"local"},"consumer":"default","cursor":"v2:main:2","updatedAt":"t"}"#,
            r#"{"version":0,"actor":{"kind":"agent","id":"local"},"consumer":"default","cursor":"v3:main:2","updatedAt":"t"}"#,
        ] {
            fs::write(&path, newer).unwrap();
            let error = read(&layout, &main, &actor, "local", "default").unwrap_err();
            assert!(error.needs_upgrade(), "{newer}: {error}");
            assert!(error.is_the_operators(), "{newer}: {error}");
        }
    }

    #[test]
    fn a_cursor_is_written_and_read_inside_a_local_set_on_a_multi_thread_runtime() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(dir.path());
        let main = SpaceId::parse("main").unwrap();
        let actor = Actor::new(ActorKind::Agent).with_id("local");
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .build()
            .unwrap();
        let local = tokio::task::LocalSet::new();
        let stored = local.block_on(&runtime, async {
            write(
                &layout,
                (&actor, "local", None),
                "default",
                &Cursor::new(main.clone(), 2),
                "t",
            )
            .unwrap();
            read(&layout, &main, &actor, "local", "default").unwrap()
        });
        assert_eq!(stored.unwrap().seq(), 2);
    }
}
