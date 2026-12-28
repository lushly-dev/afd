//! Unit tests of the `store-move --state` inventory and verified cleanup.

use super::super::verify::migrated_key_digests_from_marker;
use super::*;

/// A workspace that has moved space `main` to PostgreSQL (D240 leaves `move.json`, `move.lock`
/// and `handle.lock`), served HTTP (`keys/.rekey.lock`) and rotated its host keys
/// (`keys/http.token.generation`).
fn seed_retired_space_and_rekeyed_host(layout: &Layout) {
    let space = layout.space_states_dir().join("main");
    fs::create_dir_all(&space).expect("mkdir spaces/main");
    fs::create_dir_all(layout.keys_dir()).expect("mkdir keys");
    fs::write(space.join("move.json"), retired_move_json().to_string()).expect("move.json");
    fs::write(space.join("move.lock"), b"").expect("move.lock");
    fs::write(space.join("handle.lock"), b"").expect("handle.lock");
    let keys = layout.keys_dir();
    fs::write(keys.join("approval.key"), [7_u8; 32]).expect("approval.key");
    fs::write(keys.join("http.token"), "a".repeat(64)).expect("http.token");
    fs::write(keys.join(".rekey.lock"), b"").expect(".rekey.lock");
    fs::write(keys.join("http.token.generation"), "1:sha256").expect("http.token.generation");
}

fn retired_move_json() -> serde_json::Value {
    serde_json::json!({
        "version": 1,
        "state": "retired",
        "moveId": "mv-1",
        "targetBackend": "pg",
        "retiredAt": "2026-12-01T00:01:00.000Z",
    })
}

/// #6273: what a finished space move, the HTTP server and a host-key rotation leave behind is
/// inventoried, hashed and removed, and only the host key itself goes to the shared keyring.
#[test]
fn files_the_host_leaves_behind_are_moved_and_removed() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let layout = Layout::new(tmp.path());
    seed_retired_space_and_rekeyed_host(&layout);
    let declared = ["main".to_owned()];

    let inv = inventory_local_state(&layout, &declared).expect("inventory");
    assert_eq!(
        inv.non_key_files,
        [
            "spaces/main/handle.lock",
            "spaces/main/move.json",
            "spaces/main/move.lock"
        ]
    );
    assert_eq!(
        inv.key_files,
        [
            "keys/.rekey.lock",
            "keys/approval.key",
            "keys/http.token",
            "keys/http.token.generation"
        ]
    );

    let (digests, inodes) =
        hash_verified_source_files(&layout.state_dir(), &inv.non_key_files, &inv.key_files)
            .expect("hash");
    let migrated = migrated_key_digests_from_marker(&inv.key_files, &digests).expect("migrated");
    assert_eq!(migrated.keys().collect::<Vec<_>>(), ["approval"]);

    delete_verified_local_state_keys_last(
        &layout,
        &declared,
        &inv.non_key_files,
        &inv.key_files,
        &inodes,
    )
    .expect("cleanup");
    assert!(!layout.space_states_dir().exists());
    assert!(!layout.keys_dir().exists());
}

/// #6273: only those two names join the host keys.
#[test]
fn other_files_beside_the_host_keys_are_still_refused() {
    for name in [
        ".rekey.lock.bak",
        "http.token.old",
        ".http.token.rekey-0011",
    ] {
        let tmp = tempfile::tempdir().expect("tempdir");
        let layout = Layout::new(tmp.path());
        seed_retired_space_and_rekeyed_host(&layout);
        fs::write(layout.keys_dir().join(name), b"").expect("write stray");
        let err = inventory_local_state(&layout, &["main".to_owned()]).expect_err(name);
        assert!(
            matches!(err, StoreError::Invalid(ref m) if m.contains(name)),
            "{err:?}"
        );
    }
}

