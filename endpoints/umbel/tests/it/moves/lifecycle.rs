//! End-to-end lifecycle tests for space moves (`embedded -> pg1 -> pg2 -> embedded -> pg1`),
//! freeze enforcement (`SPACE_MOVING`), byte-identical reads/events/cursors, keys-first source
//! retirement, revert refusal (`SPACE_MOVED`), tampered MAC detection (`STORE_CORRUPT`),
//! `store-move-abort`, `max_freeze_minutes` auto-abort, exposure boundaries, and secret hygiene.

use afd::CommandInterface;
use serde_json::{Value, json};
use umbel_testkit_pg::PgCluster;

use super::*;
use crate::backends_pg::{
    assert_no_secrets_leaked, collect_secrets, run_with_isolated_softhsm, write_workspace,
};

#[test]
fn embedded_to_pg_pg_to_pg_back_to_embedded_revert_and_tamper() {
    run_with_isolated_softhsm(
        "moves::lifecycle::embedded_to_pg_pg_to_pg_back_to_embedded_revert_and_tamper",
        |hsm| {
            let pg1 = PgCluster::start().expect("start pg1");
            let pg2 = PgCluster::start().expect("start pg2");
            let kr = PgCluster::start().expect("start keyring cluster");
            let mut secrets = collect_secrets(&pg1, Some(&kr), Some(&hsm));
            secrets.push(pg2.runtime().password());
            secrets.push(pg2.admin().password());

            let ws = write_workspace("");
            let base_cli = |main_backend: &'static str| MoveTomlOpts {
                main_backend,
                pg1: &pg1,
                pg1_port_override: None,
                pg2: Some(&pg2),
                pg_keyring: Some((&kr, &hsm)),
                max_freeze_minutes: 60,
                include_probes: false,
            };
            let base_probes = |main_backend: &'static str| MoveTomlOpts {
                main_backend,
                pg1: &pg1,
                pg1_port_override: None,
                pg2: Some(&pg2),
                pg_keyring: Some((&kr, &hsm)),
                max_freeze_minutes: 60,
                include_probes: true,
            };

            // 1. Initialize keyring and certify both pg1 and pg2.
            init_and_certify_backends(ws.path(), &base_cli("embedded"), &["pg1", "pg2"], &secrets);

            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");

            // 2. Seed rich space `main` AND unaffected embedded space `local` on embedded,
            //    capturing byte-for-byte baselines for both.
            write_toml(ws.path(), &render_move_toml(&base_probes("embedded")));
            let (ids, baseline, local_ids, local_baseline) = rt.block_on(async {
                let host = seal_probes_at(ws.path(), T0);

                // Exposure check: non-operator / MCP caller gets COMMAND_NOT_EXPOSED.
                for (cmd, input) in [
                    ("store-move", json!({ "space": "main", "to": "pg1" })),
                    ("store-move-abort", json!({ "space": "main" })),
                ] {
                    let mcp_res = call_as(
                        &host,
                        human("ada"),
                        Some(CommandInterface::Mcp),
                        cmd,
                        input.clone(),
                    )
                    .await;
                    assert!(!mcp_res.success, "{cmd} must fail on MCP");
                    assert_eq!(
                        mcp_res.error.as_ref().unwrap().code,
                        afd::error_codes::COMMAND_NOT_EXPOSED
                    );
                    let lib_res = call_as(&host, human("ada"), None, cmd, input).await;
                    assert!(!lib_res.success, "{cmd} must fail for non-operator");
                    assert_eq!(
                        lib_res.error.as_ref().unwrap().code,
                        afd::error_codes::COMMAND_NOT_EXPOSED
                    );
                }

                let ids = seed_rich_space(&host, "main").await;
                let snap = snapshot_space_answers(&host, "main", &ids).await;
                let local_ids = seed_rich_space(&host, "local").await;
                let local_snap = snapshot_space_answers(&host, "local", &local_ids).await;
                (ids, snap, local_ids, local_snap)
            });

            // Capture raw host-state bytes (`events.jsonl` & `cursors/*`), pre-move host-owned
            // root inventory, and real on-disk embedded secret bytes (`memory.keys`) BEFORE moving
            // as a positive control.
            let raw_host_state_before = snapshot_host_state_bytes(ws.path(), "main");
            let pre_move_host_entries = snapshot_host_root_entries(ws.path(), "main");
            let secret_sample = capture_embedded_on_disk_secret_sample(ws.path(), "main");

            // 3. Run `umbel store move main --to pg1` via real CLI binary (verifying flag syntax & secret hygiene).
            write_toml(ws.path(), &render_move_toml(&base_cli("embedded")));
            let (mv_out, mv_json) = run_umbel_json_at(
                ws.path(),
                &["store", "move", "main", "--to", "pg1"],
                Some(T0),
            );
            assert_no_secrets_leaked(&mv_out, &secrets);
            assert!(
                mv_out.status.success() && mv_json["success"] == json!(true),
                "store-move embedded->pg1 failed: {mv_json}"
            );
            assert_eq!(mv_json["data"]["state"], json!("verified"));
            assert_eq!(mv_json["data"]["from"]["backend"], json!("embedded"));
            assert_eq!(mv_json["data"]["to"]["backend"], json!("pg1"));
            assert!(
                mv_json["data"]["freezeMs"].is_u64(),
                "store-move must report freezeMs: {mv_json}"
            );
            let move_id_1 = mv_json["data"]["moveId"].as_str().unwrap().to_owned();

            // 4. During freeze (before switching `umbel.toml`): reads STILL WORK; writes & forgets
            //    fail with `SPACE_MOVING` (`retryable: true`).
            write_toml(ws.path(), &render_move_toml(&base_probes("embedded")));
            rt.block_on(async {
                let host = seal_probes_at(ws.path(), T0 + 1_000);
                let during_freeze = snapshot_space_answers(&host, "main", &ids).await;
                assert_eq!(
                    during_freeze, baseline,
                    "reads during freeze must remain byte-identical"
                );

                let doc_write = call(
                    &host,
                    agent("writer"),
                    "sp-write",
                    json!({
                        "space": "main",
                        "op": "doc-put",
                        "args": { "id": "notes/blocked", "text": "blocked", "access": ["space"] }
                    }),
                )
                .await;
                assert!(!doc_write.success, "doc write must fail during freeze");
                let err = doc_write.error.as_ref().unwrap();
                assert_eq!(err.code, "SPACE_MOVING");
                assert_eq!(err.retryable, Some(true));

                let mem_write = call(
                    &host,
                    human("ada"),
                    "mem-remember",
                    json!({
                        "space": "main",
                        "args": { "n": 99, "subject": "blocked", "text": "blocked" }
                    }),
                )
                .await;
                assert!(!mem_write.success, "mem write must fail during freeze");
                let merr = mem_write.error.as_ref().unwrap();
                assert_eq!(merr.code, "SPACE_MOVING");
                assert_eq!(merr.retryable, Some(true));

                let mem_forget = call(
                    &host,
                    human("ada"),
                    "mem-change",
                    json!({
                        "space": "main",
                        "args": { "op": "forget", "ids": [ids.mem_shared] }
                    }),
                )
                .await;
                assert!(!mem_forget.success, "forget must fail during freeze");
                assert_eq!(mem_forget.error.as_ref().unwrap().code, "SPACE_MOVING");
                assert_eq!(mem_forget.error.as_ref().unwrap().retryable, Some(true));

                // Unaffected embedded space `local` remains completely readable AND writable
                // while `main` is frozen.
                let local_during = snapshot_space_answers(&host, "local", &local_ids).await;
                assert_eq!(
                    local_during, local_baseline,
                    "unaffected `local` space reads must be undisturbed during `main` freeze"
                );
                let local_write = call(
                    &host,
                    agent("writer"),
                    "sp-write",
                    json!({
                        "space": "local",
                        "op": "doc-put",
                        "args": { "id": "notes/local-during-freeze", "text": "still writable", "access": ["space"] }
                    }),
                )
                .await;
                assert!(
                    local_write.success,
                    "unaffected `local` space must remain writable during `main` freeze: {local_write:?}"
                );
            });

            // 5. Switch by `umbel.toml` (`spaces.main.backend = "pg1"`): next open switches,
            //    retires embedded source keys-first, and serves byte-identical answers.
            write_toml(ws.path(), &render_move_toml(&base_probes("pg1")));
            rt.block_on(async {
                let host = seal_probes_at(ws.path(), T0 + 2_000);
                let after_pg1 = snapshot_space_answers(&host, "main", &ids).await;
                assert_eq!(
                    after_pg1, baseline,
                    "reads, events, and cursors after embedded->pg1 switch must be byte-identical"
                );
                // Confirm unaffected embedded `local` space still serves its own embedded data
                // and accepts writes after `main` switches to `pg1`.
                let local_doc = call(
                    &host,
                    human("ada"),
                    "sp-read",
                    json!({ "space": "local", "op": "doc-get", "args": { "id": "notes/local-during-freeze" } }),
                )
                .await;
                assert!(
                    local_doc.success,
                    "unaffected `local` space must stay readable after `main` moves to pg1: {local_doc:?}"
                );
                let local_w2 = call(
                    &host,
                    agent("writer"),
                    "sp-write",
                    json!({
                        "space": "local",
                        "op": "doc-put",
                        "args": { "id": "notes/local-after-pg1", "text": "still embedded", "access": ["space"] }
                    }),
                )
                .await;
                assert!(
                    local_w2.success,
                    "unaffected `local` space must stay writable after `main` moves to pg1: {local_w2:?}"
                );
            });

            // Verify embedded source holds ONLY `moved.json` (+ pre-move host-owned entries), raw
            // host-state bytes are identical, and ZERO captured memory.keys secret bytes or
            // plaintext canary bytes remain anywhere under `state/spaces/main`.
            assert_embedded_retired_only_mark(ws.path(), "main", "pg1", &pre_move_host_entries);
            assert_eq!(
                snapshot_host_state_bytes(ws.path(), "main"),
                raw_host_state_before,
                "events.jsonl and cursors/* raw file bytes must be identical after switch"
            );
            assert_bytes_absent_in_tree(&ws.path().join("state"), &secret_sample);
            assert_bytes_absent_in_tree(&ws.path().join("state"), MEMORY_CANARY.as_bytes());

            // Verify PG target stored native AD v2 memory rows (§4.9) and passes `store-check` & `spaces.moves`.
            let keyring = open_pg_keyring(&kr, &hsm);
            let schema_main = space_schema_name(&keyring, "main");
            let aad_versions = pg1
                .run_sql_socket(
                    pg1.superuser(),
                    pg1.database(),
                    &format!(
                        "SELECT DISTINCT aad_version FROM {}.memory_records;",
                        schema_main.as_str()
                    ),
                )
                .expect("query aad_version");
            assert_eq!(
                aad_versions.trim(),
                "2",
                "embedded->pg move must re-seal memory rows to native AD v2, got: {aad_versions}"
            );

            write_toml(ws.path(), &render_move_toml(&base_cli("pg1")));
            let (chk_out, chk_json) = run_umbel_json_at(
                ws.path(),
                &["call", "store-check", "space=main"],
                Some(T0 + 3_000),
            );
            assert_no_secrets_leaked(&chk_out, &secrets);
            assert!(
                chk_out.status.success() && chk_json["data"]["healthy"] == json!(true),
                "store-check on pg1 after move failed: {chk_json}"
            );
            let doc_check = doctor_moves_check(ws.path(), Some(T0 + 3_000));
            assert_eq!(
                doc_check["status"],
                json!("pass"),
                "spaces.moves: {doc_check}"
            );

            // 6. Revert refusal: pointing `umbel.toml` back to `embedded` fails with `SPACE_MOVED`.
            write_toml(ws.path(), &render_move_toml(&base_probes("embedded")));
            rt.block_on(async {
                // Non-operator gets SPACE_MOVED without operator details.
                let host = seal_probes_at(ws.path(), T0 + 4_000);
                let res = call(
                    &host,
                    human("ada"),
                    "sp-read",
                    json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
                )
                .await;
                assert!(!res.success, "reverted embedded must be refused");
                let err = res.error.as_ref().unwrap();
                assert_eq!(err.code, "SPACE_MOVED");
                assert!(
                    err.details.is_none(),
                    "non-operator must not see details: {err:?}"
                );

                // Operator CLI sees `details.to` and `details.move`.
                let cli_res =
                    cli_probes_at(ws.path(), &["call", "store-show", "space=main"], T0 + 4_000)
                        .await;
                assert_ne!(cli_res.code, 0);
                let j = cli_res.json();
                assert_eq!(j["error"]["code"], json!("SPACE_MOVED"));
                assert_eq!(j["error"]["details"]["to"], json!("pg1"));
                assert_eq!(j["error"]["details"]["move"], json!(move_id_1));
            });
            write_toml(ws.path(), &render_move_toml(&base_cli("embedded")));
            assert_eq!(
                doctor_moves_check(ws.path(), Some(T0 + 4_000))["status"],
                json!("fail"),
                "spaces.moves must fail on reverted config"
            );

            // 7. Move `pg1 -> pg2` (re-wrapping keys onto pg2's epoch before destroying pg1's epochs).
            let old_pg1_head = pg1
                .run_sql_socket(
                    pg1.superuser(),
                    pg1.database(),
                    &format!(
                        "SELECT store_id || '|' || current_epoch FROM {}.head WHERE id = 1;",
                        schema_main.as_str()
                    ),
                )
                .expect("query old pg1 head");
            let (old_pg1_store_id, old_pg1_ep_s) = old_pg1_head
                .trim()
                .split_once('|')
                .expect("parse old pg1 head");
            let old_pg1_store_id = old_pg1_store_id.to_owned();
            let old_pg1_epoch: u64 = old_pg1_ep_s.parse().expect("parse old pg1 epoch");
            assert!(pg_table_count(&pg1, &schema_main, "documents") > 0);
            assert!(pg_table_count(&pg1, &schema_main, "memory_records") > 0);
            assert!(pg_table_count(&pg1, &schema_main, "memory_keys") > 0);

            write_toml(ws.path(), &render_move_toml(&base_cli("pg1")));
            let (mv2_out, mv2_json) = run_umbel_json_at(
                ws.path(),
                &["store", "move", "main", "--to", "pg2"],
                Some(T0 + 5_000),
            );
            assert_no_secrets_leaked(&mv2_out, &secrets);
            assert!(
                mv2_out.status.success() && mv2_json["data"]["state"] == json!("verified"),
                "store-move pg1->pg2 failed: {mv2_json}"
            );

            write_toml(ws.path(), &render_move_toml(&base_probes("pg2")));
            rt.block_on(async {
                let host = seal_probes_at(ws.path(), T0 + 6_000);
                let after_pg2 = snapshot_space_answers(&host, "main", &ids).await;
                assert_eq!(
                    after_pg2, baseline,
                    "pg1->pg2 switch must remain byte-identical after pg1 epoch destruction"
                );
            });
            // Confirm pg1 is retired, all source rows are deleted, and its old epoch key is unavailable.
            assert_pg_retired_clean(&pg1, &keyring, "pg1", &schema_main, old_pg1_epoch);

            // 8. Move back `pg2 -> embedded` (re-provisioning the previously retired embedded dir).
            write_toml(ws.path(), &render_move_toml(&base_cli("pg2")));
            let (mv3_out, mv3_json) = run_umbel_json_at(
                ws.path(),
                &["store", "move", "main", "--to", "embedded"],
                Some(T0 + 7_000),
            );
            assert_no_secrets_leaked(&mv3_out, &secrets);
            assert!(
                mv3_out.status.success() && mv3_json["data"]["state"] == json!("verified"),
                "store-move pg2->embedded failed: {mv3_json}"
            );

            write_toml(ws.path(), &render_move_toml(&base_probes("embedded")));
            rt.block_on(async {
                let host = seal_probes_at(ws.path(), T0 + 8_000);
                let after_emb = snapshot_space_answers(&host, "main", &ids).await;
                assert_eq!(
                    after_emb, baseline,
                    "pg2->embedded move back must be byte-identical"
                );
            });
            // Under D240, `move.json` on the active switched embedded target holds `state: "switched"`
            // with the signed `moveRecord` (whose inner `state` is `"retired"` after pg2 retirement).
            let emb_mf: Value = serde_json::from_slice(
                &std::fs::read(ws.path().join("state/spaces/main/move.json"))
                    .expect("read embedded move.json"),
            )
            .expect("parse embedded move.json");
            assert_eq!(
                emb_mf["state"],
                json!("switched"),
                "active switched embedded target must hold switched move.json: {emb_mf}"
            );
            assert!(
                !ws.path().join("state/spaces/main/moved.json").exists(),
                "legacy moved.json must not exist under D240"
            );

            // Reverting to retired pg2 refuses with `SPACE_MOVED`.
            write_toml(ws.path(), &render_move_toml(&base_probes("pg2")));
            rt.block_on(async {
                let host = seal_probes_at(ws.path(), T0 + 9_000);
                let res = call(
                    &host,
                    human("ada"),
                    "sp-read",
                    json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
                )
                .await;
                assert!(!res.success);
                assert_eq!(res.error.as_ref().unwrap().code, "SPACE_MOVED");
            });

            // 9. Tampered `mac` on embedded `move.json` `moveRecord` returns `STORE_CORRUPT`.
            write_toml(ws.path(), &render_move_toml(&base_probes("embedded")));
            let move_json_path = ws.path().join("state/spaces/main/move.json");
            let orig_move_json = std::fs::read(&move_json_path).expect("read move.json");
            {
                let mut mf: Value =
                    serde_json::from_slice(&orig_move_json).expect("parse move.json");
                let raw = mf["moveRecord"].as_str().expect("moveRecord present");
                let mut val: Value = serde_json::from_str(raw).expect("parse moveRecord");
                val["mac"] = json!(format!("hmac-sha256:{}", "0".repeat(64)));
                mf["moveRecord"] = json!(val.to_string());
                std::fs::write(&move_json_path, serde_json::to_vec(&mf).unwrap())
                    .expect("write tampered move.json");
            }
            rt.block_on(async {
                let host = seal_probes_at(ws.path(), T0 + 10_000);
                let res = call(
                    &host,
                    human("ada"),
                    "sp-read",
                    json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
                )
                .await;
                assert!(!res.success, "tampered embedded move mac must fail");
                assert_eq!(res.error.as_ref().unwrap().code, "STORE_CORRUPT");
            });
            write_toml(ws.path(), &render_move_toml(&base_cli("embedded")));
            assert_eq!(
                doctor_moves_check(ws.path(), Some(T0 + 10_000))["status"],
                json!("fail")
            );

            // Restore embedded move.json, move `embedded -> pg1` (re-provisioning previously
            // retired pg1 with fresh epoch > 1!), and verify PG `umbel_meta.moves.mac` tamper -> `STORE_CORRUPT`.
            std::fs::write(&move_json_path, &orig_move_json).expect("restore move.json");
            let (mv4_out, mv4_json) = run_umbel_json_at(
                ws.path(),
                &["store", "move", "main", "--to", "pg1"],
                Some(T0 + 11_000),
            );
            assert_no_secrets_leaked(&mv4_out, &secrets);
            assert!(
                mv4_out.status.success() && mv4_json["data"]["state"] == json!("verified"),
                "re-moving embedded->pg1 onto previously retired PG schema failed: {mv4_json}"
            );
            let move_id_4 = mv4_json["data"]["moveId"].as_str().unwrap().to_owned();

            // Confirm pg1 allocated fresh store_id != old_pg1_store_id and fresh epoch > old_pg1_epoch.
            let new_pg1_head = pg1
                .run_sql_socket(
                    pg1.superuser(),
                    pg1.database(),
                    &format!(
                        "SELECT store_id || '|' || current_epoch FROM {}.head WHERE id = 1;",
                        schema_main.as_str()
                    ),
                )
                .expect("query new pg1 head");
            let (new_pg1_store_id, new_pg1_ep_s) = new_pg1_head
                .trim()
                .split_once('|')
                .expect("parse new pg1 head");
            let ep_num: u64 = new_pg1_ep_s.parse().expect("parse epoch");
            assert_ne!(
                new_pg1_store_id, old_pg1_store_id,
                "re-provisioned PG target must allocate a fresh store_id"
            );
            assert!(
                ep_num > old_pg1_epoch,
                "re-provisioned PG target must allocate fresh epoch > {old_pg1_epoch}, got {ep_num}"
            );

            // Tamper plain `state` column in `umbel_meta.moves` (leaving `mac` and `record_json`
            // intact) -> must fail closed with `STORE_CORRUPT`.
            pg1.run_sql_socket(
                pg1.superuser(),
                pg1.database(),
                &format!(
                    "UPDATE umbel_meta.moves SET state = 'switched' WHERE move_id = '{move_id_4}';"
                ),
            )
            .expect("tamper pg1 move state column");
            write_toml(ws.path(), &render_move_toml(&base_probes("pg1")));
            rt.block_on(async {
                let host = seal_probes_at(ws.path(), T0 + 11_500);
                let res = call(
                    &host,
                    human("ada"),
                    "sp-read",
                    json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
                )
                .await;
                assert!(!res.success, "tampered PG move state column must fail");
                assert_eq!(res.error.as_ref().unwrap().code, "STORE_CORRUPT");
            });
            pg1.run_sql_socket(
                pg1.superuser(),
                pg1.database(),
                &format!(
                    "UPDATE umbel_meta.moves SET state = 'verified' WHERE move_id = '{move_id_4}';"
                ),
            )
            .expect("restore pg1 move state column");

            // Tamper `space_lookup` in `umbel_meta.moves` so a lookup-only query would hide the
            // record -> durable `head.store_id` binding must still find it by PK and fail closed
            // with `STORE_CORRUPT` instead of serving an unverified target!
            let orig_sl_hex = pg1
                .run_sql_socket(
                    pg1.superuser(),
                    pg1.database(),
                    &format!(
                        "SELECT encode(space_lookup, 'hex') FROM umbel_meta.moves WHERE move_id = '{move_id_4}';"
                    ),
                )
                .expect("read orig space_lookup")
                .trim()
                .to_owned();
            pg1.run_sql_socket(
                pg1.superuser(),
                pg1.database(),
                &format!(
                    "UPDATE umbel_meta.moves SET space_lookup = decode('{}', 'hex') WHERE move_id = '{move_id_4}';",
                    "ff".repeat(32)
                ),
            )
            .expect("tamper pg1 space_lookup");
            rt.block_on(async {
                let host = seal_probes_at(ws.path(), T0 + 11_750);
                let res = call(
                    &host,
                    human("ada"),
                    "sp-read",
                    json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
                )
                .await;
                assert!(
                    !res.success,
                    "tampered space_lookup must NOT hide move record or serve target"
                );
                assert_eq!(res.error.as_ref().unwrap().code, "STORE_CORRUPT");
            });
            pg1.run_sql_socket(
                pg1.superuser(),
                pg1.database(),
                &format!(
                    "UPDATE umbel_meta.moves SET space_lookup = decode('{orig_sl_hex}', 'hex') WHERE move_id = '{move_id_4}';"
                ),
            )
            .expect("restore pg1 space_lookup");

            // Shared-mode deployment admission regression: a reachable `deployment.state` backend
            // with only `Space` certification (never certified with `CertificationScope::Full`) must
            // fail closed at `HostBuilder::seal()` rather than supplying the move clock and
            // freezing `main` on `pg1`.
            {
                let shared_ws = write_workspace("");
                let mut shared_toml = render_move_toml(&base_cli("pg1"));
                shared_toml.push_str("\n[deployment]\ninstances = \"shared\"\nstate = \"pg2\"\n");
                // Shared mode forbids embedded spaces; point `local` at `pg1` too so config loads
                // cleanly and admission reaches the `CertificationScope::Full` check on `pg2`.
                shared_toml = shared_toml.replace(
                    "title = \"Local embedded space\"",
                    "title = \"Local pg1 space\"\nbackend = \"pg1\"",
                );
                write_toml(shared_ws.path(), &shared_toml);
                let (shared_out, shared_json) = run_umbel_json_at(
                    shared_ws.path(),
                    &["store", "move", "main", "--to", "pg2"],
                    Some(T0 + 11_500),
                );
                assert_no_secrets_leaked(&shared_out, &secrets);
                assert!(
                    !shared_out.status.success() && shared_json["success"] == json!(false),
                    "shared-mode space move with Space-only deployment.state must fail admission: {shared_json}"
                );
                assert_ne!(
                    shared_json["error"]["code"],
                    json!("VALIDATION_ERROR"),
                    "shared-mode admission must reject before command handler validation: {shared_json}"
                );
                // Confirm `main` on `pg1` was NOT frozen by the rejected shared-mode attempt.
                write_toml(ws.path(), &render_move_toml(&base_probes("pg1")));
                rt.block_on(async {
                    let host = seal_probes_at(ws.path(), T0 + 11_600);
                    let w = call(
                        &host,
                        agent("writer"),
                        "sp-write",
                        json!({
                            "space": "main",
                            "op": "doc-put",
                            "args": { "id": "notes/after-shared-reject", "text": "still unfrozen", "access": ["space"] }
                        }),
                    )
                    .await;
                    assert!(
                        w.success,
                        "main on pg1 must remain unfrozen after rejected shared-mode admission: {w:?}"
                    );
                });
            }

            // Tamper `umbel_meta.moves.mac` in pg1 -> `STORE_CORRUPT`.
            pg1.run_sql_socket(
                pg1.superuser(),
                pg1.database(),
                &format!(
                    "UPDATE umbel_meta.moves SET mac = decode('{}', 'hex') WHERE move_id = '{}';",
                    "00".repeat(32),
                    move_id_4
                ),
            )
            .expect("tamper pg1 move mac");
            write_toml(ws.path(), &render_move_toml(&base_probes("pg1")));
            rt.block_on(async {
                let host = seal_probes_at(ws.path(), T0 + 12_000);
                let res = call(
                    &host,
                    human("ada"),
                    "sp-read",
                    json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
                )
                .await;
                assert!(!res.success, "tampered PG move mac must fail");
                assert_eq!(res.error.as_ref().unwrap().code, "STORE_CORRUPT");
            });
            write_toml(ws.path(), &render_move_toml(&base_cli("pg1")));
            assert_eq!(
                doctor_moves_check(ws.path(), Some(T0 + 12_000))["status"],
                json!("fail")
            );
        },
    );
}

