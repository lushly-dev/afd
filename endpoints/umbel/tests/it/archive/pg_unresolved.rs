//! End-to-end `PG -> Embedded (missing epoch) -> store-backup -> PG (restored epoch)` test (#3701).
//!
//! Uses a `FilesKeyring` backed by a throwaway PostgreSQL cluster so the test can snapshot the
//! keyring directory before destroying epoch 1, prove that embedded schema v3 preserves the
//! unresolved `Wrapped` descriptor and AD v2 mirrors across `store-backup`, and then recover every
//! epoch-1 version and the original PG `contentDigest` once restored back to PostgreSQL with epoch
//! 1 present.

use std::sync::Arc;

use super::*;
use crate::backends_pg::{
    PgTomlOptions, assert_no_secrets_leaked, collect_secrets, render_pg_toml, run_umbel_json,
    runtime_pool, write_workspace,
};
use umbel_store::KeyAdmin;
use umbel_store_postgres::keyring::{FilesKeyring, Keyring};
use umbel_store_postgres::rotation::PgKeyAdmin;
use umbel_store_postgres::schema::SchemaName;
use umbel_testkit_pg::PgCluster;

const EMBEDDED_CLI_TOML: &str = "config_version = 9\ndefault_space = \"main\"\n\n[spaces.main]\n";

const PROBES_TOML: &str = r#"[principal]
local_id = "ada"

[spaces.main.collections.notes]
root = "spaces/main/notes"

[plugins]
enabled = ["sp", "mem"]

[plugins.sp]
source = "compiled:sp"

[plugins.sp.grants.content_write]
allow = ["main/*"]
[plugins.sp.grants.documents_write]
allow = ["main/*"]
[plugins.sp.grants.records_write]
allow = ["main"]
[plugins.sp.grants.index_write]
allow = ["main"]
[plugins.sp.grants.graph_write]
allow = ["main"]

[plugins.mem]
source = "compiled:mem"

[plugins.mem.grants.memory_write]
allow = ["main"]
"#;

fn keyring_dir(ws_dir: &Path) -> std::path::PathBuf {
    ws_dir.join("state").join("keys").join("keyring")
}

fn copy_keyring_dir(src: &Path, dst: &Path) {
    std::fs::create_dir_all(dst).expect("create keyring dst dir");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dst, std::fs::Permissions::from_mode(0o700))
            .expect("chmod 0700 keyring dir");
    }
    for entry in std::fs::read_dir(src).expect("read keyring src dir") {
        let entry = entry.expect("dir entry");
        let ty = entry.file_type().expect("file type");
        let target = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_keyring_dir(&entry.path(), &target);
        } else if ty.is_file() {
            std::fs::copy(entry.path(), &target).expect("copy keyring file");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600))
                    .expect("chmod 0600 keyring file");
            }
        }
    }
}

fn open_files_keyring(ws_dir: &Path) -> Arc<Keyring> {
    let backend = FilesKeyring::open(keyring_dir(ws_dir)).expect("open files keyring");
    Arc::new(Keyring::new(Arc::new(backend)))
}

fn space_schema_name(keyring: &Keyring, space_id: &str) -> SchemaName {
    let naming = keyring
        .load_long_lived_key(umbel_store_postgres::keyring::NAMING_KEY)
        .expect("load naming key");
    SchemaName::for_space(&naming, space_id)
}

fn pg_key_admin(content: &PgCluster, keyring: Arc<Keyring>, space_id: &str) -> PgKeyAdmin {
    let schema = space_schema_name(&keyring, space_id);
    let pool = runtime_pool(content);
    PgKeyAdmin::new(pool, keyring, "pg", space_id, schema, 24)
}