/// #6273: a `move.json` that records anything but a completed, non-aborted retirement is refused.
#[test]
fn an_unfinished_or_aborted_move_json_is_refused() {
    let with = |key: &str, value: serde_json::Value| {
        let mut record = retired_move_json();
        record[key] = value;
        record.to_string()
    };
    let refused = [
        (
            with("state", "copying".into()),
            "finish the move to `embedded`",
        ),
        (
            with("state", "verified".into()),
            "finish the move to `embedded`",
        ),
        (with("state", "switched".into()), "live here"),
        (with("state", "retiring".into()), "opens the space"),
        (with("state", "aborted".into()), "was aborted"),
        (with("aborted", true.into()), "was aborted"),
        (with("version", 2.into()), "workspace-doctor"),
        (with("moveId", "".into()), "workspace-doctor"),
        (
            with("targetBackend", serde_json::Value::Null),
            "workspace-doctor",
        ),
        (
            with("retiredAt", serde_json::Value::Null),
            "workspace-doctor",
        ),
        ("{".to_owned(), "workspace-doctor"),
    ];
    for (body, next_step) in refused {
        let tmp = tempfile::tempdir().expect("tempdir");
        let layout = Layout::new(tmp.path());
        seed_retired_space_and_rekeyed_host(&layout);
        let path = layout.space_states_dir().join("main/move.json");
        fs::write(&path, &body).expect("write move.json");
        let err = inventory_local_state(&layout, &["main".to_owned()]).expect_err(&body);
        assert!(
            matches!(err, StoreError::Invalid(ref m) if m.contains("state/spaces/main/move.json")
                && m.contains("completed") && m.contains(next_step)),
            "{body}: {err:?}"
        );
    }
}

/// #6273: a space removed from `umbel.toml` after a crash mid-cleanup is still named by the
/// receipt's file list, so its staged unlink is recovered and its directories are pruned.
#[test]
fn cleanup_covers_a_space_the_receipt_names_but_the_configuration_no_longer_does() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let layout = Layout::new(tmp.path());
    let old = layout.space_states_dir().join("old");
    let cursor = format!("spaces/old/cursors/{}.json", "a".repeat(64));
    let files = [cursor.clone(), "spaces/old/events.jsonl".to_owned()];
    for dir in ["cursors", "pending"] {
        fs::create_dir_all(old.join(dir)).expect("mkdir");
    }
    fs::write(layout.state_dir().join(&cursor), b"{}").expect("write cursor");
    fs::write(old.join("events.jsonl"), b"{}\n").expect("write events");
    let (digests, _) =
        hash_verified_source_files(&layout.state_dir(), &files, &[]).expect("hash before crash");
    // Only Unix stages an unlink; elsewhere there is nothing to recover.
    #[cfg(unix)]
    {
        let stage = old.join(".umbel-unlink-crash");
        fs::create_dir(&stage).expect("mkdir stage");
        fs::rename(old.join("events.jsonl"), stage.join("events.jsonl")).expect("stage events");
    }

    recover_staged_unlinks_for_receipt(&layout, &[], &files, &[], &BTreeMap::new())
        .expect("recover staged unlinks");
    let inodes = verify_surviving_source_files(&layout.state_dir(), &digests).expect("verify");
    delete_verified_local_state_keys_last(&layout, &[], &files, &[], &inodes).expect("cleanup");
    assert!(
        !layout.space_states_dir().exists(),
        "state/spaces must be empty after cleanup"
    );
}

