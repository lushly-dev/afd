//! Cross-backend PostgreSQL + SoftHSM integration tests for embedded memory schema v3 (#3701):
//!
//! 1. `PG -> Embedded (missing epoch 1) -> store-backup -> Embedded -> PG (epoch 1 restored)`
//!    recovers AD v2 and live-epoch records with matching `contentDigest` and readable text.
//! 2. `Embedded (wrapped-only) -> Embedded` with `--keys <keyring>` (both partial unwrap with
//!    epoch 1 shelved and full unwrap with all epochs restored), plus `Embedded (wrapped-only) ->
//!    PG` with `--keys <memory.keys>`.
//! 3. D83 forget on an unresolved wrapped record held on embedded: restoring the pre-forget
//!    embedded archive into PostgreSQL with the post-forget `memory.keys` keeps the forgotten
//!    record erased rather than resurrecting it when its epoch is live.

use super::*;
use crate::backends_pg::{
    PgTomlOptions, SoftHsmEnv, assert_no_secrets_leaked, collect_secrets, render_pg_toml,
    run_umbel_json, run_with_isolated_softhsm, runtime_pool, write_workspace,
};
use umbel_store::StoreAdmin;
use umbel_store_postgres::keyring::{Keyring, PostgresKeyring};
use umbel_store_postgres::keyservice::{Pkcs11Config, Pkcs11KeyService};
use umbel_store_postgres::rotation::PgKeyAdmin;
use umbel_store_postgres::schema::SchemaName;
use umbel_store_postgres::space::PgSpaceContext;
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

fn open_pg_keyring(kr_cluster: &PgCluster, hsm: &SoftHsmEnv) -> Arc<Keyring> {
    let pool = runtime_pool(kr_cluster);
    let ks = Arc::new(
        Pkcs11KeyService::open(Pkcs11Config {
            module_path: hsm.module_path.clone(),
            token_label: hsm.token_label.clone(),
            pin: zeroize::Zeroizing::new(hsm.pin.clone()),
            deletion_delay_days: 0,
        })
        .expect("open PKCS#11 key service"),
    );
    Arc::new(Keyring::new(Arc::new(PostgresKeyring::new(pool, ks))))
}

fn space_schema_name(keyring: &Keyring, space_id: &str) -> SchemaName {
    let naming = keyring
        .load_long_lived_key(umbel_store_postgres::keyring::NAMING_KEY)
        .expect("load naming key");
    SchemaName::for_space(&naming, space_id)
}

fn wipe_and_reinit_pg_space(
    content: &PgCluster,
    keyring: &Keyring,
    ws_cli: &Path,
    secrets: &[&str],
    space_id: &str,
) {
    let schema = space_schema_name(keyring, space_id);
    content
        .run_sql_tcp(
            content.admin(),
            &format!(
                "DROP SCHEMA IF EXISTS \"{}\" CASCADE; DELETE FROM umbel_meta.spaces WHERE schema_name = '{}';",
                schema.as_str(),
                schema.as_str().replace('\'', "''")
            ),
        )
        .expect("drop space schema and spaces row");

    let (out, json) = run_umbel_json(ws_cli, &["call", "store-init"]);
    assert_no_secrets_leaked(&out, secrets);
    assert!(
        out.status.success() && json["success"] == json!(true),
        "store-init after wipe failed: {json}"
    );
}

