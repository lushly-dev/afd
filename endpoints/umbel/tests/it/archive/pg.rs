//! Cross-backend PostgreSQL + SoftHSM space archive integration tests (#3315).
use std::collections::BTreeSet;

use afd::{CommandInterface, CommandResult};

use super::*;
use crate::backends_pg::{
    PgTomlOptions, SoftHsmEnv, assert_no_secrets_leaked, collect_secrets, render_pg_toml,
    run_umbel_json, run_with_isolated_softhsm, runtime_pool, write_workspace,
};
use umbel_store_postgres::keyring::{Keyring, PostgresKeyring};
use umbel_store_postgres::keyservice::{Pkcs11Config, Pkcs11KeyService};
use umbel_store_postgres::rotation::PgKeyAdmin;
use umbel_store_postgres::schema::SchemaName;
use umbel_testkit_pg::PgCluster;

const EMBEDDED_CLI_TOML: &str = "config_version = 10\ndefault_space = \"main\"\n\n[spaces.main]\n";

fn with_embedded_toml(dir: &Path, toml: &str) {
    std::fs::write(dir.join("umbel.toml"), toml).expect("write umbel.toml");
}

const PROBES_TOML: &str = r#"[principal]
local_id = "ada"

[spaces.main.collections.notes]
root = "spaces/main/notes"

[spaces.local.collections.notes]
root = "spaces/local/notes"

[plugins]
enabled = ["sp", "mem"]

[plugins.sp]
source = "compiled:sp"

[plugins.sp.grants.content_write]
allow = ["main/*", "local/*"]
[plugins.sp.grants.documents_write]
allow = ["main/*", "local/*"]
[plugins.sp.grants.records_write]
allow = ["main", "local"]
[plugins.sp.grants.index_write]
allow = ["main", "local"]
[plugins.sp.grants.graph_write]
allow = ["main", "local"]

[plugins.mem]
source = "compiled:mem"

[plugins.mem.grants.memory_write]
allow = ["main", "local"]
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
    let backend = Arc::new(PostgresKeyring::new(pool, ks));
    Arc::new(Keyring::new(backend))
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

/// Every item of the archive at `dir` in canonical item order (D253), for a testkit import: read
/// file by file, then sorted, since `memory.jsonl`'s erasures and receipts sort after
/// `memory-keys.jsonl`'s keys.
fn read_archive_items(dir: &Path) -> Vec<umbel_store::archive::ArchiveItem> {
    let mut items = Vec::new();
    for name in ARCHIVE_FILES {
        let Ok(text) = std::fs::read_to_string(dir.join(name)) else {
            continue;
        };
        for line in text.lines().filter(|l| !l.is_empty()) {
            items.push(serde_json::from_str(line).expect("an archive item"));
        }
    }
    items.sort_by_key(umbel_store::archive::ArchiveItem::sort_key);
    items
}

/// Damage `part` (the last byte of its tag) on the last version item of the memory record `id`, then
/// make every digest of the archive in `dir` valid again.
fn damage_last_memory_copy(dir: &Path, id: &str, part: &str) {
    let path = dir.join("memory.jsonl");
    let mut items: Vec<Value> = std::fs::read_to_string(&path)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let of_record: Vec<usize> = (0..items.len())
        .filter(|&i| items[i]["id"] == json!(id))
        .collect();
    assert_eq!(of_record.len(), 2, "two version items of {id}");
    let blob = &mut items[of_record[1]]["sealed"][part];
    let mut bytes = umbel_store::archive::base64url_decode(blob.as_str().unwrap()).unwrap();
    let last = bytes.len() - 1;
    bytes[last] ^= 0x01;
    *blob = json!(umbel_store::archive::base64url_encode(&bytes));
    let text: String = items.iter().map(|item| format!("{item}\n")).collect();
    std::fs::write(&path, text).unwrap();
    recompute_manifest_digests(dir);
}

fn pg_key_admin(content: &PgCluster, keyring: Arc<Keyring>, space_id: &str) -> PgKeyAdmin {
    let schema = space_schema_name(&keyring, space_id);
    let pool = runtime_pool(content);
    PgKeyAdmin::new(pool, keyring, "pg", space_id, schema, 24)
}

async fn call_as(
    host: &Host,
    actor: Actor,
    interface: Option<CommandInterface>,
    cmd: &str,
    input: Value,
) -> CommandResult<Value> {
    let mut ctx = host.context(actor);
    if let Some(iface) = interface {
        ctx = ctx.with_interface(iface);
    }
    host.registry().execute(cmd, input, Some(ctx)).await
}