fn wipe_and_reinit_pg_space(
    content: &PgCluster,
    keyring: &Keyring,
    ws_cli: &Path,
    secrets: &[&str],
    space_id: &str,
) {
    let schema = space_schema_name(keyring, space_id);
    let escaped = schema.as_str().replace('\'', "''");
    content
        .run_sql_tcp(
            content.admin(),
            &format!(
                "SELECT pg_catalog.set_config('umbel.mode', 'admin', false); \
                 DROP SCHEMA IF EXISTS \"{}\" CASCADE; \
                 DELETE FROM umbel_meta.epochs WHERE schema_name = '{escaped}'; \
                 DELETE FROM umbel_meta.index_files WHERE schema_name = '{escaped}'; \
                 DELETE FROM umbel_meta.spaces WHERE schema_name = '{escaped}';",
                schema.as_str(),
            ),
        )
        .expect("drop space schema and metadata rows");

    let (out, json) = run_umbel_json(ws_cli, &["call", "store-init"]);
    assert_no_secrets_leaked(&out, secrets);
    assert!(
        out.status.success() && json["success"] == json!(true),
        "store-init after wipe failed: {json}"
    );
}

#[test]
fn pg_to_embedded_missing_epoch_round_trip_back_to_pg_recovers_all_records() {
    let content = PgCluster::start().expect("start content PostgreSQL cluster");

    let cli_toml = render_pg_toml(&PgTomlOptions {
        content: &content,
        pg_keyring: None,
        deletion_delay_days: 0,
        rotate_hours: Some(24),
        recovery_days: Some(30),
        deployment_state: None,
        extra_toml: "",
    });
    let probe_toml = render_pg_toml(&PgTomlOptions {
        content: &content,
        pg_keyring: None,
        deletion_delay_days: 0,
        rotate_hours: Some(24),
        recovery_days: Some(30),
        deployment_state: None,
        extra_toml: PROBES_TOML,
    });
    let ws_pg = write_workspace(&cli_toml);
    let secret_refs = collect_secrets(&content, None, None);

    // 1. Provision and certify PG space `main`, then write a multi-version AD v2 record + a second
    //    record under epoch 1, rotate to epoch 2, and write an epoch 2 AD v2 record.
    let (init_out, init_json) = run_umbel_json(ws_pg.path(), &["call", "store-init"]);
    assert_no_secrets_leaked(&init_out, &secret_refs);
    assert!(
        init_out.status.success() && init_json["success"] == json!(true),
        "store-init failed: {init_json}"
    );
    let (verify_out, verify_json) =
        run_umbel_json(ws_pg.path(), &["call", "store-certify", "backend=pg"]);
    assert_no_secrets_leaked(&verify_out, &secret_refs);
    assert!(
        verify_out.status.success() && verify_json["success"] == json!(true),
        "store-certify failed with error: {:?}",
        verify_json["error"]
    );

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    std::fs::write(ws_pg.path().join("umbel.toml"), &probe_toml).expect("write probe toml");
    let (id_e1_multi, id_e1_single) = rt.block_on(async {
        let host = seal_combined(ws_pg.path(), None);
        let m1 = call(
            &host,
            human("ada"),
            "mem-remember",
            json!({
                "space": "main",
                "args": {
                    "n": 40,
                    "subject": "pg-e1-multi",
                    "text": "Epoch 1 multi-version AD v2 memory.",
                    "tags": ["ep1", "multi"]
                }
            }),
        )
        .await;
        assert!(m1.success, "m1 failed: {m1:?}");
        let id1 = m1.data.unwrap()["ids"][0].as_str().unwrap().to_owned();

        let inv = call(
            &host,
            human("ada"),
            "mem-change",
            json!({
                "space": "main",
                "args": {
                    "op": "invalidate",
                    "id": id1,
                    "reason": "outdated",
                    "note": "Epoch 1 version 2 mirror note."
                }
            }),
        )
        .await;
        assert!(inv.success, "invalidate failed: {inv:?}");

        let m2 = call(
            &host,
            human("ada"),
            "mem-remember",
            json!({
                "space": "main",
                "args": {
                    "n": 41,
                    "subject": "pg-e1-single",
                    "text": "Epoch 1 single-version AD v2 memory.",
                    "tags": ["ep1"]
                }
            }),
        )
        .await;
        assert!(m2.success, "m2 failed: {m2:?}");
        let id2 = m2.data.unwrap()["ids"][0].as_str().unwrap().to_owned();
        (id1, id2)
    });

    // Advance PG to epoch 2 without rewrapping epoch 1 records so epoch 1 + epoch 2 coexist.
    {
        let keyring = open_files_keyring(ws_pg.path());
        let key_admin = pg_key_admin(&content, keyring, "main");
        let ep = key_admin.begin_epoch_now().expect("begin epoch 2");
        assert_eq!(ep, 2);
    }

    let id_e2 = rt.block_on(async {
        let host = seal_combined(ws_pg.path(), None);
        let m3 = call(
            &host,
            human("ada"),
            "mem-remember",
            json!({
                "space": "main",
                "args": {
                    "n": 42,
                    "subject": "pg-e2",
                    "text": "Epoch 2 AD v2 memory.",
                    "tags": ["ep2"]
                }
            }),
        )
        .await;
        assert!(m3.success, "m3 failed: {m3:?}");
        m3.data.unwrap()["ids"][0].as_str().unwrap().to_owned()
    });

    // 2. Back up PG space AND capture the original `contentDigest` before destroying epoch 1.
    std::fs::write(ws_pg.path().join("umbel.toml"), &cli_toml).expect("write cli toml");
    let (bak_out, bak_json) = run_umbel_json(
        ws_pg.path(),
        &["call", "store-backup", "path=backups/from-pg"],
    );
    assert_no_secrets_leaked(&bak_out, &secret_refs);
    assert!(
        bak_out.status.success() && bak_json["success"] == json!(true),
        "PG store-backup failed: {bak_json}"
    );
    let pg_archive = ws_pg.path().join("backups/from-pg");
    validate_archive_schemas(&pg_archive);

    // Save a complete copy of the files keyring BEFORE destroying epoch 1.
    let saved_keyring_dir = tempfile::tempdir().expect("saved keyring dir");
    copy_keyring_dir(&keyring_dir(ws_pg.path()), saved_keyring_dir.path());

    // Capture the original full `contentDigest` via a clean PG -> PG restore.
    {
        let keyring = open_files_keyring(ws_pg.path());
        wipe_and_reinit_pg_space(&content, &keyring, ws_pg.path(), &secret_refs, "main");
    }
    let (ref_out, ref_json) = run_umbel_json(
        ws_pg.path(),
        &["call", "store-restore", "path=backups/from-pg"],
    );
    assert!(
        ref_out.status.success() && ref_json["success"] == json!(true),
        "reference PG->PG restore failed: {ref_json}"
    );
    let original_content_digest = ref_json["data"]["contentDigest"]
        .as_str()
        .expect("contentDigest")
        .to_owned();

    // 3. Destroy epoch 1 in `ws_pg`'s live keyring (first wiping space so epoch 1 has 0 rows),
    //    then restore `backups/from-pg` into an Embedded space using that epoch-1-less keyring.
    {
        let keyring = open_files_keyring(ws_pg.path());
        wipe_and_reinit_pg_space(&content, &keyring, ws_pg.path(), &secret_refs, "main");
        let key_admin = pg_key_admin(&content, Arc::clone(&keyring), "main");
        let st = key_admin.status().expect("key status after wipe");
        if st.current < 2 {
            let ep = key_admin
                .begin_epoch_now()
                .expect("advance empty past ep 1");
            assert!(ep >= 2, "expected epoch >= 2, got {ep}");
        }
        let _ = key_admin.rotate_step(1000).expect("rotate empty");
        key_admin.destroy_epoch(1).expect("destroy epoch 1");
    }

    let ws_emb = support::workspace(EMBEDDED_CLI_TOML);
    copy_dir_recursive(&pg_archive, &ws_emb.path().join("backups/from-pg"));
    let broken_keyring_arg = keyring_dir(ws_pg.path()).display().to_string();
    let (p2e_out, p2e_json) = run_umbel_json(
        ws_emb.path(),
        &[
            "call",
            "store-restore",
            "path=backups/from-pg",
            "--keys",
            &broken_keyring_arg,
        ],
    );
    assert_no_secrets_leaked(&p2e_out, &secret_refs);
    assert!(
        p2e_out.status.success() && p2e_json["success"] == json!(true),
        "PG->Embedded with missing epoch 1 failed: {p2e_json}"
    );
    assert_eq!(p2e_json["data"]["missingEpochs"], json!([1]));
    assert_eq!(p2e_json["data"]["unreadableMemory"], json!(2));
    assert!(
        p2e_json["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w["code"] == json!("KEYRING_EPOCH_MISSING")),
        "expected KEYRING_EPOCH_MISSING: {p2e_json}"
    );

    // 4. Take `store-backup` from that Embedded space and inspect the emitted files.
    let (ebak_out, ebak_json) = run_umbel_json(
        ws_emb.path(),
        &["call", "store-backup", "path=backups/from-emb-partial"],
    );
    assert_no_secrets_leaked(&ebak_out, &secret_refs);
    assert!(
        ebak_out.status.success() && ebak_json["success"] == json!(true),
        "Embedded store-backup with unresolved PG rows failed: {ebak_json}"
    );
    assert_eq!(ebak_json["data"]["backendKind"], json!("embedded"));
    assert_eq!(ebak_json["data"]["memory"], json!(true));
    let emb_partial_archive = ws_emb.path().join("backups/from-emb-partial");
    validate_archive_schemas(&emb_partial_archive);

    let mem_items: Vec<Value> = std::fs::read_to_string(emb_partial_archive.join("memory.jsonl"))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    for version in [1_u64, 2_u64] {
        let row = mem_items
            .iter()
            .find(|v| v["id"] == json!(id_e1_multi) && v["version"] == json!(version))
            .expect("multi-version epoch 1 row must be exported");
        assert_eq!(row["aad"], json!(2));
        assert!(
            row["sealed"]["recordMirror"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
        );
        assert!(
            row["sealed"]["versionMirror"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
        );
    }
    let key_items: Vec<Value> =
        std::fs::read_to_string(emb_partial_archive.join("memory-keys.jsonl"))
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
    assert!(key_items.iter().any(|v| {
        v["id"] == json!(id_e1_multi)
            && v["key"]["kind"] == json!("wrapped")
            && v["key"]["epoch"] == json!(1)
    }));
    assert!(key_items.iter().any(|v| {
        v["id"] == json!(id_e1_single)
            && v["key"]["kind"] == json!("wrapped")
            && v["key"]["epoch"] == json!(1)
    }));
    assert!(
        key_items
            .iter()
            .any(|v| { v["id"] == json!(id_e2) && v["key"]["kind"] == json!("keyfile") })
    );

    // 5. Restore the saved keyring (with epoch 1 intact) into `ws_pg`, wipe PG space, and restore
    //    `backups/from-emb-partial` back into PG WITH embedded `memory.keys`: every record and the
    //    exact original `contentDigest` must recover!
    std::fs::remove_dir_all(keyring_dir(ws_pg.path())).expect("remove destroyed keyring");
    copy_keyring_dir(saved_keyring_dir.path(), &keyring_dir(ws_pg.path()));
    copy_dir_recursive(
        &emb_partial_archive,
        &ws_pg.path().join("backups/from-emb-partial"),
    );

    let emb_keyfile_arg = ws_emb
        .path()
        .join("state/spaces/main/store/memory.keys")
        .display()
        .to_string();

    {
        let keyring = open_files_keyring(ws_pg.path());
        wipe_and_reinit_pg_space(&content, &keyring, ws_pg.path(), &secret_refs, "main");
    }
    let (back_out, back_json) = run_umbel_json(
        ws_pg.path(),
        &[
            "call",
            "store-restore",
            "path=backups/from-emb-partial",
            "--keys",
            &emb_keyfile_arg,
        ],
    );
    assert_no_secrets_leaked(&back_out, &secret_refs);
    assert!(
        back_out.status.success() && back_json["success"] == json!(true),
        "Embedded->PG recovery restore failed: {back_json}"
    );
    assert_eq!(back_json["data"]["unreadableMemory"], json!(0));
    assert_eq!(back_json["data"]["missingEpochs"], json!([]));
    assert_eq!(back_json["data"]["healthy"], json!(true));
    assert_eq!(
        back_json["data"]["contentDigest"],
        json!(original_content_digest),
        "PG -> Embedded (missing epoch) -> PG must recover exact original contentDigest"
    );

    std::fs::write(ws_pg.path().join("umbel.toml"), &probe_toml).expect("write probe toml");
    rt.block_on(async {
        let host = seal_combined(ws_pg.path(), None);
        for (id, expected) in [
            (&id_e1_multi, "Epoch 1 multi-version AD v2 memory."),
            (&id_e1_single, "Epoch 1 single-version AD v2 memory."),
            (&id_e2, "Epoch 2 AD v2 memory."),
        ] {
            let r = call(
                &host,
                human("ada"),
                "mem-read",
                json!({ "space": "main", "args": { "op": "show", "id": id } }),
            )
            .await;
            assert!(r.success, "recovered read for {id} failed: {r:?}");
            assert_eq!(r.data.unwrap()["result"]["text"], json!(expected));
        }
    });

    // 6. Also verify two-pass recovery WITHOUT `--keys`: epoch 1 wrapped records become readable
    //    immediately on Pass 1, while epoch 2 keyfile record binds on Pass 2.
    std::fs::write(ws_pg.path().join("umbel.toml"), &cli_toml).expect("write cli toml");
    {
        let keyring = open_files_keyring(ws_pg.path());
        wipe_and_reinit_pg_space(&content, &keyring, ws_pg.path(), &secret_refs, "main");
    }
    let (p1_out, p1_json) = run_umbel_json(
        ws_pg.path(),
        &["call", "store-restore", "path=backups/from-emb-partial"],
    );
    assert!(
        p1_out.status.success() && p1_json["success"] == json!(true),
        "Pass 1 keyless Embedded->PG restore failed: {p1_json}"
    );
    assert_eq!(p1_json["data"]["memoryKeys"], json!("partial"));
    assert_eq!(p1_json["data"]["unreadableMemory"], json!(1));
    assert_eq!(p1_json["data"]["missingEpochs"], json!([]));

    let (p2_out, p2_json) = run_umbel_json(
        ws_pg.path(),
        &[
            "call",
            "store-restore",
            "path=backups/from-emb-partial",
            "--keys",
            &emb_keyfile_arg,
        ],
    );
    assert!(
        p2_out.status.success() && p2_json["success"] == json!(true),
        "Pass 2 pending key bind failed: {p2_json}"
    );
    assert_eq!(p2_json["data"]["keysBound"], json!(1));
    assert_eq!(p2_json["data"]["unreadableMemory"], json!(0));

    // 6b. Live keyfile collision refusal on Embedded -> PG: a `memory.keys` carrying a live key
    //     for a staged `Wrapped` record must be refused with `STORE_RESTORE_INVALID`.
    {
        let keyring = open_files_keyring(ws_pg.path());
        wipe_and_reinit_pg_space(&content, &keyring, ws_pg.path(), &secret_refs, "main");
        let forged_keys = ws_emb.path().join("forged-live-collision.keys");
        std::fs::copy(
            ws_emb.path().join("state/spaces/main/store/memory.keys"),
            &forged_keys,
        )
        .expect("copy keyfile");
        let kconn = rusqlite::Connection::open(&forged_keys).expect("open forged keyfile");
        kconn
            .execute(
                "INSERT OR REPLACE INTO record_keys (id, key, destroyed_at, kind, settled) \
                 VALUES (?1, ?2, NULL, NULL, 1)",
                rusqlite::params![id_e1_single, &[0x42_u8; 32][..]],
            )
            .expect("insert colliding live key");
        drop(kconn);
        let forged_arg = forged_keys.display().to_string();
        let (col_out, col_json) = run_umbel_json(
            ws_pg.path(),
            &[
                "call",
                "store-restore",
                "path=backups/from-emb-partial",
                "--keys",
                &forged_arg,
            ],
        );
        assert_no_secrets_leaked(&col_out, &secret_refs);
        assert!(
            !col_out.status.success(),
            "colliding live key for staged wrapped record must fail on Embedded->PG"
        );
        assert_eq!(col_json["error"]["code"], json!("STORE_RESTORE_INVALID"));
        assert_eq!(
            col_json["error"]["details"]["file"],
            json!("memory-keys.jsonl")
        );
    }

    // 7. D83 erasure on a staged `Wrapped` record: forget `id_e1_single` in `ws_emb` (writing a
    //    Destroyed marker into `memory.keys`), then restore the PRE-forget `backups/from-emb-partial`
    //    into PG with the restored epoch-1 keyring and `ws_emb`'s post-forget `memory.keys`. The
    //    forgotten staged record must stay erased and never revive on PostgreSQL!
    std::fs::write(ws_emb.path().join("umbel.toml"), combined_embedded_toml())
        .expect("write embedded probe toml");
    rt.block_on(async {
        let host_emb = seal_combined(ws_emb.path(), None);
        let fg = call(
            &host_emb,
            human("ada"),
            "mem-change",
            json!({ "space": "main", "args": { "op": "forget", "ids": [id_e1_single] } }),
        )
        .await;
        assert!(
            fg.success,
            "forget staged PG record in embedded failed: {fg:?}"
        );
    });
    {
        let keyring = open_files_keyring(ws_pg.path());
        wipe_and_reinit_pg_space(&content, &keyring, ws_pg.path(), &secret_refs, "main");
    }
    let (d83_out, d83_json) = run_umbel_json(
        ws_pg.path(),
        &[
            "call",
            "store-restore",
            "path=backups/from-emb-partial",
            "--keys",
            &emb_keyfile_arg,
        ],
    );
    assert_no_secrets_leaked(&d83_out, &secret_refs);
    assert!(
        d83_out.status.success() && d83_json["success"] == json!(true),
        "D83 post-forget Embedded->PG restore failed: {d83_json}"
    );
    assert_eq!(d83_json["data"]["unreadableMemory"], json!(0));
    assert_eq!(d83_json["data"]["missingEpochs"], json!([]));

    std::fs::write(ws_pg.path().join("umbel.toml"), &probe_toml).expect("write probe toml");
    rt.block_on(async {
        let host = seal_combined(ws_pg.path(), None);
        for (id, expected) in [
            (&id_e1_multi, "Epoch 1 multi-version AD v2 memory."),
            (&id_e2, "Epoch 2 AD v2 memory."),
        ] {
            let r = call(
                &host,
                human("ada"),
                "mem-read",
                json!({ "space": "main", "args": { "op": "show", "id": id } }),
            )
            .await;
            assert!(r.success, "kept record {id} failed: {r:?}");
            assert_eq!(r.data.unwrap()["result"]["text"], json!(expected));
        }
        let gone = call(
            &host,
            human("ada"),
            "mem-read",
            json!({ "space": "main", "args": { "op": "show", "id": id_e1_single } }),
        )
        .await;
        assert!(
            !gone.success || gone.data.as_ref().is_some_and(|d| d["result"].is_null()),
            "D83 forgotten staged PG record must not revive on PostgreSQL: {gone:?}"
        );
    });
}