fn shelve_epochs(kr_cluster: &PgCluster, keyring: &Keyring, schema: &str, epochs: &[u64]) {
    let escaped = schema.replace('\'', "''");
    let list = epochs
        .iter()
        .map(u64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let out = kr_cluster
        .run_sql_tcp(
            kr_cluster.admin(),
            &format!(
                "SET LOCAL umbel.mode = 'admin'; \
                 CREATE TABLE IF NOT EXISTS umbel_keyring.test_saved_epochs \
                 (LIKE umbel_keyring.epoch_keys); \
                 INSERT INTO umbel_keyring.test_saved_epochs \
                 SELECT * FROM umbel_keyring.epoch_keys \
                 WHERE backend_id = 'pg' AND schema_name = '{escaped}' AND epoch IN ({list}); \
                 DELETE FROM umbel_keyring.epoch_keys \
                 WHERE backend_id = 'pg' AND schema_name = '{escaped}' AND epoch IN ({list}); \
                 UPDATE umbel_keyring.state SET generation = generation + 1; \
                 SELECT count(*) FROM umbel_keyring.test_saved_epochs \
                 WHERE backend_id = 'pg' AND schema_name = '{escaped}' AND epoch IN ({list});"
            ),
        )
        .expect("shelve scoped epoch_keys rows");
    assert_eq!(
        out.trim(),
        epochs.len().to_string(),
        "shelve_epochs expected to shelve {} epoch row(s), got `{out}`",
        epochs.len()
    );
    let _ = keyring.force_refresh();
}

fn restore_epochs(kr_cluster: &PgCluster, keyring: &Keyring, schema: &str, epochs: &[u64]) {
    let escaped = schema.replace('\'', "''");
    let list = epochs
        .iter()
        .map(u64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let out = kr_cluster
        .run_sql_tcp(
            kr_cluster.admin(),
            &format!(
                "SET LOCAL umbel.mode = 'admin'; \
                 INSERT INTO umbel_keyring.epoch_keys \
                 SELECT * FROM umbel_keyring.test_saved_epochs \
                 WHERE backend_id = 'pg' AND schema_name = '{escaped}' AND epoch IN ({list}); \
                 DELETE FROM umbel_keyring.test_saved_epochs \
                 WHERE backend_id = 'pg' AND schema_name = '{escaped}' AND epoch IN ({list}); \
                 UPDATE umbel_keyring.state SET generation = generation + 1; \
                 SELECT count(*) FROM umbel_keyring.epoch_keys \
                 WHERE backend_id = 'pg' AND schema_name = '{escaped}' AND epoch IN ({list});"
            ),
        )
        .expect("restore scoped epoch_keys rows");
    assert_eq!(
        out.trim(),
        epochs.len().to_string(),
        "restore_epochs expected {} live epoch row(s), got `{out}`",
        epochs.len()
    );
    let _ = keyring.force_refresh();
}

#[test]
fn embedded_v3_preserves_pg_wrapped_records_across_recovery_keyring_unlock_and_d83_forget() {
    run_with_isolated_softhsm(
        "archive::pg_v3::embedded_v3_preserves_pg_wrapped_records_across_recovery_keyring_unlock_and_d83_forget",
        |hsm| {
            let content = PgCluster::start().expect("start content PG cluster");
            let keyring_cluster = PgCluster::start().expect("start keyring PG cluster");
            let base_secrets = collect_secrets(&content, Some(&keyring_cluster), Some(&hsm));

            let pg_cli_toml = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&keyring_cluster, &hsm)),
                deletion_delay_days: 0,
                rotate_hours: Some(24),
                recovery_days: Some(30),
                deployment_state: None,
                extra_toml: "",
            });
            let pg_probe_toml = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&keyring_cluster, &hsm)),
                deletion_delay_days: 0,
                rotate_hours: Some(24),
                recovery_days: Some(30),
                deployment_state: None,
                extra_toml: PROBES_TOML,
            });
            let ws_pg_cli = write_workspace(&pg_cli_toml);
            let ws_pg_probe = write_workspace(&pg_probe_toml);
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");

            let (init_out, init_json) = run_umbel_json(ws_pg_cli.path(), &["call", "store-init"]);
            assert_no_secrets_leaked(&init_out, &base_secrets);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init failed: {init_json}"
            );

            let (backend_ok_out, backend_ok_json) =
                run_umbel_json(ws_pg_cli.path(), &["call", "store-certify", "backend=pg"]);
            assert_no_secrets_leaked(&backend_ok_out, &base_secrets);
            assert!(
                backend_ok_out.status.success() && backend_ok_json["success"] == json!(true),
                "store-certify failed (status={}, code={}, failures={})",
                backend_ok_out.status,
                backend_ok_json["error"]["code"],
                backend_ok_json["error"]["details"]["failures"],
            );

            let keyring = open_pg_keyring(&keyring_cluster, &hsm);
            let schema = space_schema_name(&keyring, "main");
            let schema_str = schema.as_str().to_owned();

            // Write an AD v2 memory record under epoch 1, rotate to epoch 2, write a second record.
            let id_e1 = rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                let m = call(
                    &host,
                    human("ada"),
                    "mem-remember",
                    json!({
                        "space": "main",
                        "args": {
                            "n": 1,
                            "subject": "pg-v3-ep1",
                            "text": "Native PG AD v2 record sealed under epoch 1.",
                            "tags": ["pg", "ep1"]
                        }
                    }),
                )
                .await;
                assert!(m.success, "PG epoch 1 write failed: {m:?}");
                m.data.unwrap()["ids"][0].as_str().unwrap().to_owned()
            });

            {
                let ka = PgKeyAdmin::new(
                    runtime_pool(&content),
                    Arc::clone(&keyring),
                    "pg",
                    "main",
                    schema.clone(),
                    24,
                );
                assert_eq!(ka.begin_epoch_now().expect("rotate to epoch 2"), 2);
            }

            let id_e2 = rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                let m = call(
                    &host,
                    human("ada"),
                    "mem-remember",
                    json!({
                        "space": "main",
                        "args": {
                            "n": 2,
                            "subject": "pg-v3-ep2",
                            "text": "Native PG AD v2 record sealed under epoch 2.",
                            "tags": ["pg", "ep2"]
                        }
                    }),
                )
                .await;
                assert!(m.success, "PG epoch 2 write failed: {m:?}");
                m.data.unwrap()["ids"][0].as_str().unwrap().to_owned()
            });

            let pg_content_digest = {
                let ctx = PgSpaceContext::new(
                    runtime_pool(&content),
                    Arc::clone(&keyring),
                    "pg",
                    "main",
                    schema.clone(),
                    24,
                );
                let admin = umbel_store_postgres::PgSpaceAdmin::new(ctx);
                admin
                    .snapshot()
                    .expect("pg snapshot")
                    .content_digest()
                    .expect("pg content digest")
                    .as_str()
                    .to_owned()
            };

            let (bak_out, bak_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-backup", "path=backups/from-pg"],
            );
            assert_no_secrets_leaked(&bak_out, &base_secrets);
            assert!(
                bak_out.status.success() && bak_json["success"] == json!(true),
                "PG store-backup failed: {bak_json}"
            );
            let pg_archive = ws_pg_cli.path().join("backups/from-pg");
            validate_archive_schemas(&pg_archive);
            let pg_ws_arg = ws_pg_cli.path().display().to_string();

            // 1. PG -> Embedded (epoch 1 temporarily shelved) -> store-backup -> Embedded -> PG (epoch 1 restored).
            shelve_epochs(&keyring_cluster, &keyring, &schema_str, &[1]);

            let ws_emb_hold = support::workspace(EMBEDDED_CLI_TOML);
            copy_dir_recursive(&pg_archive, &ws_emb_hold.path().join("backups/from-pg"));
            let (hold_out, hold_json) = run_umbel_json(
                ws_emb_hold.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/from-pg",
                    "--keys",
                    &pg_ws_arg,
                ],
            );
            assert_no_secrets_leaked(&hold_out, &base_secrets);
            assert!(
                hold_out.status.success() && hold_json["success"] == json!(true),
                "PG->Embedded with shelved epoch 1 failed: {hold_json}"
            );
            assert_eq!(hold_json["data"]["memoryKeys"], json!("partial"));
            assert_eq!(hold_json["data"]["missingEpochs"], json!([1]));
            assert_eq!(hold_json["data"]["unreadableMemory"], json!(1));

            let (hold_bak_out, hold_bak_json) = run_umbel_json(
                ws_emb_hold.path(),
                &["call", "store-backup", "path=backups/from-emb-hold"],
            );
            assert_no_secrets_leaked(&hold_bak_out, &base_secrets);
            assert!(
                hold_bak_out.status.success() && hold_bak_json["success"] == json!(true),
                "Embedded backup with pending wrapped record failed: {hold_bak_json}"
            );
            let emb_hold_archive = ws_emb_hold.path().join("backups/from-emb-hold");
            validate_archive_schemas(&emb_hold_archive);
            let emb_hold_digest = hold_bak_json["data"]["digest"].as_str().unwrap().to_owned();
            let emb_hold_keys_arg = ws_emb_hold
                .path()
                .join("state/spaces/main/store/memory.keys")
                .display()
                .to_string();

            // Embedded -> Embedded round trip preserves archiveDigest and pending wrapped descriptor.
            let ws_emb_rt = support::workspace(EMBEDDED_CLI_TOML);
            copy_dir_recursive(
                &emb_hold_archive,
                &ws_emb_rt.path().join("backups/from-emb-hold"),
            );
            let (rt_out, rt_json) = run_umbel_json(
                ws_emb_rt.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/from-emb-hold",
                    "--keys",
                    &emb_hold_keys_arg,
                ],
            );
            assert_no_secrets_leaked(&rt_out, &base_secrets);
            assert!(
                rt_out.status.success() && rt_json["success"] == json!(true),
                "Embedded->Embedded round trip failed: {rt_json}"
            );
            assert_eq!(rt_json["data"]["missingEpochs"], json!([1]));
            assert_eq!(rt_json["data"]["unreadableMemory"], json!(1));
            assert_eq!(rt_json["data"]["archiveDigest"], json!(emb_hold_digest));

            // Restore epoch 1 and recover the full space on PG with exact `contentDigest`.
            restore_epochs(&keyring_cluster, &keyring, &schema_str, &[1]);
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            copy_dir_recursive(
                &emb_hold_archive,
                &ws_pg_cli.path().join("backups/from-emb-hold"),
            );
            let (recov_out, recov_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/from-emb-hold",
                    "--keys",
                    &emb_hold_keys_arg,
                ],
            );
            assert_no_secrets_leaked(&recov_out, &base_secrets);
            assert!(
                recov_out.status.success() && recov_json["success"] == json!(true),
                "PG recovery from embedded backup failed: {recov_json}"
            );
            assert_eq!(recov_json["data"]["missingEpochs"], json!([]));
            assert_eq!(recov_json["data"]["unreadableMemory"], json!(0));
            assert_eq!(recov_json["data"]["healthy"], json!(true));
            assert_eq!(
                recov_json["data"]["contentDigest"],
                json!(pg_content_digest)
            );
            rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                for (id, expected) in [
                    (&id_e1, "Native PG AD v2 record sealed under epoch 1."),
                    (&id_e2, "Native PG AD v2 record sealed under epoch 2."),
                ] {
                    let r = call(
                        &host,
                        human("ada"),
                        "mem-read",
                        json!({ "space": "main", "args": { "op": "show", "id": id } }),
                    )
                    .await;
                    assert!(r.success, "recovered PG read {id} failed: {r:?}");
                    assert_eq!(r.data.unwrap()["result"]["text"], json!(expected));
                }
            });

            // 2. Wrapped-only embedded archive -> Embedded with `--keys <keyring>` (partial + full)
            //    AND Wrapped-only embedded archive -> PG with `--keys <memory.keys>`.
            shelve_epochs(&keyring_cluster, &keyring, &schema_str, &[1, 2]);
            let ws_emb_wo = support::workspace(EMBEDDED_CLI_TOML);
            copy_dir_recursive(&pg_archive, &ws_emb_wo.path().join("backups/from-pg"));
            let (wo_in_out, wo_in_json) = run_umbel_json(
                ws_emb_wo.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/from-pg",
                    "--keys",
                    &pg_ws_arg,
                ],
            );
            assert_no_secrets_leaked(&wo_in_out, &base_secrets);
            assert!(
                wo_in_out.status.success() && wo_in_json["success"] == json!(true),
                "wrapped-only PG->Embedded failed: {wo_in_json}"
            );
            assert_eq!(wo_in_json["data"]["memoryKeys"], json!("missing"));
            assert_eq!(wo_in_json["data"]["missingEpochs"], json!([1, 2]));
            assert_eq!(wo_in_json["data"]["unreadableMemory"], json!(2));

            let (wo_bak_out, wo_bak_json) = run_umbel_json(
                ws_emb_wo.path(),
                &["call", "store-backup", "path=backups/wrapped-only"],
            );
            assert!(wo_bak_out.status.success() && wo_bak_json["success"] == json!(true));
            let wrapped_only_archive = ws_emb_wo.path().join("backups/wrapped-only");
            validate_archive_schemas(&wrapped_only_archive);
            let wo_keys_arg = ws_emb_wo
                .path()
                .join("state/spaces/main/store/memory.keys")
                .display()
                .to_string();

            // 2a. Restore epoch 2 only -> Embedded->Embedded with `--keys <pg workspace>` partially unlocks.
            restore_epochs(&keyring_cluster, &keyring, &schema_str, &[2]);
            let ws_emb_unlock_part = support::workspace(EMBEDDED_CLI_TOML);
            copy_dir_recursive(
                &wrapped_only_archive,
                &ws_emb_unlock_part.path().join("backups/wrapped-only"),
            );
            let (up_out, up_json) = run_umbel_json(
                ws_emb_unlock_part.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/wrapped-only",
                    "--keys",
                    &pg_ws_arg,
                ],
            );
            assert_no_secrets_leaked(&up_out, &base_secrets);
            assert!(
                up_out.status.success() && up_json["success"] == json!(true),
                "partial Embedded->Embedded keys=<keyring> failed: {up_json}"
            );
            assert_eq!(up_json["data"]["memoryKeys"], json!("partial"));
            assert_eq!(up_json["data"]["missingEpochs"], json!([1]));
            assert_eq!(up_json["data"]["unreadableMemory"], json!(1));

            // 2b. Restore epoch 1 too -> Embedded->Embedded with `--keys <pg workspace>` unlocks all.
            restore_epochs(&keyring_cluster, &keyring, &schema_str, &[1]);
            let ws_emb_unlock_full = support::workspace(EMBEDDED_CLI_TOML);
            copy_dir_recursive(
                &wrapped_only_archive,
                &ws_emb_unlock_full.path().join("backups/wrapped-only"),
            );
            let (uf_out, uf_json) = run_umbel_json(
                ws_emb_unlock_full.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/wrapped-only",
                    "--keys",
                    &pg_ws_arg,
                ],
            );
            assert_no_secrets_leaked(&uf_out, &base_secrets);
            assert!(
                uf_out.status.success() && uf_json["success"] == json!(true),
                "full Embedded->Embedded keys=<keyring> failed: {uf_json}"
            );
            assert_eq!(uf_json["data"]["memoryKeys"], json!("rewrapped"));
            assert_eq!(uf_json["data"]["missingEpochs"], json!([]));
            assert_eq!(uf_json["data"]["unreadableMemory"], json!(0));
            assert_eq!(uf_json["data"]["contentDigest"], json!(pg_content_digest));
            std::fs::write(
                ws_emb_unlock_full.path().join("umbel.toml"),
                combined_embedded_toml(),
            )
            .unwrap();
            rt.block_on(async {
                let host = seal_combined(ws_emb_unlock_full.path(), None);
                for (id, expected) in [
                    (&id_e1, "Native PG AD v2 record sealed under epoch 1."),
                    (&id_e2, "Native PG AD v2 record sealed under epoch 2."),
                ] {
                    let r = call(
                        &host,
                        human("ada"),
                        "mem-read",
                        json!({ "space": "main", "args": { "op": "show", "id": id } }),
                    )
                    .await;
                    assert!(
                        r.success,
                        "keyring-unlocked embedded read {id} failed: {r:?}"
                    );
                    assert_eq!(r.data.unwrap()["result"]["text"], json!(expected));
                }
            });

            // 2c. Wrapped-only Embedded archive -> PG with `--keys <memory.keys>` validates keyfile
            //     and unwraps all wrapped records via PG's keyring.
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            copy_dir_recursive(
                &wrapped_only_archive,
                &ws_pg_cli.path().join("backups/wrapped-only"),
            );
            let (wo_pg_out, wo_pg_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/wrapped-only",
                    "--keys",
                    &wo_keys_arg,
                ],
            );
            assert_no_secrets_leaked(&wo_pg_out, &base_secrets);
            assert!(
                wo_pg_out.status.success() && wo_pg_json["success"] == json!(true),
                "wrapped-only Embedded->PG with --keys <memory.keys> failed: {wo_pg_json}"
            );
            assert_eq!(wo_pg_json["data"]["unreadableMemory"], json!(0));
            assert_eq!(wo_pg_json["data"]["missingEpochs"], json!([]));
            assert_eq!(
                wo_pg_json["data"]["contentDigest"],
                json!(pg_content_digest)
            );

            // 3. D83 forget on an unresolved wrapped record on embedded must NOT resurrect on PG.
            std::fs::write(
                ws_emb_hold.path().join("umbel.toml"),
                combined_embedded_toml(),
            )
            .unwrap();
            rt.block_on(async {
                let host = seal_combined(ws_emb_hold.path(), None);
                let fg = call(
                    &host,
                    human("ada"),
                    "mem-change",
                    json!({ "space": "main", "args": { "op": "forget", "ids": [id_e1] } }),
                )
                .await;
                assert!(
                    fg.success,
                    "forget unresolved wrapped record failed: {fg:?}"
                );
            });
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            let (d83_pg_out, d83_pg_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/from-emb-hold",
                    "--keys",
                    &emb_hold_keys_arg,
                ],
            );
            assert_no_secrets_leaked(&d83_pg_out, &base_secrets);
            assert!(
                d83_pg_out.status.success() && d83_pg_json["success"] == json!(true),
                "D83 pre-forget Embedded->PG restore failed: {d83_pg_json}"
            );
            assert_eq!(d83_pg_json["data"]["missingEpochs"], json!([]));
            assert_eq!(d83_pg_json["data"]["unreadableMemory"], json!(0));
            rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                let ok_e2 = call(
                    &host,
                    human("ada"),
                    "mem-read",
                    json!({ "space": "main", "args": { "op": "show", "id": id_e2 } }),
                )
                .await;
                assert!(ok_e2.success, "{ok_e2:?}");
                assert_eq!(
                    ok_e2.data.unwrap()["result"]["text"],
                    json!("Native PG AD v2 record sealed under epoch 2.")
                );
                let gone_e1 = call(
                    &host,
                    human("ada"),
                    "mem-read",
                    json!({ "space": "main", "args": { "op": "show", "id": id_e1 } }),
                )
                .await;
                assert!(
                    !gone_e1.success
                        || gone_e1.data.as_ref().is_some_and(|d| d["result"].is_null()),
                    "D83-forgotten wrapped record must NOT resurrect on PG: {gone_e1:?}"
                );
            });
        },
    );
}
