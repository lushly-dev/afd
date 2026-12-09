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

const EMBEDDED_CLI_TOML: &str = "config_version = 9\ndefault_space = \"main\"\n\n[spaces.main]\n";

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

            // 2. Production pending-row binding (`store-restore --keys` on PG space with pending
            //    rows; deferred from step 4e to step 6): restore embedded archive into PG WITHOUT
            //    `--keys` -> warning `MEMORY_KEYS_MISSING`, 2 pending records; then bind via
            //    production CLI `store-restore path=backups/from-emb --keys <memory.keys>`!
            let (no_keys_out, no_keys_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-restore", "path=backups/from-emb"],
            );
            assert_no_secrets_leaked(&no_keys_out, &all_secrets);
            assert!(
                no_keys_out.status.success() && no_keys_json["success"] == json!(true),
                "restore without --keys should succeed with warning: {no_keys_json}"
            );
            assert_eq!(no_keys_json["data"]["memoryKeys"], json!("missing"));
            assert_eq!(no_keys_json["data"]["unreadableMemory"], json!(2));
            assert!(
                no_keys_json["warnings"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|w| w["code"] == json!("MEMORY_KEYS_MISSING")),
                "expected MEMORY_KEYS_MISSING warning: {no_keys_json}"
            );

            let keyring = open_pg_keyring(&keyring_cluster, &hsm);
            // Mutate graph state between keyless import and pending bind without advancing
            // document or memory heads (e.g. `PgGraphStore::apply`/`clear`): valid keys must
            // still bind cleanly instead of failing a whole-space content_digest check (#80).
            {
                use umbel_store::{DocGraph, GraphBatch, GraphStore, Node};
                let schema = space_schema_name(&keyring, "main");
                let ctx = umbel_store_postgres::space::PgSpaceContext::new(
                    runtime_pool(&content),
                    Arc::clone(&keyring),
                    "pg",
                    "main",
                    schema,
                    24,
                );
                let pg_graph = umbel_store_postgres::PgGraphStore::new(ctx);
                pg_graph
                    .apply(
                        GraphBatch {
                            entries: vec![(
                                "notes/alpha".to_owned(),
                                Some(DocGraph {
                                    nodes: vec![Node {
                                        id: "tag:post-import".to_owned(),
                                        kind: "tag".to_owned(),
                                        label: "post-import".to_owned(),
                                    }],
                                    edges: Vec::new(),
                                }),
                            )],
                        },
                        2,
                    )
                    .expect("apply graph between keyless import and pending bind");
            }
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
                "production store-restore --keys pending bind failed: {bind_json}"
            );
            assert_eq!(bind_json["data"]["keysBound"], json!(2));
            assert_eq!(bind_json["data"]["memoryKeys"], json!("rewrapped"));
            assert_eq!(bind_json["data"]["unreadableMemory"], json!(0));
            // D250 / #4749: binding pending AD v1 records must reseal both `memory_records` and
            // `memory_versions` to native AD v2.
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
                    .expect("query bound memory_records aad_version");
                assert_eq!(
                    rec_aad.trim(),
                    "2",
                    "pending-key bind must reseal memory_records to AD v2 (#4749), got: {rec_aad}"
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
                    .expect("query bound memory_versions aad_version");
                assert_eq!(
                    ver_aad.trim(),
                    "2",
                    "pending-key bind must reseal memory_versions to AD v2 (#4749), got: {ver_aad}"
                );
            }
            rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                verify_seeded_reads(&host, "main", &id1, &id2, &id3).await;
            });

            // 2a. Clean keyless restore followed by binding restore (without intervening graph
            //     mutation) must keep `contentDigest` unchanged while resealing to AD v2 (#4749).
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            let (clean_nk_out, clean_nk_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-restore", "path=backups/from-emb"],
            );
            assert_no_secrets_leaked(&clean_nk_out, &all_secrets);
            assert!(
                clean_nk_out.status.success() && clean_nk_json["success"] == json!(true),
                "clean keyless restore failed: {clean_nk_json}"
            );
            assert!(
                clean_nk_json["data"]["contentDigest"].is_null(),
                "keyless restore with unreadable memory omits contentDigest: {clean_nk_json}"
            );
            let (clean_bind_out, clean_bind_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/from-emb",
                    "--keys",
                    &keyfile_arg,
                ],
            );
            assert_no_secrets_leaked(&clean_bind_out, &all_secrets);
            assert!(
                clean_bind_out.status.success() && clean_bind_json["success"] == json!(true),
                "clean pending bind failed: {clean_bind_json}"
            );
            let clean_bind_digest = clean_bind_json["data"]["contentDigest"]
                .as_str()
                .expect("post-bind contentDigest")
                .to_owned();
            assert!(clean_bind_digest.starts_with("sha256:"));
            let (chk_out, chk_json) =
                run_umbel_json(ws_pg_cli.path(), &["call", "store-check", "space=main"]);
            assert_no_secrets_leaked(&chk_out, &all_secrets);
            assert!(
                chk_out.status.success() && chk_json["success"] == json!(true),
                "store-check after AD v2 pending bind failed: {chk_json}"
            );

            // 2b. Mixed `Keyfile` (pending embedded) + `Wrapped` (native PG) archive round trip:
            //     restore embedded archive without `--keys`, write a native PG record alongside
            //     the pending rows, back up from PG (producing both `keyfile` and `wrapped`
            //     descriptors in `memory-keys.jsonl`), and restore into an empty PG space!
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            let (mk_nk_out, mk_nk_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-restore", "path=backups/from-emb"],
            );
            assert!(mk_nk_out.status.success() && mk_nk_json["success"] == json!(true));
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
            // must be refused clearly naming `memory-keys.jsonl`.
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
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            let (mixed_res_out, mixed_res_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-restore", "path=backups/mixed-pg"],
            );
            assert!(
                mixed_res_out.status.success() && mixed_res_json["success"] == json!(true),
                "mixed Keyfile+Wrapped PG restore must succeed: {mixed_res_json}"
            );
            assert_eq!(mixed_res_json["data"]["unreadableMemory"], json!(2));
            rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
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
                assert_eq!(pm_json["data"]["unreadableMemory"], json!(0));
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
            //     into PG with the post-forget keyfile must erase the forgotten record (0 pending
            //     rows, never bindable!).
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
            let d83_pre_forget_keys = ws_d83.path().join("pre-forget-memory.keys");
            std::fs::copy(
                ws_d83.path().join("state/spaces/main/store/memory.keys"),
                &d83_pre_forget_keys,
            )
            .unwrap();
            let d83_pre_forget_keys_arg = d83_pre_forget_keys.display().to_string();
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
            assert_eq!(d83_res_json["data"]["unreadableMemory"], json!(0));
            assert_eq!(d83_res_json["data"]["memoryKeys"], json!("rewrapped"));
            // Re-running store-restore with keys must be refused (0 pending rows left to bind).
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
                "D83 forgotten record must be erased (not left pending/bindable): {d83_rebind_json}"
            );

            // 2d. Pending-bind archive-digest guard + post-forget D83 erasure during pending bind
            //     (including a marker-only keyfile with 0 live keys):
            wipe_and_reinit_pg_space(&content, &keyring, ws_pg_cli.path(), &base_secrets, "main");
            let (p_nk_out, p_nk_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-restore", "path=backups/pre-forget"],
            );
            assert!(p_nk_out.status.success() && p_nk_json["success"] == json!(true));
            assert_eq!(p_nk_json["data"]["unreadableMemory"], json!(2));

            // Wrong archive sharing identical heads (documents=2, memory=4) must be refused by
            // the `_pendingArchiveDigest` guard specifically!
            let (wrong_arch_out, wrong_arch_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/from-emb",
                    "--keys",
                    &keyfile_arg,
                ],
            );
            assert!(
                !wrong_arch_out.status.success()
                    && wrong_arch_json["error"]["code"] == json!("STORE_RESTORE_INVALID")
                    && wrong_arch_json["error"]["message"]
                        .as_str()
                        .is_some_and(|m| m.contains("do not match this archive's digest")),
                "pending-bind against a different archive with matching heads must be refused by _pendingArchiveDigest: {wrong_arch_json}"
            );

            // An ordinary `mem-remember` write advancing `memory_rev` past `manifest.heads.memory`
            // must NOT lock out pending-row binding for the existing pending rows!
            let id_intervening = rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                let m = call(
                    &host,
                    human("ada"),
                    "mem-remember",
                    json!({
                        "space": "main",
                        "args": {
                            "n": 77,
                            "subject": "intervening-write",
                            "text": "Written after keyless import before pending bind.",
                            "tags": ["intervening"]
                        }
                    }),
                )
                .await;
                assert!(m.success, "intervening mem-remember failed: {m:?}");
                m.data.unwrap()["ids"][0].as_str().unwrap().to_owned()
            });

            // Bind with post-forget keyfile: `d83_keep` is bound and `d83_forget` is erased!
            let (pb_d83_out, pb_d83_json) = run_umbel_json(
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
                pb_d83_out.status.success() && pb_d83_json["success"] == json!(true),
                "post-forget pending bind failed: {pb_d83_json}"
            );
            assert_eq!(pb_d83_json["data"]["keysBound"], json!(1));
            assert_eq!(pb_d83_json["data"]["keysErased"], json!(1));
            assert_eq!(pb_d83_json["data"]["unreadableMemory"], json!(0));
            // Verify the intervening record written before the bind stays readable (#76).
            rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                let iv = call(
                    &host,
                    human("ada"),
                    "mem-read",
                    json!({ "space": "main", "args": { "op": "show", "id": id_intervening } }),
                )
                .await;
                assert!(
                    iv.success,
                    "intervening record must stay readable after bind: {iv:?}"
                );
                assert_eq!(
                    iv.data.unwrap()["result"]["text"],
                    json!("Written after keyless import before pending bind.")
                );
            });
            // Pre-forget keyfile afterwards cannot revive `d83_forget`.
            let (revive_out, revive_json) = run_umbel_json(
                ws_pg_cli.path(),
                &[
                    "call",
                    "store-restore",
                    "path=backups/pre-forget",
                    "--keys",
                    &d83_pre_forget_keys_arg,
                ],
            );
            assert!(
                !revive_out.status.success()
                    && revive_json["error"]["code"] == json!("STORE_RESTORE_INVALID"),
                "pre-forget keyfile must not revive a D83-erased pending record: {revive_json}"
            );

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
            let (mo_nk_out, mo_nk_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-restore", "path=backups/pre-forget"],
            );
            assert!(mo_nk_out.status.success() && mo_nk_json["success"] == json!(true));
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
                "marker-only keyfile pending bind must succeed: {mo_bind_json}"
            );
            assert_eq!(mo_bind_json["data"]["keysBound"], json!(0));
            assert_eq!(mo_bind_json["data"]["keysErased"], json!(2));
            assert_eq!(mo_bind_json["data"]["unreadableMemory"], json!(0));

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
            assert_eq!(e2p_json["data"]["unreadableMemory"], json!(0));
            assert_eq!(e2p_json["data"]["healthy"], json!(true));
            let e2p_digest = e2p_json["data"]["contentDigest"]
                .as_str()
                .unwrap()
                .to_owned();
            assert!(e2p_digest.starts_with("sha256:"));
            assert_eq!(
                clean_bind_digest, e2p_digest,
                "pending-key bind reseal to AD v2 must preserve contentDigest (#4749)"
            );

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
            assert_eq!(p2p_rewrap_json["data"]["unreadableMemory"], json!(0));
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
            assert_eq!(p2p_json["data"]["unreadableMemory"], json!(0));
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
            let ws_emb_from_pg = support::workspace(EMBEDDED_CLI_TOML);
            copy_dir_recursive(&pg_archive, &ws_emb_from_pg.path().join("backups/from-pg"));

            // Omitting `--keys` when no `[keyring]` is configured must refuse with
            // `STORE_RESTORE_INVALID` rather than creating an permanently unreadable store.
            let (no_kr_out, no_kr_json) = run_umbel_json(
                ws_emb_from_pg.path(),
                &["call", "store-restore", "path=backups/from-pg"],
            );
            assert_no_secrets_leaked(&no_kr_out, &all_secrets);
            assert!(!no_kr_out.status.success());
            assert_eq!(
                no_kr_json["error"]["code"],
                json!("STORE_RESTORE_INVALID"),
                "PG->Embedded without keyring or --keys must fail: {no_kr_json}"
            );
            assert!(
                !ws_emb_from_pg
                    .path()
                    .join("state/spaces/main/store/store.sqlite3")
                    .exists(),
                "refused PG->Embedded without keyring must not create store.sqlite3"
            );

            let pg_ws_arg = ws_pg_cli.path().display().to_string();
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
            assert_eq!(p2e_json["data"]["unreadableMemory"], json!(0));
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
            //    restore `backups/from-pg` -> succeeds with warning `KEYRING_EPOCH_MISSING`,
            //    `missingEpochs: [1]`, epoch 2 record readable, epoch 1 records unreadable!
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

            let (de_out, de_json) = run_umbel_json(
                ws_pg_cli.path(),
                &["call", "store-restore", "path=backups/from-pg"],
            );
            assert_no_secrets_leaked(&de_out, &all_secrets);
            assert!(
                de_out.status.success() && de_json["success"] == json!(true),
                "restore with destroyed epoch 1 must succeed with warning: {de_json}"
            );
            assert_eq!(de_json["data"]["missingEpochs"], json!([1]));
            assert_eq!(de_json["data"]["unreadableMemory"], json!(3));
            assert!(
                de_json["warnings"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|w| w["code"] == json!("KEYRING_EPOCH_MISSING")),
                "expected KEYRING_EPOCH_MISSING warning: {de_json}"
            );

            // Epoch 2 record reads cleanly; epoch 1 records remain unreadable!
            rt.block_on(async {
                let host = seal_combined(ws_pg_probe.path(), None);
                let ok_e2 = call(
                    &host,
                    human("ada"),
                    "mem-read",
                    json!({ "space": "main", "args": { "op": "show", "id": id_pg_e2 } }),
                )
                .await;
                assert!(
                    ok_e2.success,
                    "epoch 2 record must remain readable: {ok_e2:?}"
                );
                assert_eq!(
                    ok_e2.data.unwrap()["result"]["text"],
                    json!("Native PG AD v2 record sealed under epoch 2.")
                );

                let unreadable_e1 = call(
                    &host,
                    human("ada"),
                    "mem-read",
                    json!({ "space": "main", "args": { "op": "show", "id": id_pg_e1 } }),
                )
                .await;
                assert!(
                    !unreadable_e1.success
                        || unreadable_e1
                            .data
                            .as_ref()
                            .is_some_and(|d| d["result"].is_null()),
                    "destroyed epoch 1 record must be unreadable: {unreadable_e1:?}"
                );
            });

            // Destroyed epoch on PG -> Embedded also succeeds with KEYRING_EPOCH_MISSING and
            // preserves the live epoch 2 record.
            let ws_emb_partial = support::workspace(EMBEDDED_CLI_TOML);
            copy_dir_recursive(&pg_archive, &ws_emb_partial.path().join("backups/from-pg"));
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
                dep_out.status.success() && dep_json["success"] == json!(true),
                "PG->Embedded restore with destroyed epoch 1 must succeed with warning: {dep_json}"
            );
            assert_eq!(dep_json["data"]["missingEpochs"], json!([1]));
            assert_eq!(dep_json["data"]["unreadableMemory"], json!(3));
            assert!(
                dep_json["warnings"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|w| w["code"] == json!("KEYRING_EPOCH_MISSING")),
                "expected KEYRING_EPOCH_MISSING warning: {dep_json}"
            );
            with_embedded_toml(ws_emb_partial.path(), &combined_embedded_toml());
            rt.block_on(async {
                let host = seal_combined(ws_emb_partial.path(), None);
                let ok_e2 = call(
                    &host,
                    human("ada"),
                    "mem-read",
                    json!({ "space": "main", "args": { "op": "show", "id": id_pg_e2 } }),
                )
                .await;
                assert!(
                    ok_e2.success,
                    "PG->Embedded epoch 2 record must remain readable: {ok_e2:?}"
                );
                assert_eq!(
                    ok_e2.data.unwrap()["result"]["text"],
                    json!("Native PG AD v2 record sealed under epoch 2.")
                );
            });
        },
    );
}
