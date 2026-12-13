//! The embedded key and cursor stores (`state::FileKeys`, `state::FileCursors`): the host's own
//! files, byte for byte, created once under a race and written by atomic rename.

use std::sync::{Arc, Barrier};

use tempfile::tempdir;
use umbel_store::state::{
    CursorActor, CursorRecord, CursorStore, KEY_BYTES, KeyStore, StateError, StoredCursor,
    TOKEN_CHARS,
};
use umbel_store_embedded::state::{FileCursors, FileKeys};

fn names(dir: &std::path::Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

#[test]
fn a_key_is_created_once_under_a_race_and_every_caller_gets_the_winners_bytes() {
    let dir = tempdir().unwrap();
    let keys = Arc::new(FileKeys::new(dir.path()));
    let barrier = Arc::new(Barrier::new(8));
    let handles: Vec<_> = (0..8)
        .map(|_| {
            let keys = Arc::clone(&keys);
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                keys.ensure_key("limits").unwrap()
            })
        })
        .collect();
    let all: Vec<Vec<u8>> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    assert_eq!(all[0].len(), KEY_BYTES);
    assert!(all.iter().all(|key| *key == all[0]));
    assert_eq!(
        std::fs::read(dir.path().join("limits.key")).unwrap(),
        all[0]
    );
    assert_eq!(names(dir.path()), ["limits.key"], "no temporary file stays");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(dir.path().join("limits.key"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    assert_eq!(keys.read_key("limits").unwrap(), Some(all[0].clone()));
}

#[test]
fn a_short_key_is_corrupt_and_never_replaced_and_a_missing_one_is_not_made_by_a_read() {
    let dir = tempdir().unwrap();
    let keys = FileKeys::new(dir.path());
    assert_eq!(keys.read_key("approval").unwrap(), None);
    assert!(names(dir.path()).is_empty(), "a read creates nothing");
    std::fs::write(dir.path().join("approval.key"), [7u8; 16]).unwrap();
    for error in [
        keys.ensure_key("approval").unwrap_err(),
        keys.read_key("approval").unwrap_err(),
    ] {
        let StateError::Corrupt { store, message } = error else {
            panic!("{error:?}");
        };
        assert_eq!(store, "keys");
        assert!(message.contains("16 bytes"), "{message}");
    }
    assert_eq!(
        std::fs::read(dir.path().join("approval.key")).unwrap(),
        [7u8; 16]
    );
}

#[test]
fn a_token_is_lowercase_hex_and_a_malformed_one_is_corrupt() {
    let dir = tempdir().unwrap();
    let keys = FileKeys::new(dir.path());
    let token = keys.ensure_token("http").unwrap();
    assert_eq!(token.len(), TOKEN_CHARS);
    assert!(
        token
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    );
    assert_eq!(keys.ensure_token("http").unwrap(), token);
    assert_eq!(keys.read_token("http").unwrap(), Some(token.clone()));
    assert_eq!(
        std::fs::read_to_string(dir.path().join("http.token")).unwrap(),
        token
    );
    std::fs::write(dir.path().join("http.token"), "ABC").unwrap();
    assert!(matches!(
        keys.ensure_token("http"),
        Err(StateError::Corrupt { .. })
    ));
}

#[test]
fn a_key_name_is_never_a_path() {
    let dir = tempdir().unwrap();
    let keys = FileKeys::new(&dir.path().join("keys"));
    for bad in ["", "A", "1a", "../x", "a/b", "a.b", &"a".repeat(33)] {
        assert!(
            matches!(keys.ensure_key(bad), Err(StateError::Invalid(_))),
            "{bad:?}"
        );
    }
    assert!(!dir.path().join("x.key").exists());
}

fn record(cursor: &str, at: &str) -> CursorRecord {
    CursorRecord {
        version: 1,
        actor: CursorActor {
            kind: "agent".into(),
            id: "local".into(),
        },
        consumer: "default".into(),
        cursor: cursor.into(),
        updated_at: at.into(),
    }
}

const OWN: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const LEGACY_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const LEGACY_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

#[test]
fn a_cursor_file_is_the_hosts_format_and_the_last_write_wins() {
    let dir = tempdir().unwrap();
    let cursors = FileCursors::new(dir.path());
    assert_eq!(cursors.read("main", OWN, &[]).unwrap(), None);
    assert!(names(dir.path()).is_empty(), "a read creates nothing");
    cursors
        .write("main", OWN, &record("v2:main:3", "t1"))
        .unwrap();
    cursors
        .write("main", OWN, &record("v2:main:1", "t2"))
        .unwrap();
    let file = dir.path().join("main/cursors").join(format!("{OWN}.json"));
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "{\n  \"version\": 1,\n  \"actor\": {\n    \"kind\": \"agent\",\n    \"id\": \"local\"\n  },\n  \"consumer\": \"default\",\n  \"cursor\": \"v2:main:1\",\n  \"updatedAt\": \"t2\"\n}\n"
    );
    assert_eq!(
        names(&dir.path().join("main/cursors")),
        [format!("{OWN}.json")],
        "no temporary file stays"
    );
    assert_eq!(
        cursors.read("main", OWN, &[]).unwrap(),
        Some(StoredCursor {
            key: OWN.into(),
            record: record("v2:main:1", "t2")
        })
    );
}

