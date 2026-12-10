//! The migrator's edges the frozen fixtures do not hold on their own (#1931, phase 7 section 1):
//! each test copies the `shapes` workspace, changes one thing about it, and migrates.

use std::fs;

use serde_json::Value;

use crate::migrate_fixtures::{copy_into, copy_tree, migrate, root, snapshot};

fn shapes() -> crate::migrate_fixtures::Copied {
    copy_tree(&root().join("shapes/workspace"))
}

#[tokio::test]
async fn the_write_ahead_file_of_a_required_journal_keeps_its_bytes() {
    let dir = shapes();
    // Intents and outcomes, which are not journal entries.
    let ahead = dir.path().join("state/journal.ahead.jsonl");
    let text = concat!(
        r#"{"v":1,"kind":"intent","seq":1,"dispatchId":"d-1","traceId":"t-1","command":"ideas-capture","actor":null,"at":1764547200000}"#,
        "\n",
        r#"{"v":1,"kind":"outcome","seq":1,"dispatchId":"d-1","at":1764547201000,"success":true,"code":null}"#,
        "\n",
    );
    fs::write(&ahead, text).unwrap();
    let migrated = migrate(dir.path(), "backup").await;
    assert_eq!(migrated["success"], true, "{migrated}");
    assert_eq!(fs::read_to_string(&ahead).unwrap(), text);
}

#[tokio::test]
async fn an_undeclared_spaces_stores_are_left_and_its_events_moved() {
    let dir = shapes();
    let spaces = dir.path().join("state/spaces");
    copy_into(&spaces.join("main"), &spaces.join("gone"));
    let stores = |space: &str| snapshot(&spaces.join(space).join("store"), &[]);
    let (gone, main) = (stores("gone"), stores("main"));
    let migrated = migrate(dir.path(), "backup").await;
    assert_eq!(migrated["success"], true, "{migrated}");
    // The backup leaves an undeclared space's stores out, so the migration leaves them as they
    // were; a declared space's move.
    assert_eq!(stores("gone"), gone, "the undeclared space's stores");
    assert_ne!(stores("main"), main, "the declared space's stores");
    // Its events are in the backup, and move.
    let stream = fs::read_to_string(spaces.join("gone/events.jsonl")).unwrap();
    for line in stream.lines() {
        let event: Value = serde_json::from_str(line).unwrap();
        assert_eq!(event["version"], 5, "{line}");
    }
}

#[tokio::test]
async fn a_current_configuration_with_a_postgresql_space_is_refused_while_anything_moves() {
    let dir = shapes();
    let path = dir.path().join("umbel.toml");
    let text = fs::read_to_string(&path).unwrap();
    assert!(text.starts_with("config_version = 9\n"), "{text}");
    // Version 9 to 10 changes `config_version` alone, so this is the workspace at version 10
    // with its journal, events and stores still to collapse, and a space on PostgreSQL.
    let text = format!(
        "{}\n[backends.pg]\nadmin_user = \"umbel_admin\"\ndatabase = \"umbel\"\nkind = \"postgres\"\nsocket = \"/run/postgresql\"\nuser = \"umbel_runtime\"\n\n[backends.pg.epochs]\nrecovery_days = 14\nrotate_hours = 12\n\n[keyring]\nkind = \"files\"\n\n[spaces.alpha]\nbackend = \"pg\"\n",
        text.replacen(
            "config_version = 9\n",
            "config_version = 10\ndefault_space = \"main\"\n",
            1
        )
    );
    fs::write(&path, text).unwrap();
    let before = snapshot(dir.path(), &[]);
    let refused = migrate(dir.path(), "backup").await;
    assert_eq!(refused["success"], false, "{refused}");
    let message = refused["error"]["message"].as_str().unwrap();
    assert!(message.contains("on PostgreSQL"), "{refused}");
    assert!(
        refused["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("store-move"),
        "{refused}"
    );
    assert_eq!(before, snapshot(dir.path(), &[]), "untouched");
    assert!(!dir.path().join("backup").exists());
}

#[tokio::test]
async fn a_temporary_file_left_by_an_interrupted_run_is_refused_before_the_backup() {
    let dir = shapes();
    fs::write(dir.path().join("state/.journal.jsonl.migrating"), "partial").unwrap();
    let before = snapshot(dir.path(), &[]);
    let refused = migrate(dir.path(), "backup").await;
    assert_eq!(refused["success"], false, "{refused}");
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains("interrupted run"),
        "{refused}"
    );
    assert_eq!(before, snapshot(dir.path(), &[]), "untouched");
    assert!(!dir.path().join("backup").exists(), "no backup was taken");
}

#[tokio::test]
async fn a_migrated_space_backs_up_and_restores_with_the_values_it_held() {
    let dir = shapes();
    let migrated = migrate(dir.path(), "backup").await;
    assert_eq!(migrated["success"], true, "{migrated}");
    // The fixture's proposal keeps the open authority version 1 wrote.
    let store = dir.path().join("state/spaces/main/store");
    let authority: String = rusqlite::Connection::open(store.join("store.sqlite3"))
        .unwrap()
        .query_row(
            "SELECT json_extract(envelope, '$.authority') FROM records WHERE kind = 'proposal' AND json_extract(envelope, '$.authority') = 'handbook'",
            [],
            |row| row.get(0),
        )
        .expect("a migrated row with an open authority");
    assert_eq!(authority, "handbook");
    let backed = crate::support::cli(dir.path(), &["call", "store-backup", "path=snap"]).await;
    assert_eq!(backed.code, 0, "{}", backed.stdout);
    // The space emptied, then restored from its own archive: a carried row keeps what it held.
    for entry in fs::read_dir(&store).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if name != "memory.keys" {
            fs::remove_file(&path).unwrap();
        }
    }
    let restored = crate::support::cli(dir.path(), &["call", "store-restore", "path=snap"]).await;
    assert_eq!(restored.code, 0, "{}", restored.stdout);
    let held: String = rusqlite::Connection::open(store.join("store.sqlite3"))
        .unwrap()
        .query_row(
            "SELECT json_extract(envelope, '$.authority') FROM records WHERE kind = 'proposal' AND json_extract(envelope, '$.authority') = 'handbook'",
            [],
            |row| row.get(0),
        )
        .expect("the restored row");
    assert_eq!(held, "handbook");
}