#[test]
fn store_move_abort_and_max_freeze_minutes_auto_abort() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    let opts_cli = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 5,
        include_probes: false,
    };
    let opts_probes = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 5,
        include_probes: true,
    };

    init_and_certify_backends(ws.path(), &opts_cli("embedded"), &["pg1"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    let _ids = rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        seed_rich_space(&host, "main").await
    });

    // 1. Start move and abort it before switch via `umbel store move-abort main`.
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0),
    );
    assert_no_secrets_leaked(&mv_out, &secrets);
    assert!(mv_out.status.success() && mv_json["data"]["state"] == json!("verified"));

    let (ab_out, ab_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 1_000),
    );
    assert_no_secrets_leaked(&ab_out, &secrets);
    assert!(
        ab_out.status.success() && ab_json["data"]["state"] == json!("aborted"),
        "store-move-abort failed: {ab_json}"
    );
    assert_eq!(ab_json["data"]["targetRetired"], json!(true));
    assert_eq!(ab_json["data"]["sourceThawed"], json!(true));
    let aborted_move_id = ab_json["data"]["moveId"].as_str().unwrap().to_owned();

    // Ordinary command audit journal regression: both `store-move` and `store-move-abort` for
    // spaces run through the sealed host and record mutation audit entries even with default
    // `journal.reads = "off"`.
    let journal_text = std::fs::read_to_string(ws.path().join("state/journal.jsonl"))
        .expect("read state/journal.jsonl after space store-move and store-move-abort");
    let journal_entries: Vec<Value> = journal_text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).expect("parse journal line"))
        .collect();
    for expected_cmd in ["store-move", "store-move-abort"] {
        assert!(
            journal_entries.iter().any(|entry| {
                entry["command"] == json!(expected_cmd) && entry["result"]["success"] == json!(true)
            }),
            "expected successful ordinary audit journal entry for `{expected_cmd}` in state/journal.jsonl; got: {journal_entries:?}"
        );
    }

    // Repeated opens against the aborted PG target must consistently return
    // `SPACE_BACKEND_UNSYNCED` (never switching to `SPACE_MOVED` on the second open).
    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        for attempt in 0..2 {
            let host = seal_probes_at(ws.path(), T0 + 1_500 + attempt * 100);
            let r = call(
                &host,
                human("ada"),
                "sp-read",
                json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
            )
            .await;
            assert!(!r.success, "aborted target open #{attempt} must fail");
            assert_eq!(
                r.error.as_ref().unwrap().code,
                "SPACE_BACKEND_UNSYNCED",
                "aborted target open #{attempt} changed error code: {r:?}"
            );
        }
    });

    // Source is writable again after abort.
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 2_000);
        let w = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/post-abort", "text": "writable again", "access": ["space"] }
            }),
        )
        .await;
        assert!(w.success, "source must be writable after abort: {w:?}");
    });

    // 2. Auto-abort past `max_freeze_minutes` (5 min) on next open.
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv2_out, mv2_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 10_000),
    );
    assert!(mv2_out.status.success() && mv2_json["data"]["state"] == json!("verified"));

    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        // 6 minutes later (> max_freeze_minutes = 5): next open auto-aborts and admits writes!
        let host = seal_probes_at(ws.path(), T0 + 10_000 + 6 * 60_000);
        let w = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/post-expire", "text": "thawed on open", "access": ["space"] }
            }),
        )
        .await;
        assert!(
            w.success,
            "expired freeze must auto-abort on next open and admit writes: {w:?}"
        );
    });

    // 3. Auto-abort past `max_freeze_minutes` via `workspace-doctor` (`spaces.moves` fails AND aborts).
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let t_freeze = T0 + 1_000_000;
    let (mv3_out, mv3_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(t_freeze),
    );
    assert!(mv3_out.status.success() && mv3_json["data"]["state"] == json!("verified"));

    let check = doctor_moves_check(ws.path(), Some(t_freeze + 6 * 60_000));
    assert_eq!(
        check["status"],
        json!("fail"),
        "spaces.moves must fail on expired freeze: {check}"
    );
    // And after doctor aborted it, source is thawed and writable!
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), t_freeze + 6 * 60_000 + 1_000);
        let w = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/post-doctor-abort", "text": "thawed by doctor", "access": ["space"] }
            }),
        )
        .await;
        assert!(
            w.success,
            "source must be thawed after doctor auto-aborts expired freeze: {w:?}"
        );
    });

    // 4. Complete a fresh move to `pg1`, then push the older `aborted` row's `updated_at` far into
    //    the future (simulating clock rollback): the live re-provisioned `pg1` store must NOT be
    //    retired or rejected by the older aborted move record!
    let t_live = t_freeze + 10 * 60_000;
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv4_out, mv4_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(t_live),
    );
    assert!(mv4_out.status.success() && mv4_json["data"]["state"] == json!("verified"));

    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), t_live + 1_000);
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/post-doctor-abort" } }),
        )
        .await;
        assert!(r.success, "live pg1 after switch failed: {r:?}");
    });

    // Push the earlier aborted row's unsigned `updated_at` far ahead of the live move.
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "UPDATE umbel_meta.moves SET updated_at = 9999999999999 WHERE move_id = '{aborted_move_id}';"
        ),
    )
    .expect("bump old aborted row updated_at");
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), t_live + 2_000);
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/post-doctor-abort" } }),
        )
        .await;
        assert!(
            r.success,
            "old aborted record with newer updated_at must NOT retire live re-provisioned pg1: {r:?}"
        );
    });
}