#[test]
fn a_cursor_falls_back_to_legacy_keys_in_order_and_never_past_a_damaged_file() {
    let dir = tempdir().unwrap();
    let cursors = FileCursors::new(dir.path());
    let legacy = [LEGACY_A.to_owned(), LEGACY_B.to_owned()];
    cursors
        .write("main", LEGACY_B, &record("v2:main:2", "b"))
        .unwrap();
    let found = cursors.read("main", OWN, &legacy).unwrap().unwrap();
    assert_eq!(found.key, LEGACY_B);
    cursors
        .write("main", LEGACY_A, &record("v2:main:4", "a"))
        .unwrap();
    assert_eq!(
        cursors.read("main", OWN, &legacy).unwrap().unwrap().key,
        LEGACY_A
    );
    cursors
        .write("main", OWN, &record("v2:main:5", "own"))
        .unwrap();
    assert_eq!(
        cursors.read("main", OWN, &legacy).unwrap().unwrap().key,
        OWN
    );
    std::fs::write(
        dir.path().join("main/cursors").join(format!("{OWN}.json")),
        "{}",
    )
    .unwrap();
    let error = cursors.read("main", OWN, &legacy).unwrap_err();
    let StateError::Corrupt { store, message } = error else {
        panic!("{error:?}");
    };
    assert_eq!(store, "cursors");
    assert!(message.starts_with(&format!("{OWN}.json: ")), "{message}");
}

#[test]
fn a_cursor_space_and_key_are_never_paths() {
    let dir = tempdir().unwrap();
    let cursors = FileCursors::new(&dir.path().join("spaces"));
    for (space, key) in [
        ("../main", OWN),
        ("Main", OWN),
        ("main", "../x"),
        ("main", &OWN[..63]),
        ("main", &LEGACY_A.to_uppercase()),
    ] {
        assert!(
            matches!(
                cursors.write(space, key, &record("v2:main:1", "t")),
                Err(StateError::Invalid(_))
            ),
            "{space} {key}"
        );
    }
    assert!(matches!(
        cursors.read("main", OWN, &["../x".to_owned()]),
        Err(StateError::Invalid(_))
    ));
    assert!(names(dir.path()).is_empty());
}

#[test]
fn file_keys_refuse_creation_while_state_move_marker_is_present() {
    let dir = tempdir().unwrap();
    let state_dir = dir.path().join("state");
    let keys_dir = state_dir.join("keys");
    std::fs::create_dir_all(&keys_dir).unwrap();
    std::fs::write(
        state_dir.join(umbel_store_embedded::state::STATE_MOVE_MARKER_REL),
        "{}",
    )
    .unwrap();
    let keys = FileKeys::new(&keys_dir);
    assert!(matches!(
        keys.ensure_key("cursor"),
        Err(StateError::Timeout { store: "keys" })
    ));
    assert!(matches!(
        keys.ensure_token("http"),
        Err(StateError::Timeout { store: "keys" })
    ));
    assert!(
        !keys_dir.join("cursor.key").exists(),
        "refused ensure_key must not create cursor.key"
    );
    assert!(
        !keys_dir.join("http.token").exists(),
        "refused ensure_token must not create http.token"
    );
}

#[test]
fn file_event_log_catch_up_and_rebuild_refuse_without_creating_space_lock_during_state_move() {
    use umbel_store::state::{EventLog, EventView, JournalEntryView, LineError, Projection};
    use umbel_store_embedded::state::{FileEventLog, JournalOptions, JournalSync};

    struct NoopProjection;
    impl Projection for NoopProjection {
        fn entry(&self, _: &[u8]) -> Result<Box<dyn JournalEntryView>, String> {
            Err("unused".to_owned())
        }
        fn event(&self, _: &[u8]) -> Result<Box<dyn EventView>, LineError> {
            Err(LineError::UpgradeRequired("unused".to_owned()))
        }
    }

    let dir = tempdir().unwrap();
    let state_dir = dir.path().join("state");
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::write(
        state_dir.join(umbel_store_embedded::state::STATE_MOVE_MARKER_REL),
        "{}",
    )
    .unwrap();
    let log = FileEventLog::new(
        &state_dir,
        JournalOptions {
            lock_timeout_ms: 1_000,
            segment_bytes: 1_000_000,
            max_segments: 0,
            max_age_days: 0,
            sync: JournalSync::None,
        },
        Arc::new(NoopProjection),
        None,
    );
    assert!(matches!(
        log.catch_up("main"),
        Err(StateError::Timeout { store: "events" })
    ));
    assert!(matches!(
        log.rebuild(&["main".to_owned()], &["main".to_owned()]),
        Err(StateError::Timeout { store: "events" })
    ));
    assert!(
        !state_dir.join("spaces").exists(),
        "refused catch_up/rebuild must not create state/spaces/ or projection.lock"
    );
}