#[cfg(unix)]
#[test]
fn delete_verified_local_state_preserves_unverified_replacement_sqlite_sidecars() {
    use std::os::unix::fs::MetadataExt as _;

    let tmp = tempfile::tempdir().expect("tempdir");
    let layout = Layout::new(tmp.path());
    let shared = layout.state_dir().join("shared");
    fs::create_dir_all(&shared).expect("mkdir shared");

    // Original database + sidecars captured before cleanup.
    let db = shared.join("nonces.sqlite3");
    let wal = shared.join("nonces.sqlite3-wal");
    let shm = shared.join("nonces.sqlite3-shm");
    fs::write(&db, b"orig-db").expect("write orig db");
    let orig_db_meta = fs::symlink_metadata(&db).expect("stat orig db");
    let orig_db_id = (
        i128::from(orig_db_meta.dev()),
        i128::from(orig_db_meta.ino()),
    );

    // Case 1: Suppose original `nonces.sqlite3` was removed and a replacement database created
    // a brand-new `-wal` and `-shm` whose identities were NEVER verified.
    fs::remove_file(&db).expect("remove orig db");
    fs::write(&wal, b"replacement-wal-committed-rows").expect("write repl wal");
    fs::write(&shm, b"replacement-shm").expect("write repl shm");
    let mut verified = BTreeMap::new();
    verified.insert("shared/nonces.sqlite3".to_owned(), orig_db_id);

    delete_verified_local_state_keys_last(
        &layout,
        &[],
        &[
            "shared/nonces.sqlite3".to_owned(),
            "shared/nonces.sqlite3-wal".to_owned(),
            "shared/nonces.sqlite3-shm".to_owned(),
        ],
        &[],
        &verified,
    )
    .expect("cleanup ignores unverified replacement sidecars");
    assert_eq!(
        fs::read(&wal).expect("replacement WAL must survive"),
        b"replacement-wal-committed-rows"
    );
    assert_eq!(
        fs::read(&shm).expect("replacement SHM must survive"),
        b"replacement-shm"
    );

    // Case 2: If an old WAL identity WAS captured and then replaced by a new inode, cleanup
    // MUST fail closed with Conflict and preserve the replacement WAL.
    let repl_wal_meta = fs::symlink_metadata(&wal).expect("stat repl wal");
    let fake_old_wal_id = (
        i128::from(repl_wal_meta.dev()),
        i128::from(repl_wal_meta.ino()).wrapping_add(1),
    );
    verified.insert("shared/nonces.sqlite3-wal".to_owned(), fake_old_wal_id);
    let err = delete_verified_local_state_keys_last(
        &layout,
        &[],
        &[
            "shared/nonces.sqlite3".to_owned(),
            "shared/nonces.sqlite3-wal".to_owned(),
        ],
        &[],
        &verified,
    )
    .expect_err("replaced WAL inode must conflict");
    assert!(matches!(err, StoreError::Conflict { .. }));
    assert_eq!(
        fs::read(&wal).expect("replacement WAL must still survive"),
        b"replacement-wal-committed-rows"
    );

    // Case 3: When DB + sidecars (`-wal`, `-shm`, `-journal`) ARE captured via
    // `capture_verified_sqlite_sidecar_identities`, all are deleted cleanly by verified
    // identity, AND persisted sidecar identities allow crash recovery after the base DB was
    // already unlinked while still rejecting replaced sidecar inodes.
    let vis_dir = layout.state_dir().join("spaces/main");
    fs::create_dir_all(&vis_dir).expect("mkdir spaces/main");
    let vis_db = vis_dir.join("events.vis.sqlite3");
    let vis_journal = vis_dir.join("events.vis.sqlite3-journal");
    fs::write(&db, b"verified-db").expect("write verified db");
    fs::write(&vis_db, b"verified-vis-db").expect("write vis db");
    fs::write(&vis_journal, b"verified-vis-journal").expect("write vis journal");
    let db_meta = fs::symlink_metadata(&db).expect("stat db");
    let vis_meta = fs::symlink_metadata(&vis_db).expect("stat vis db");
    let mut verified_all = BTreeMap::new();
    verified_all.insert(
        "shared/nonces.sqlite3".to_owned(),
        (i128::from(db_meta.dev()), i128::from(db_meta.ino())),
    );
    verified_all.insert(
        "spaces/main/events.vis.sqlite3".to_owned(),
        (i128::from(vis_meta.dev()), i128::from(vis_meta.ino())),
    );
    let all_bases = verified_all.clone();
    let mut frozen_only = BTreeMap::new();
    frozen_only.insert(
        "shared/nonces.sqlite3".to_owned(),
        all_bases["shared/nonces.sqlite3"],
    );
    let persisted = capture_verified_sqlite_sidecar_identities(
        &layout.state_dir(),
        &all_bases,
        &frozen_only,
        &mut verified_all,
    )
    .expect("capture verified sidecars");
    assert!(persisted["shared/nonces.sqlite3-wal"][2].starts_with("sha256:"));
    assert!(persisted["shared/nonces.sqlite3-shm"][2].starts_with("meta:"));
    assert!(persisted["spaces/main/events.vis.sqlite3-journal"][2].starts_with("sha256:"));

    // Simulate crash AFTER base DBs were unlinked, leaving original `-wal`, `-shm`, and
    // `-journal` on disk, plus a staged `-wal` whose path is ONLY in `persisted`:
    // staged-unlink recovery and cleanup retry MUST finish without Conflict.
    let non_keys = vec![
        "shared/nonces.sqlite3".to_owned(),
        "spaces/main/events.vis.sqlite3".to_owned(),
        "spaces/main/events.vis.sqlite3-journal".to_owned(),
    ];
    let stage_dir = shared.join(".umbel-unlink-test-wal");
    fs::create_dir_all(&stage_dir).expect("mkdir stage");
    fs::rename(&wal, stage_dir.join("nonces.sqlite3-wal")).expect("stage wal");
    let _ = recover_staged_unlinks_for_receipt(
        &layout,
        &["main".to_owned()],
        &non_keys,
        &[],
        &persisted,
    )
    .expect("staged sidecar in verifiedCleanupInodes must recover cleanly");
    assert!(
        wal.exists(),
        "staged WAL must restore before verified unlink"
    );

    fs::remove_file(&db).expect("simulate pre-crash unlink of nonces.sqlite3");
    fs::remove_file(&vis_db).expect("simulate pre-crash unlink of events.vis.sqlite3");
    let empty_frozen = BTreeMap::new();
    let mut recovered =
        verify_surviving_cleanup_files(&layout.state_dir(), &persisted, &non_keys, &empty_frozen)
            .expect("verify surviving persisted sidecars");
    let _ = capture_verified_sqlite_sidecar_identities(
        &layout.state_dir(),
        &empty_frozen,
        &empty_frozen,
        &mut recovered,
    )
    .expect("capture on retry with no frozen bases");
    delete_verified_local_state_keys_last(
        &layout,
        &["main".to_owned()],
        &non_keys,
        &[],
        &recovered,
    )
    .expect("crash retry deletes leftover original -wal/-shm/-journal cleanly");
    assert!(!db.exists());
    assert!(!wal.exists());
    assert!(!shm.exists());
    assert!(!vis_db.exists());
    assert!(!vis_journal.exists());

    // Case 4: Replacement `events.vis.sqlite3` under BOTH different inode AND simulated exact
    // Unix inode reuse (same `(dev, ino)` AND same mtime, different content!) MUST fail closed
    // with Conflict and preserve BOTH the replacement DB and its WAL.
    fs::create_dir_all(&vis_dir).expect("recreate spaces/main");
    fs::write(&vis_db, b"orig-vis").expect("orig vis");
    let vis_non_keys = vec!["spaces/main/events.vis.sqlite3".to_owned()];
    let (_, orig_persisted) = capture_auxiliary_file_identities(&layout.state_dir(), &vis_non_keys)
        .expect("capture orig vis");
    fs::remove_file(&vis_db).expect("remove orig vis");
    let vis_wal = vis_dir.join("events.vis.sqlite3-wal");
    fs::write(&vis_db, b"replacement-vis-db").expect("write repl vis db");
    fs::write(&vis_wal, b"replacement-vis-wal").expect("write repl vis wal");
    // (4a) Normal replacement (different inode or mtime/content):
    let err = verify_surviving_cleanup_files(
        &layout.state_dir(),
        &orig_persisted,
        &vis_non_keys,
        &empty_frozen,
    )
    .expect_err("replacement events.vis.sqlite3 must conflict");
    assert!(matches!(err, StoreError::Conflict { .. }));
    // (4b) Exact Unix inode reuse + identical mtime (only content differs):
    let repl_meta = fs::symlink_metadata(&vis_db).expect("stat repl vis");
    let (repl_sec, repl_nsec) = format_mtime(&repl_meta);
    let orig_sha = orig_persisted["spaces/main/events.vis.sqlite3"][2]
        .split(':')
        .nth(1)
        .expect("orig sha256");
    let mut reused_inode_persisted = BTreeMap::new();
    reused_inode_persisted.insert(
        "spaces/main/events.vis.sqlite3".to_owned(),
        [
            i128::from(repl_meta.dev()).to_string(),
            i128::from(repl_meta.ino()).to_string(),
            format!("sha256:{orig_sha}:{repl_sec}:{repl_nsec}"),
        ],
    );
    let err = verify_surviving_cleanup_files(
        &layout.state_dir(),
        &reused_inode_persisted,
        &vis_non_keys,
        &empty_frozen,
    )
    .expect_err("exact inode reuse with different content must conflict");
    assert!(matches!(err, StoreError::Conflict { .. }));
    assert_eq!(
        fs::read(&vis_db).expect("repl vis survives"),
        b"replacement-vis-db"
    );
    assert_eq!(
        fs::read(&vis_wal).expect("repl vis wal survives"),
        b"replacement-vis-wal"
    );

    // Case 5: Legacy v3 receipt compatibility — empty `verifiedCleanupInodes` produces the
    // exact legacy v3 digest without the `verifiedCleanupInodes` field.
    let legacy_digest = super::super::state_abort::digest_json(&serde_json::json!({
        "v": 3,
        "moveId": "m-legacy",
        "target": "pg",
        "targetSystemId": "sys1",
        "targetDatabase": "db1",
        "keyringSystemId": "ksys1",
        "keyringDatabase": "kdb1",
        "schema": "us_abc",
        "counts": {},
        "digests": {},
        "verifiedNonKeyFiles": [],
        "verifiedKeyFiles": [],
        "verifiedFileDigests": {},
    }));
    let computed = super::super::state_abort::compute_receipt_digest(
        "m-legacy",
        "pg",
        "sys1",
        "db1",
        "ksys1",
        "kdb1",
        "us_abc",
        &serde_json::json!({}),
        &serde_json::json!({}),
        &[],
        &[],
        &BTreeMap::new(),
        &BTreeMap::new(),
    );
    assert_eq!(computed, legacy_digest);
}