#[test]
fn pr5_review_regressions_prepare_tombstone_verify_cas_and_unfinished_abort() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    let opts_cli = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    };
    let opts_probes = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: true,
    };

    init_and_certify_backends(ws.path(), &opts_cli("embedded"), &["pg1"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        let _ = seed_rich_space(&host, "main").await;
    });

    // -------------------------------------------------------------------------
    // Regression #1: Failed PG prepare with no visible row must route through
    // `abort_target_and_thaw_source` and commit an `aborted-before-prepare`
    // tombstone BEFORE thawing the source.
    // -------------------------------------------------------------------------
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        r#"
        CREATE OR REPLACE FUNCTION umbel_meta.fail_copying_insert() RETURNS trigger AS $$
        BEGIN
            IF NEW.state = 'copying' THEN
                RAISE EXCEPTION 'simulated prepare failure';
            END IF;
            RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER trg_fail_copying_insert
            BEFORE INSERT ON umbel_meta.moves
            FOR EACH ROW EXECUTE FUNCTION umbel_meta.fail_copying_insert();
        "#,
    )
    .expect("install prepare-failure trigger");

    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (prep_out, prep_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 1_000),
    );
    assert!(
        !prep_out.status.success() && prep_json["success"] == json!(false),
        "store-move must fail when prepare fails: {prep_json}"
    );
    let tombstones = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            "SELECT COUNT(*) FROM umbel_meta.moves WHERE state = 'aborted' AND record_json LIKE '%aborted-before-prepare%';",
        )
        .expect("query tombstones");
    assert_eq!(
        tombstones.trim(),
        "1",
        "failed PG prepare with Ok(None) must commit an aborted-before-prepare tombstone before thawing"
    );
    assert!(
        !ws.path().join("state/spaces/main/frozen.json").exists(),
        "source must be thawed after tombstone commits"
    );

    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        "DROP TRIGGER trg_fail_copying_insert ON umbel_meta.moves; DROP FUNCTION umbel_meta.fail_copying_insert();",
    )
    .expect("drop prepare-failure trigger");

    // -------------------------------------------------------------------------
    // Regression #2: Phase C verify-CAS failure on a `copying` target must abort
    // and retire the target and thaw the source so a retry succeeds cleanly.
    // -------------------------------------------------------------------------
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        r#"
        CREATE OR REPLACE FUNCTION umbel_meta.fail_verified_update() RETURNS trigger AS $$
        BEGIN
            IF NEW.state = 'verified' THEN
                RAISE EXCEPTION 'simulated verify-cas failure';
            END IF;
            RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER trg_fail_verified_update
            BEFORE UPDATE ON umbel_meta.moves
            FOR EACH ROW EXECUTE FUNCTION umbel_meta.fail_verified_update();
        "#,
    )
    .expect("install verify-cas-failure trigger");

    let (cas_out, cas_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 2_000),
    );
    assert!(
        !cas_out.status.success() && cas_json["success"] == json!(false),
        "store-move must fail when verify CAS fails: {cas_json}"
    );
    let copying_left = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            "SELECT COUNT(*) FROM umbel_meta.moves WHERE state = 'copying';",
        )
        .expect("query copying moves");
    assert_eq!(
        copying_left.trim(),
        "0",
        "verify-CAS failure on copying target must auto-abort target instead of leaving copying behind"
    );
    assert!(
        !ws.path().join("state/spaces/main/frozen.json").exists(),
        "verify-CAS failure on copying target must thaw source after retiring target"
    );

    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        "DROP TRIGGER trg_fail_verified_update ON umbel_meta.moves; DROP FUNCTION umbel_meta.fail_verified_update();",
    )
    .expect("drop verify-cas-failure trigger");

    // Retry must succeed cleanly without manual intervention.
    let (retry_out, retry_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 3_000),
    );
    assert!(
        retry_out.status.success() && retry_json["data"]["state"] == json!("verified"),
        "store-move retry after verify-CAS auto-cleanup must succeed: {retry_json}"
    );

    // -------------------------------------------------------------------------
    // Regression #3: Retrying `store-move-abort` when the source is already thawed
    // must still discover and finish physical retirement of an interrupted `aborted`
    // target whose retirement has not completed.
    // -------------------------------------------------------------------------
    let pg_schema = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            "SELECT table_schema FROM information_schema.tables WHERE table_name = 'head' AND table_schema NOT IN ('umbel_meta', 'public') LIMIT 1;",
        )
        .expect("find space schema")
        .trim()
        .to_owned();
    assert!(!pg_schema.is_empty(), "expected pg space schema");

    // Block target head retirement so `store-move-abort` transitions the PG target to `aborted`
    // and then fails before physical retirement finishes.
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            r#"
            CREATE OR REPLACE FUNCTION {pg_schema}.fail_head_retire() RETURNS trigger AS $$
            BEGIN
                IF NEW.retired_move_id IS NOT NULL THEN
                    RAISE EXCEPTION 'simulated interrupted target retire';
                END IF;
                RETURN NEW;
            END;
            $$ LANGUAGE plpgsql;
            CREATE TRIGGER trg_fail_head_retire
                BEFORE UPDATE ON {pg_schema}.head
                FOR EACH ROW EXECUTE FUNCTION {pg_schema}.fail_head_retire();
            "#
        ),
    )
    .expect("install retire-failure trigger");

    let (int_out, int_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 4_000),
    );
    assert!(
        !int_out.status.success() && int_json["success"] == json!(false),
        "first abort must fail when target retirement fails: {int_json}"
    );

    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "DROP TRIGGER trg_fail_head_retire ON {pg_schema}.head; DROP FUNCTION {pg_schema}.fail_head_retire();"
        ),
    )
    .expect("drop retire-failure trigger");

    // Simulate an already-thawed source (as in an interrupted orphan-abort cleanup) while the
    // target remains in `aborted` with `retired_complete = false` and live keys intact. Clear all
    // three embedded freeze surfaces (`frozen.json`, `store.sqlite3`, and `memory.sqlite3`) and
    // verify inspection reports `frozen == None` so retry MUST traverse orphan discovery.
    let space_dir = ws.path().join("state/spaces/main");
    let _ = std::fs::remove_file(space_dir.join("frozen.json"));
    for db_name in ["store.sqlite3", "memory.sqlite3"] {
        let db_path = space_dir.join("store").join(db_name);
        if db_path.is_file() {
            let conn = rusqlite::Connection::open(&db_path).expect("open embedded sqlite");
            conn.execute("DELETE FROM meta WHERE key = 'move_frozen'", [])
                .expect("clear move_frozen");
        }
    }
    let inspected_before_retry = umbel_store_embedded::inspect_embedded_move_state(
        &space_dir,
        umbel_store_embedded::StoreOptions {
            lock_timeout_ms: 5_000,
        },
    )
    .expect("inspect embedded source before orphan retry");
    assert!(
        inspected_before_retry.frozen.is_none(),
        "embedded source must have frozen == None across all three freeze surfaces before orphan retry: {inspected_before_retry:?}"
    );

    let (finish_out, finish_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 5_000),
    );
    assert!(
        finish_out.status.success()
            && finish_json["success"] == json!(true)
            && finish_json["data"]["state"] == json!("aborted")
            && finish_json["data"]["targetRetired"] == json!(true)
            && finish_json["data"]["sourceThawed"] == json!(false),
        "retrying store-move-abort on thawed source must traverse orphan discovery and finish physical retirement of unfinished aborted target: {finish_json}"
    );
    let retired_complete = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!("SELECT retired_complete FROM {pg_schema}.head LIMIT 1;"),
        )
        .expect("query retired_complete");
    assert_eq!(
        retired_complete.trim(),
        "t",
        "PG target head must have retired_complete = true after retry"
    );

    // Once retirement is complete, another `store-move-abort` must recognize nothing remains.
    let (again_out, again_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 6_000),
    );
    assert!(
        !again_out.status.success() && again_json["error"]["code"] == json!("VALIDATION_ERROR"),
        "completed aborted target must no longer be treated as an unfinished orphan: {again_json}"
    );
}