#[test]
fn cross_backend_space_archives_all_four_directions_tamper_epochs_and_secret_hygiene() {
    run_with_isolated_softhsm(
        "archive::pg::cross_backend_space_archives_all_four_directions_tamper_epochs_and_secret_hygiene",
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

            // 0. Init and certify the PG backend once.
            let (init_out, init_json) = run_umbel_json(ws_pg_cli.path(), &["call", "store-init"]);
            assert_no_secrets_leaked(&init_out, &base_secrets);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "{init_json}"
            );

            let (cert_out, cert_json) =
                run_umbel_json(ws_pg_cli.path(), &["call", "store-certify", "backend=pg"]);
            assert_no_secrets_leaked(&cert_out, &base_secrets);
            assert!(
                cert_out.status.success() && cert_json["success"] == json!(true),
                "{cert_json}"
            );

            // 0b. Exposure check on PG workspace: non-operator MCP/Library calls refused.
            {
                let host = seal_combined(ws_pg_probe.path(), None);
                for (cmd, input) in [
                    ("store-backup", json!({ "path": "backups/denied" })),
                    ("store-restore", json!({ "path": "backups/denied" })),
                ] {
                    let res = rt.block_on(call_as(
                        &host,
                        Actor::new(ActorKind::Agent).with_id("reader"),
                        Some(CommandInterface::Mcp),
                        cmd,
                        input,
                    ));
                    assert!(!res.success, "{cmd} must refuse non-operator on PG");
                    let err = res.error.unwrap();
                    assert_eq!(err.code, "COMMAND_NOT_EXPOSED", "{cmd}: {err:?}");
                    assert!(err.suggestion.is_some());
                }
            }

            // 1. Seed embedded workspace `ws_emb` (docs + graph + 2 live memory + 1 forgotten).
            let ws_emb = support::workspace(&combined_embedded_toml());
            let (id1, id2, id3) = rt.block_on(async {
                let host = seal_combined(ws_emb.path(), None);
                seed_space(&host, "main").await
            });
            let emb_keyfile = ws_emb.path().join("state/spaces/main/store/memory.keys");
            let key_secret_strings = embedded_key_secrets(&emb_keyfile);

            let mut all_secret_owned: Vec<String> =
                base_secrets.iter().map(|s| (*s).to_owned()).collect();
            all_secret_owned.extend(key_secret_strings.iter().cloned());
            let all_secrets: Vec<&str> = all_secret_owned.iter().map(String::as_str).collect();

            // Back up embedded space via real `umbel` binary (swap to stock CLI toml).
            with_embedded_toml(ws_emb.path(), EMBEDDED_CLI_TOML);
            let (eb_out, eb_json) = run_umbel_json(
                ws_emb.path(),
                &["call", "store-backup", "path=backups/from-emb"],
            );
            assert_no_secrets_leaked(&eb_out, &all_secrets);
            assert!(
                eb_out.status.success() && eb_json["success"] == json!(true),
                "{eb_json}"
            );
            assert_eq!(eb_json["data"]["format"], json!("space-archive.v1"));
            assert_eq!(eb_json["data"]["backendKind"], json!("embedded"));
            assert_eq!(eb_json["data"]["keys"], json!("excluded"));
            assert_eq!(eb_json["data"]["plaintextKnowledge"], json!(true));
            let emb_archive_src = ws_emb.path().join("backups/from-emb");
            validate_archive_schemas(&emb_archive_src);
            assert_dir_contains_no_secrets(&emb_archive_src, &all_secret_owned);

            // Copy archive into `ws_pg_cli/backups/from-emb`.
            let pg_from_emb = ws_pg_cli.path().join("backups/from-emb");
            copy_dir_recursive(&emb_archive_src, &pg_from_emb);

            // 2. Fail closed (#4539 row 26, D251): an embedded archive restored into PostgreSQL
            //    without `--keys` is refused with `MEMORY_KEYS_MISSING` and writes nothing, so the
            //    one-pass restore with `--keys` that follows finds the space empty.
            let (no_keys_out, no_keys_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-restore", "path=backups/from-emb"],
            );
            assert_no_secrets_leaked(&no_keys_out, &all_secrets);
            assert!(
                !no_keys_out.status.success()
                    && no_keys_json["error"]["code"] == json!("MEMORY_KEYS_MISSING"),
                "restore without --keys must be refused: {no_keys_json}"
            );
            assert!(
                no_keys_json["error"]["suggestion"]
                    .as_str()
                    .is_some_and(|s| s.contains("keys=")),
                "the refusal says how to supply the keys: {no_keys_json}"
            );

            let keyring = open_pg_keyring(&keyring_cluster, &hsm);
            let keyfile_arg = emb_keyfile.display().to_string();
            let (bind_out, bind_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/from-emb",
                    "--keys",
                    &keyfile_arg,
                ],
            );
            assert_no_secrets_leaked(&bind_out, &all_secrets);
            assert!(
                bind_out.status.success() && bind_json["success"] == json!(true),
                "one-pass store-restore --keys after the refusal failed: {bind_json}"
            );
            assert_eq!(bind_json["data"]["memoryKeys"], json!("rewrapped"));
            assert!(bind_json["data"].get("unreadableMemory").is_none());
            assert!(bind_json["data"].get("keysBound").is_none());
            // Row 26: a keyed restore into PostgreSQL reseals the embedded AD v1 records at AD v2 in
            // both `memory_records` and `memory_versions`, as a move from embedded does (D252).
            {
                let schema = space_schema_name(&keyring, "main");
                let rec_aad = content
                    .run_sql_socket(
                        content.superuser(),
                        content.database(),
                        &format!(
                            "SELECT DISTINCT aad_version FROM \"{}\".memory_records;",
                            schema.as_str()
                        ),
                    )
                    .expect("query restored memory_records aad_version");
                assert_eq!(
                    rec_aad.trim(),
                    "2",
                    "a keyed restore must reseal memory_records at AD v2 (D252), got: {rec_aad}"
                );
                let ver_aad = content
                    .run_sql_socket(
                        content.superuser(),
                        content.database(),
                        &format!(
                            "SELECT DISTINCT aad_version FROM \"{}\".memory_versions;",
                            schema.as_str()
                        ),
                    )
                    .expect("query restored memory_versions aad_version");
                assert_eq!(
                    ver_aad.trim(),
                    "2",
                    "a keyed restore must reseal memory_versions at AD v2 (D252), got: {ver_aad}"
                );
            }
            rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                verify_seeded_reads(&host, "main", &id1, &id2, &id3).await;
            });

            // 2b. Mixed `Keyfile` + `Wrapped` PostgreSQL archive: no production path makes one
            //     now, so stage the embedded archive's records as pending rows with the testkit
            //     import, write a native PG record beside them, and back up from PG (producing
            //     both `keyfile` and `wrapped` descriptors in `memory-keys.jsonl`).
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            {
                let schema = space_schema_name(&keyring, "main");
                let ctx = umbel_store_postgres::space::PgSpaceContext::new(
                    runtime_pool(&content),
                    Arc::clone(&keyring),
                    "pg",
                    "main",
                    schema,
                    24,
                );
                let mut items = read_archive_items(&pg_from_emb).into_iter().map(Ok);
                umbel_store_postgres::PgSpaceAdmin::new(ctx)
                    .import_allowing_pending(&mut items)
                    .expect("stage the embedded archive as pending rows (testkit)");
            }
            let id_mixed_pg = rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                let m = call(
                    &host,
                    human("ada"),
                    "mem-remember",
                    json!({
                        "space": "main",
                        "args": {
                            "n": 9,
                            "subject": "mixed-native-pg",
                            "text": "Native PG record beside pending keyfile rows.",
                            "tags": ["mixed"]
                        }
                    }),
                )
                .await;
                assert!(m.success, "mixed native PG write failed: {m:?}");
                m.data.unwrap()["ids"][0].as_str().unwrap().to_owned()
            });
            let (mixed_bak_out, mixed_bak_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-backup", "path=backups/mixed-pg"],
            );
            assert!(
                mixed_bak_out.status.success() && mixed_bak_json["success"] == json!(true),
                "mixed PG backup failed: {mixed_bak_json}"
            );
            let mixed_keys_text = std::fs::read_to_string(
                ws_pg_cli.path().join("backups/mixed-pg/memory-keys.jsonl"),
            )
            .unwrap();
            assert!(
                mixed_keys_text.contains("\"kind\":\"keyfile\"")
                    && mixed_keys_text.contains("\"kind\":\"wrapped\""),
                "mixed backup must hold both keyfile and wrapped descriptors: {mixed_keys_text}"
            );
            // Mixed `Keyfile` + `Wrapped` PostgreSQL archive cannot restore directly into embedded:
            // one keys= cannot supply both, so it is refused clearly naming `memory-keys.jsonl`.
            {
                let ws_mixed_emb = support::workspace(EMBEDDED_CLI_TOML);
                copy_dir_recursive(
                    &ws_pg_cli.path().join("backups/mixed-pg"),
                    &ws_mixed_emb.path().join("backups/mixed-pg"),
                );
                let pg_ws_mixed_arg = ws_pg_cli.path().display().to_string();
                let (me_out, me_json) = run_umbel_json(
                    ws_mixed_emb.path(),
                    &[
                        "call",
                        "store-restore",
                        "path=backups/mixed-pg",
                        "--keys",
                        &pg_ws_mixed_arg,
                    ],
                );
                assert!(
                    !me_out.status.success(),
                    "mixed PG->Embedded must be refused"
                );
                assert_eq!(
                    me_json["error"]["code"],
                    json!("STORE_RESTORE_INVALID"),
                    "{me_json}"
                );
                assert_eq!(
                    me_json["error"]["details"]["file"],
                    json!("memory-keys.jsonl"),
                    "{me_json}"
                );
            }
            // Into PostgreSQL, the target keyring holds the wrapped record's epoch; without
            // `--keys` the keyfile records have no key, so the restore is refused whole.
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            let (mixed_nk_out, mixed_nk_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-restore", "path=backups/mixed-pg"],
            );
            assert!(
                !mixed_nk_out.status.success()
                    && mixed_nk_json["error"]["code"] == json!("MEMORY_KEYS_MISSING"),
                "mixed restore without its keyfile keys must be refused: {mixed_nk_json}"
            );
            // With `--keys <memory.keys>` (keyfile records) and the target keyring (wrapped
            // record), it restores in one pass.
            let (mixed_res_out, mixed_res_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/mixed-pg",
                    "--keys",
                    &keyfile_arg,
                ],
            );
            assert!(
                mixed_res_out.status.success() && mixed_res_json["success"] == json!(true),
                "mixed Keyfile+Wrapped PG restore with --keys must succeed: {mixed_res_json}"
            );
            rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                verify_seeded_reads(&host, "main", &id1, &id2, &id3).await;
                let r = call(
                    &host,
                    human("ada"),
                    "mem-read",
                    json!({ "space": "main", "args": { "op": "show", "id": id_mixed_pg } }),
                )
                .await;
                assert!(r.success, "mixed native PG record must read: {r:?}");
                assert_eq!(
                    r.data.unwrap()["result"]["text"],
                    json!("Native PG record beside pending keyfile rows.")
                );
            });

            // A supplied embedded `memory.keys` containing a D83 destruction marker under a
            // `Wrapped` PostgreSQL record's ID must NOT erase or skip authentication of that
            // wrapped record in a mixed archive (#82).
            {
                let poisoned_keys = ws_emb.path().join("poisoned-mixed.keys");
                std::fs::copy(&emb_keyfile, &poisoned_keys).unwrap();
                {
                    let conn = rusqlite::Connection::open(&poisoned_keys).unwrap();
                    conn.execute(
                        "INSERT INTO record_keys (id, key, destroyed_at, kind, settled) \
                         VALUES (?1, NULL, 1700000000000, 'forget', 1)",
                        [id_mixed_pg.as_str()],
                    )
                    .unwrap();
                }
                let poisoned_arg = poisoned_keys.display().to_string();
                wipe_and_reinit_pg_space(
                    &content,
                    &keyring,
                    ws_pg_cli.path(),
                    &base_secrets,
                    "main",
                );
                let (pm_out, pm_json) = run_umbel_json(
                    ws_pg_cli.path(),
                    &[
                        "call",
                        "store-restore",
                        "path=backups/mixed-pg",
                        "--keys",
                        &poisoned_arg,
                    ],
                );
                assert!(
                    pm_out.status.success() && pm_json["success"] == json!(true),
                    "mixed PG restore with poisoned embedded keyfile failed: {pm_json}"
                );
                rt.block_on(async {
                    let host = seal_combined(ws_pg_probe.path(), None);
                    let r = call(
                        &host,
                        human("ada"),
                        "mem-read",
                        json!({ "space": "main", "args": { "op": "show", "id": id_mixed_pg } }),
                    )
                    .await;
                    assert!(
                        r.success,
                        "wrapped PG record must survive embedded keyfile destruction marker: {r:?}"
                    );
                    assert_eq!(
                        r.data.unwrap()["result"]["text"],
                        json!("Native PG record beside pending keyfile rows.")
                    );
                });
            }

            // 2c. D83 destroyed-key markers on Embedded -> PG restore:
            //     Write a 4th record in `ws_emb`, back up BEFORE forgetting it, then forget it so
            //     `memory.keys` holds a destroyed-key marker; restoring that pre-forget archive
            //     into PG with the post-forget keyfile must erase the forgotten record.
            let ws_d83 = support::workspace(&combined_embedded_toml());
            let (d83_keep, d83_forget) = rt.block_on(async {
                let host = seal_combined(ws_d83.path(), None);
                let (k1, k2, _) = seed_space(&host, "main").await;
                (k1, k2)
            });
            with_embedded_toml(ws_d83.path(), EMBEDDED_CLI_TOML);
            let (d83_bak_out, d83_bak_json) = run_umbel_json(
                ws_d83.path(),
                &["call", "store-backup", "path=backups/pre-forget"],
            );
            assert!(d83_bak_out.status.success() && d83_bak_json["success"] == json!(true));
            with_embedded_toml(ws_d83.path(), &combined_embedded_toml());
            rt.block_on(async {
                let host = seal_combined(ws_d83.path(), None);
                let fg = call(
                    &host,
                    human("ada"),
                    "mem-change",
                    json!({ "space": "main", "args": { "op": "forget", "ids": [d83_forget] } }),
                )
                .await;
                assert!(fg.success, "D83 post-backup forget failed: {fg:?}");
            });
            let d83_keyfile_arg = ws_d83
                .path()
                .join("state/spaces/main/store/memory.keys")
                .display()
                .to_string();
            copy_dir_recursive(
                &ws_d83.path().join("backups/pre-forget"),
                &ws_pg_cli.path().join("backups/pre-forget"),
            );
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            let (d83_res_out, d83_res_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/pre-forget",
                    "--keys",
                    &d83_keyfile_arg,
                ],
            );
            assert!(
                d83_res_out.status.success() && d83_res_json["success"] == json!(true),
                "D83 pre-forget Embedded->PG restore failed: {d83_res_json}"
            );
            assert_eq!(d83_res_json["data"]["memoryKeys"], json!("rewrapped"));
            // Re-running store-restore with keys is refused: a non-empty target always is.
            let (d83_rebind_out, d83_rebind_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/pre-forget",
                    "--keys",
                    &d83_keyfile_arg,
                ],
            );
            assert!(
                !d83_rebind_out.status.success()
                    && d83_rebind_json["error"]["code"] == json!("STORE_RESTORE_INVALID"),
                "a restore into the restored (non-empty) space must be refused: {d83_rebind_json}"
            );

            // 2d. A marker-only keyfile (0 live keys, 2 forget markers) restores the pre-forget
            //     archive in one pass: both records are erased, none is left pending.
            // Marker-only keyfile (0 live keys, 2 forget markers): forget `d83_keep` too and bind.
            let ws_d83_all = support::workspace(&combined_embedded_toml());
            let all_forgotten_keys = ws_d83_all.path().join("all-forgotten.keys");
            {
                let mut ws_copy = ws_d83.path().join("state/spaces/main/store");
                let dst_store = ws_d83_all.path().join("state/spaces/main/store");
                copy_dir_recursive(&ws_copy, &dst_store);
                let _ = &mut ws_copy;
                rt.block_on(async {
                    let host = seal_combined(ws_d83_all.path(), None);
                    let fg = call(
                        &host,
                        human("ada"),
                        "mem-change",
                        json!({ "space": "main", "args": { "op": "forget", "ids": [d83_keep] } }),
                    )
                    .await;
                    assert!(fg.success, "forget second record failed: {fg:?}");
                });
                std::fs::copy(dst_store.join("memory.keys"), &all_forgotten_keys).unwrap();
            }
            let all_forgotten_keys_arg = all_forgotten_keys.display().to_string();
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            let (mo_bind_out, mo_bind_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/pre-forget",
                    "--keys",
                    &all_forgotten_keys_arg,
                ],
            );
            assert!(
                mo_bind_out.status.success() && mo_bind_json["success"] == json!(true),
                "marker-only keyfile restore must succeed: {mo_bind_json}"
            );
            rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                for id in [&d83_keep, &d83_forget] {
                    let gone = call(
                        &host,
                        human("ada"),
                        "mem-read",
                        json!({ "space": "main", "args": { "op": "show", "id": id } }),
                    )
                    .await;
                    assert!(
                        !gone.success || gone.data.as_ref().is_some_and(|d| d["result"].is_null()),
                        "a record whose key the marker-only keyfile destroyed stays erased: {gone:?}"
                    );
                }
            });

            // Re-restore `backups/pre-forget` with `d83_keyfile_arg` for the read assertions below.
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            let (d83_final_out, d83_final_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/pre-forget",
                    "--keys",
                    &d83_keyfile_arg,
                ],
            );
            assert!(d83_final_out.status.success() && d83_final_json["success"] == json!(true));
            rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                let kept = call(
                    &host,
                    human("ada"),
                    "mem-read",
                    json!({ "space": "main", "args": { "op": "show", "id": d83_keep } }),
                )
                .await;
                assert!(kept.success, "{kept:?}");
                assert_eq!(
                    kept.data.unwrap()["result"]["text"],
                    json!("Ada prefers concise PostgreSQL checklists.")
                );
                let gone = call(
                    &host,
                    human("ada"),
                    "mem-read",
                    json!({ "space": "main", "args": { "op": "show", "id": d83_forget } }),
                )
                .await;
                assert!(
                    !gone.success || gone.data.as_ref().is_some_and(|d| d["result"].is_null()),
                    "D83 forgotten record must stay erased on PG: {gone:?}"
                );
            });

            // 3. Direction 1: Embedded -> PostgreSQL WITH `--keys` (in-process rewrap!).
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            let (e2p_out, e2p_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/from-emb",
                    "--keys",
                    &keyfile_arg,
                ],
            );
            assert_no_secrets_leaked(&e2p_out, &all_secrets);
            assert!(
                e2p_out.status.success() && e2p_json["success"] == json!(true),
                "Embedded -> PG restore failed: {e2p_json}"
            );
            assert_eq!(e2p_json["data"]["sourceKind"], json!("embedded"));
            assert_eq!(e2p_json["data"]["targetKind"], json!("postgres"));
            assert_eq!(e2p_json["data"]["memoryKeys"], json!("rewrapped"));
            assert_eq!(e2p_json["data"]["healthy"], json!(true));
            let e2p_digest = e2p_json["data"]["contentDigest"]
                .as_str()
                .unwrap()
                .to_owned();
            assert!(e2p_digest.starts_with("sha256:"));

            rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                verify_seeded_reads(&host, "main", &id1, &id2, &id3).await;
            });

            // Non-empty PG target refused with STORE_RESTORE_INVALID.
            let (ne_out, ne_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/from-emb",
                    "--keys",
                    &keyfile_arg,
                ],
            );
            assert_no_secrets_leaked(&ne_out, &all_secrets);
            assert!(!ne_out.status.success());
            assert_eq!(ne_json["error"]["code"], json!("STORE_RESTORE_INVALID"));

            // D214 physical backup refused on PG target with STORE_RESTORE_INVALID.
            let phys_dir = ws_pg_cli.path().join("backups/d214-refused");
            std::fs::create_dir_all(&phys_dir).unwrap();
            std::fs::write(
                phys_dir.join("manifest.json"),
                serde_json::to_vec(&json!({
                    "version": 1,
                    "space": "main",
                    "createdAt": "2026-01-01T00:00:00Z",
                    "storeVersion": 4,
                    "schemaVersion": umbel_store_embedded::SCHEMA_VERSION,
                    "files": []
                }))
                .unwrap(),
            )
            .unwrap();
            let (phys_out, phys_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-restore", "path=backups/d214-refused"],
            );
            assert_no_secrets_leaked(&phys_out, &all_secrets);
            assert!(!phys_out.status.success());
            assert_eq!(phys_json["error"]["code"], json!("STORE_RESTORE_INVALID"));
            assert_eq!(
                phys_json["error"]["details"]["file"],
                json!("manifest.json")
            );

            // 4. Write native PG AD v2 memory records in epoch 1 AND after rotating to epoch 2!
            let id_pg_e1 = rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                let m = call(
                    &host,
                    human("ada"),
                    "mem-remember",
                    json!({
                        "space": "main",
                        "args": {
                            "n": 4,
                            "subject": "pg-native-epoch-1",
                            "text": "Native PG AD v2 record sealed under epoch 1.",
                            "tags": ["pg", "epoch1"]
                        }
                    }),
                )
                .await;
                assert!(m.success, "PG native epoch 1 write failed: {m:?}");
                m.data.unwrap()["ids"][0].as_str().unwrap().to_owned()
            });

            // Rotate PG space `main` to epoch 2.
            {
                let key_admin = pg_key_admin(&content, Arc::clone(&keyring), "main");
                let new_epoch = key_admin.begin_epoch_now().expect("rotate to epoch 2");
                assert_eq!(new_epoch, 2, "expected rotation to epoch 2");
            }

            let id_pg_e2 = rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                let m = call(
                    &host,
                    human("ada"),
                    "mem-remember",
                    json!({
                        "space": "main",
                        "args": {
                            "n": 5,
                            "subject": "pg-native-epoch-2",
                            "text": "Native PG AD v2 record sealed under epoch 2.",
                            "tags": ["pg", "epoch2"]
                        }
                    }),
                )
                .await;
                assert!(m.success, "PG native epoch 2 write failed: {m:?}");
                m.data.unwrap()["ids"][0].as_str().unwrap().to_owned()
            });

            // A record with a second version, whose archive items each repeat its sealed parts.
            let id_pg_versions = rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                let m = call(
                    &host,
                    human("ada"),
                    "mem-remember",
                    json!({
                        "space": "main",
                        "args": {
                            "n": 6,
                            "subject": "pg-native-versions",
                            "text": "Native PG AD v2 record with two versions.",
                            "tags": ["pg"]
                        }
                    }),
                )
                .await;
                assert!(m.success, "PG native versioned write failed: {m:?}");
                let id = m.data.unwrap()["ids"][0].as_str().unwrap().to_owned();
                let changed = call(
                    &host,
                    human("ada"),
                    "mem-change",
                    json!({ "space": "main", "args": { "op": "invalidate", "id": id } }),
                )
                .await;
                assert!(changed.success, "PG native invalidate failed: {changed:?}");
                id
            });

            // Back up PG space via real `umbel` binary.
            let (pb_out, pb_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-backup", "path=backups/from-pg"],
            );
            assert_no_secrets_leaked(&pb_out, &all_secrets);
            assert!(
                pb_out.status.success() && pb_json["success"] == json!(true),
                "{pb_json}"
            );
            assert_eq!(pb_json["data"]["format"], json!("space-archive.v1"));
            assert_eq!(pb_json["data"]["backendKind"], json!("postgres"));
            assert_eq!(pb_json["data"]["keys"], json!("excluded"));
            assert_eq!(pb_json["data"]["plaintextKnowledge"], json!(true));
            let pg_archive = ws_pg_cli.path().join("backups/from-pg");
            validate_archive_schemas(&pg_archive);
            assert_dir_contains_no_secrets(&pg_archive, &all_secret_owned);

            // Row 26 (D252): the records restored from embedded in step 3 were resealed with
            // associated data version 2, as a move from embedded reseals them, so every live
            // memory record PostgreSQL holds is at version 2.
            let live_aad: Vec<(String, u32)> =
                std::fs::read_to_string(pg_archive.join("memory.jsonl"))
                    .unwrap()
                    .lines()
                    .filter_map(|line| {
                        match serde_json::from_str::<umbel_store::archive::ArchiveItem>(line)
                            .unwrap()
                        {
                            umbel_store::archive::ArchiveItem::Memory {
                                id,
                                state: umbel_store::archive::MemoryArchiveState::Live,
                                aad,
                                ..
                            } => Some((id, aad)),
                            _ => None,
                        }
                    })
                    .collect();
            for restored in [&id1, &id2] {
                assert!(
                    live_aad.iter().any(|(id, _)| id == restored),
                    "restored record {restored} missing from {live_aad:?}"
                );
            }
            assert!(
                live_aad.iter().all(|(_, aad)| *aad == 2),
                "live memory not resealed at version 2: {live_aad:?}"
            );

            let pg_manifest: Value = serde_json::from_str(
                &std::fs::read_to_string(pg_archive.join("manifest.json")).unwrap(),
            )
            .unwrap();
            let manifest_epochs: BTreeSet<u64> = pg_manifest["memoryKeys"]["epochs"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_u64().unwrap())
                .collect();
            assert!(
                manifest_epochs.contains(&1) && manifest_epochs.contains(&2),
                "PG archive manifest must list epochs 1 and 2: {pg_manifest}"
            );

            // 5. Direction 2: PostgreSQL -> PostgreSQL (plus tampered archive check).
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");

            // Tampered `memory-keys.jsonl` refused before modifying empty PG space.
            let pg_tamper = ws_pg_cli.path().join("backups/from-pg-tampered");
            copy_dir_recursive(&pg_archive, &pg_tamper);
            let mk_path = pg_tamper.join("memory-keys.jsonl");
            let mut mk_text = std::fs::read_to_string(&mk_path).unwrap();
            mk_text.push(' ');
            std::fs::write(&mk_path, mk_text).unwrap();
            let (pt_out, pt_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-restore", "path=backups/from-pg-tampered"],
            );
            assert_no_secrets_leaked(&pt_out, &all_secrets);
            assert!(!pt_out.status.success());
            assert_eq!(pt_json["error"]["code"], json!("STORE_RESTORE_INVALID"));
            assert_eq!(
                pt_json["error"]["details"]["file"],
                json!("memory-keys.jsonl")
            );

            // Tampered wrapped-key ciphertext inside `memory-keys.jsonl` (with valid file sha256
            // and manifest digest so `unwrap_archive_memory_keys` raises `SealInvalid`) must report
            // `details.file == "memory-keys.jsonl"`.
            let pg_wrapped_tamper = ws_pg_cli.path().join("backups/from-pg-wrapped-tamper");
            copy_dir_recursive(&pg_archive, &pg_wrapped_tamper);
            {
                let mk_path = pg_wrapped_tamper.join("memory-keys.jsonl");
                let orig = std::fs::read_to_string(&mk_path).unwrap();
                let mut mutated_lines = Vec::new();
                let mut flipped = false;
                for line in orig.lines() {
                    let mut v: Value = serde_json::from_str(line).unwrap();
                    if !flipped && let Some(w) = v["key"]["wrapped"].as_str() {
                        let mut raw = umbel_store::archive::base64url_decode(w).unwrap();
                        let last = raw.len() - 1;
                        raw[last] ^= 0xff;
                        v["key"]["wrapped"] = json!(umbel_store::archive::base64url_encode(&raw));
                        flipped = true;
                    }
                    mutated_lines.push(serde_json::to_string(&v).unwrap());
                }
                assert!(flipped, "expected a wrapped key line to tamper");
                let new_mk = format!("{}\n", mutated_lines.join("\n"));
                std::fs::write(&mk_path, &new_mk).unwrap();
                let new_sha = hex_lower(&Sha256::digest(new_mk.as_bytes()));
                let manifest_path = pg_wrapped_tamper.join("manifest.json");
                let mut man: Value =
                    serde_json::from_str(&std::fs::read_to_string(&manifest_path).unwrap())
                        .unwrap();
                let mut all_items = Vec::new();
                for f in man["files"].as_array_mut().unwrap() {
                    let name = f["name"].as_str().unwrap().to_owned();
                    if name == "memory-keys.jsonl" {
                        f["sha256"] = json!(new_sha);
                    }
                    let txt = std::fs::read_to_string(pg_wrapped_tamper.join(&name)).unwrap();
                    for line in txt.lines() {
                        all_items.push(umbel_store::archive::ArchiveItem::from_json(line).unwrap());
                    }
                }
                all_items.sort_by_key(umbel_store::archive::ArchiveItem::sort_key);
                let mut hasher = umbel_store::archive::ArchiveDigestHasher::new();
                for item in &all_items {
                    hasher.push(item).unwrap();
                }
                man["digest"] = json!(hasher.finish().as_str());
                std::fs::write(&manifest_path, serde_json::to_vec_pretty(&man).unwrap()).unwrap();
            }
            let (wt_out, wt_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/from-pg-wrapped-tamper",
                ],
            );
            assert_no_secrets_leaked(&wt_out, &all_secrets);
            assert!(!wt_out.status.success());
            assert_eq!(wt_json["error"]["code"], json!("STORE_RESTORE_INVALID"));
            assert_eq!(
                wt_json["error"]["details"]["file"],
                json!("memory-keys.jsonl"),
                "wrapped-key unwrap auth failure must name memory-keys.jsonl: {wt_json}"
            );

            // A damaged copy of the sealed parts on a later version item, with every digest valid,
            // is refused whichever backend the archive is restored into, and nothing is written
            // (#5424). Both targets then take the intact archive (here and in step 6).
            let ws_emb_from_pg = support::workspace(EMBEDDED_CLI_TOML);
            let pg_ws_arg = ws_pg_cli.path().display().to_string();
            for part in ["body", "recordMirror"] {
                let name = format!("backups/from-pg-later-{part}");
                for ws in [ws_pg_cli.path(), ws_emb_from_pg.path()] {
                    copy_dir_recursive(&pg_archive, &ws.join(&name));
                    damage_last_memory_copy(&ws.join(&name), &id_pg_versions, part);
                }
                let path_arg = format!("path={name}");
                for (ws, keys) in [
                    (ws_pg_cli.path(), None),
                    (ws_emb_from_pg.path(), Some(&pg_ws_arg)),
                ] {
                    let mut args = vec!["call", "store-restore", path_arg.as_str()];
                    if let Some(keys) = keys {
                        args.extend(["--keys", keys.as_str()]);
                    }
                    let (out, res) = run_umbel_json(ws, &args);
                    assert_no_secrets_leaked(&out, &all_secrets);
                    assert!(!out.status.success(), "{part}: {res}");
                    assert_eq!(res["error"]["code"], json!("STORE_RESTORE_INVALID"));
                    assert_eq!(
                        res["error"]["details"]["file"],
                        json!("memory.jsonl"),
                        "{part}: {res}"
                    );
                }
            }
            assert!(
                !ws_emb_from_pg
                    .path()
                    .join("state/spaces/main/store/store.sqlite3")
                    .exists(),
                "a refused restore must not create store.sqlite3"
            );

            // Genuine PG -> PG restore into freshly re-initialized space (brand-new `store_id`,
            // same keyring): first verify rewrap when epoch 2 is not yet live on target, then
            // re-init with live epochs [1, 2] and verify verbatim `archiveDigest` preservation.
            let (p2p_rewrap_out, p2p_rewrap_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-restore", "path=backups/from-pg"],
            );
            assert_no_secrets_leaked(&p2p_rewrap_out, &all_secrets);
            assert!(
                p2p_rewrap_out.status.success() && p2p_rewrap_json["success"] == json!(true),
                "PG -> PG rewrap restore failed: {p2p_rewrap_json}"
            );
            assert_eq!(p2p_rewrap_json["data"]["memoryKeys"], json!("rewrapped"));
            // Rewrapped PG->PG restore must report the actual post-restore archiveDigest, not the
            // source manifest's digest (#64/#73).
            let (rw_bak_out, rw_bak_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-backup", "path=backups/after-rewrap"],
            );
            assert!(
                rw_bak_out.status.success() && rw_bak_json["success"] == json!(true),
                "post-rewrap backup failed: {rw_bak_json}"
            );
            assert_ne!(
                p2p_rewrap_json["data"]["archiveDigest"], pg_manifest["digest"],
                "rewrapped PG->PG archiveDigest must differ from source manifest digest"
            );
            assert_eq!(
                p2p_rewrap_json["data"]["archiveDigest"], rw_bak_json["data"]["digest"],
                "rewrapped PG->PG archiveDigest must match a fresh store-backup digest"
            );

            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            {
                let ka = pg_key_admin(&content, Arc::clone(&keyring), "main");
                // Activate the keyring's existing epoch 2 (`begin_epoch_now` uses `FreshNext` and
                // refuses to reuse a pre-existing materialized epoch key).
                let ep = ka
                    .begin_epoch_scheduled()
                    .expect("add existing epoch 2 to live_epochs");
                assert_eq!(ep, 2);
            }
            let (p2p_out, p2p_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-restore", "path=backups/from-pg"],
            );
            assert_no_secrets_leaked(&p2p_out, &all_secrets);
            assert!(
                p2p_out.status.success() && p2p_json["success"] == json!(true),
                "PG -> PG restore failed: {p2p_json}"
            );
            assert_eq!(p2p_json["data"]["sourceKind"], json!("postgres"));
            assert_eq!(p2p_json["data"]["targetKind"], json!("postgres"));
            assert_eq!(p2p_json["data"]["memoryKeys"], json!("present"));
            assert_eq!(
                p2p_json["data"]["archiveDigest"], pg_manifest["digest"],
                "PG->PG restore on same keyring after re-init must preserve archiveDigest verbatim"
            );
            assert_eq!(p2p_json["data"]["healthy"], json!(true));
            let pg_content_digest = p2p_json["data"]["contentDigest"]
                .as_str()
                .unwrap()
                .to_owned();
            assert!(pg_content_digest.starts_with("sha256:"));

            rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                verify_seeded_reads(&host, "main", &id1, &id2, &id3).await;
                for (id, expected) in [
                    (&id_pg_e1, "Native PG AD v2 record sealed under epoch 1."),
                    (&id_pg_e2, "Native PG AD v2 record sealed under epoch 2."),
                ] {
                    let r = call(
                        &host,
                        human("ada"),
                        "mem-read",
                        json!({ "space": "main", "args": { "op": "show", "id": id } }),
                    )
                    .await;
                    assert!(r.success, "PG->PG read {id} failed: {r:?}");
                    assert_eq!(r.data.unwrap()["result"]["text"], json!(expected));
                }
            });

            // 6. Direction 3: PostgreSQL -> Embedded (`--keys <ws_pg_cli>`, AD v2 -> AD v1 re-seal!).
            copy_dir_recursive(&pg_archive, &ws_emb_from_pg.path().join("backups/from-pg"));

            // Omitting `--keys` when no `[keyring]` is configured must refuse with
            // `MEMORY_KEYS_MISSING` (D251) rather than creating a permanently unreadable store.
            let (no_kr_out, no_kr_json) = run_umbel_json(
                ws_emb_from_pg.path(),
                &["call", "store-restore", "path=backups/from-pg"],
            );
            assert_no_secrets_leaked(&no_kr_out, &all_secrets);
            assert!(!no_kr_out.status.success());
            assert_eq!(
                no_kr_json["error"]["code"],
                json!("MEMORY_KEYS_MISSING"),
                "PG->Embedded without keyring or --keys must fail: {no_kr_json}"
            );
            assert!(
                !ws_emb_from_pg
                    .path()
                    .join("state/spaces/main/store/store.sqlite3")
                    .exists(),
                "refused PG->Embedded without keyring must not create store.sqlite3"
            );

            let (p2e_out, p2e_json) = run_umbel_json(
                ws_emb_from_pg.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/from-pg",
                    "--keys",
                    &pg_ws_arg,
                ],
            );
            assert_no_secrets_leaked(&p2e_out, &all_secrets);
            assert!(
                p2e_out.status.success() && p2e_json["success"] == json!(true),
                "PG -> Embedded restore failed: {p2e_json}"
            );
            assert_eq!(p2e_json["data"]["sourceKind"], json!("postgres"));
            assert_eq!(p2e_json["data"]["targetKind"], json!("embedded"));
            assert_eq!(p2e_json["data"]["memoryKeys"], json!("rewrapped"));
            assert_eq!(p2e_json["data"]["healthy"], json!(true));
            // Cross-backend `contentDigest` MUST match PostgreSQL's `contentDigest`!
            assert_eq!(
                p2e_json["data"]["contentDigest"],
                json!(pg_content_digest),
                "cross-backend PG -> Embedded contentDigest must match PG -> PG"
            );
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let kf = ws_emb_from_pg
                    .path()
                    .join("state/spaces/main/store/memory.keys");
                assert_eq!(
                    std::fs::metadata(&kf).unwrap().permissions().mode() & 0o777,
                    0o600,
                    "rewrapped embedded memory.keys must be mode 0600"
                );
            }

            with_embedded_toml(ws_emb_from_pg.path(), &combined_embedded_toml());
            rt.block_on(async {
                let host = seal_combined(ws_emb_from_pg.path(), None);
                verify_seeded_reads(&host, "main", &id1, &id2, &id3).await;
                for (id, expected) in [
                    (&id_pg_e1, "Native PG AD v2 record sealed under epoch 1."),
                    (&id_pg_e2, "Native PG AD v2 record sealed under epoch 2."),
                ] {
                    let r = call(
                        &host,
                        human("ada"),
                        "mem-read",
                        json!({ "space": "main", "args": { "op": "show", "id": id } }),
                    )
                    .await;
                    assert!(r.success, "PG->Embedded read {id} failed: {r:?}");
                    assert_eq!(r.data.unwrap()["result"]["text"], json!(expected));
                }
            });

            // 7. Direction 4: Embedded -> Embedded round trip keeps the exact same `contentDigest`.
            with_embedded_toml(ws_emb_from_pg.path(), EMBEDDED_CLI_TOML);
            let (e2_bak_out, e2_bak_json) = run_umbel_json(
                ws_emb_from_pg.path(),
                &["call", "store-backup", "path=backups/from-emb2"],
            );
            assert_no_secrets_leaked(&e2_bak_out, &all_secrets);
            assert!(e2_bak_out.status.success() && e2_bak_json["success"] == json!(true));

            let ws_emb_final = support::workspace(EMBEDDED_CLI_TOML);
            copy_dir_recursive(
                &ws_emb_from_pg.path().join("backups/from-emb2"),
                &ws_emb_final.path().join("backups/from-emb2"),
            );
            let emb2_keyfile = ws_emb_from_pg
                .path()
                .join("state/spaces/main/store/memory.keys")
                .display()
                .to_string();
            let (e2e_out, e2e_json) = run_umbel_json(
                ws_emb_final.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/from-emb2",
                    "--keys",
                    &emb2_keyfile,
                ],
            );
            assert_no_secrets_leaked(&e2e_out, &all_secrets);
            assert!(
                e2e_out.status.success() && e2e_json["success"] == json!(true),
                "{e2e_json}"
            );
            assert_eq!(e2e_json["data"]["contentDigest"], json!(pg_content_digest));

            // 8. Destroyed epoch (`KEYRING_EPOCH_MISSING`):
            //    Re-init empty PG space, advance to epoch 2, destroy epoch 1 via `KeyAdmin`, and
            //    restore `backups/from-pg` -> refused with `KEYRING_EPOCH_MISSING` (D251).
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            {
                use umbel_store::KeyAdmin;
                let key_admin = pg_key_admin(&content, Arc::clone(&keyring), "main");
                // Activate the keyring's existing epoch 2 (`begin_epoch_now` uses `FreshNext` and
                // refuses to reuse a pre-existing materialized epoch key).
                let ep = key_admin
                    .begin_epoch_scheduled()
                    .expect("advance empty space to existing epoch 2");
                assert_eq!(ep, 2);
                let _ = key_admin
                    .rotate_step(1000)
                    .expect("rotate empty space to epoch 2");
                key_admin
                    .destroy_epoch(1)
                    .expect("destroy epoch 1 via KeyAdmin");
            }

            // Fail closed (D251): every epoch 1 record's key is gone, so the restore is refused
            // whole with `KEYRING_EPOCH_MISSING` naming the epoch, and writes nothing: running it
            // again meets the same refusal, not the non-empty target's.
            for attempt in ["first", "second"] {
                let (de_out, de_json) = run_umbel_json(
                    ws_pg_cli.path(),
                    &["call", "store-restore", "path=backups/from-pg"],
                );
                assert_no_secrets_leaked(&de_out, &all_secrets);
                assert!(
                    !de_out.status.success()
                        && de_json["error"]["code"] == json!("KEYRING_EPOCH_MISSING"),
                    "{attempt} restore with destroyed epoch 1 must be refused: {de_json}"
                );
                assert_eq!(
                    de_json["error"]["details"]["epochs"],
                    json!([1]),
                    "{de_json}"
                );
                assert!(
                    de_json["error"]["suggestion"]
                        .as_str()
                        .is_some_and(|s| s.contains("keys=")),
                    "{de_json}"
                );
            }

            // The same refusal on PG -> Embedded, writing nothing there either.
            let ws_emb_partial = support::workspace(EMBEDDED_CLI_TOML);
            copy_dir_recursive(&pg_archive, &ws_emb_partial.path().join("backups/from-pg"));
            for attempt in ["first", "second"] {
                let (dep_out, dep_json) = run_umbel_json(
                    ws_emb_partial.path(),
                    &[
                        "call",
                        "store-restore",
                        "path=backups/from-pg",
                        "--keys",
                        &pg_ws_arg,
                    ],
                );
                assert_no_secrets_leaked(&dep_out, &all_secrets);
                assert!(
                    !dep_out.status.success()
                        && dep_json["error"]["code"] == json!("KEYRING_EPOCH_MISSING"),
                    "{attempt} PG->Embedded restore with destroyed epoch 1 must be refused: {dep_json}"
                );
                assert_eq!(
                    dep_json["error"]["details"]["epochs"],
                    json!([1]),
                    "{dep_json}"
                );
            }
            assert!(
                !ws_emb_partial
                    .path()
                    .join("state/spaces/main/store/memory.sqlite3")
                    .exists(),
                "a refused restore leaves no memory database"
            );
        },
    );
}
