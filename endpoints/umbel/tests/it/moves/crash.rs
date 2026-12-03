//! Child-kill crash recovery tests covering every row of phase 6 section 6.3's crash-and-revert
//! table:
//! - `move-after-freeze` (before `copying` record)
//! - `move-after-copying-record` (before copy)
//! - `move-after-copy` (before `verified`)
//! - `move-after-verified` (before switch)
//! - `move-after-switched` (both reachable target and unreachable target -> `STORE_UNAVAILABLE` on
//!   reads and writes)
//! - `retire-mark`, `retire-keys`, `retire-delete` on both embedded and PostgreSQL sources.

use serde_json::json;
use umbel_testkit_pg::PgCluster;

use super::*;
use crate::backends_pg::{assert_no_secrets_leaked, collect_secrets, write_workspace};

/// Exercise every pre-switch crash point (`move-after-freeze`, `move-after-copying-record`,
/// `move-after-copy`, `move-after-verified`) by killing a real `umbel` child process at each
/// point, checking both source-configured and target-configured recovery, and aborting/retrying.
#[test]
fn crash_recovery_pre_switch_points() {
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
    let (ids, baseline) = rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        let ids = seed_rich_space(&host, "main").await;
        let snap = snapshot_space_answers(&host, "main", &ids).await;
        (ids, snap)
    });
    let pre_move_host_entries = snapshot_host_root_entries(ws.path(), "main");

    // 1. Pre-verified crash points: source stays frozen (reads work, writes `SPACE_MOVING`),
    //    premature switch to target answers `SPACE_BACKEND_UNSYNCED`, and `store-move-abort`
    //    recovers cleanly so the next attempt succeeds.
    for (idx, point) in [
        "move-after-freeze",
        "move-after-copying-record",
        "move-after-copy",
    ]
    .into_iter()
    .enumerate()
    {
        let t = T0 + (idx as i64 + 1) * 10_000;
        write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
        let _ = spawn_umbel_crash(
            ws.path(),
            &["store", "move", "main", "--to", "pg1"],
            point,
            Some(t),
            &secrets,
        );

        // Source on next open: reads succeed, writes answer `SPACE_MOVING`.
        write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
        rt.block_on(async {
            let host = seal_probes_at(ws.path(), t + 1_000);
            let snap = snapshot_space_answers(&host, "main", &ids).await;
            assert_eq!(snap, baseline, "reads after `{point}` must still work");

            let w = call(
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
            assert!(!w.success, "write after `{point}` must fail");
            assert_eq!(w.error.as_ref().unwrap().code, "SPACE_MOVING");
        });

        // Target on next open (premature config switch): refused with `SPACE_BACKEND_UNSYNCED`.
        write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
        rt.block_on(async {
            let host = seal_probes_at(ws.path(), t + 2_000);
            let r = call(
                &host,
                human("ada"),
                "sp-read",
                json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
            )
            .await;
            assert!(
                !r.success,
                "target open after `{point}` must be refused with SPACE_BACKEND_UNSYNCED"
            );
            assert_eq!(
                r.error.as_ref().unwrap().code,
                "SPACE_BACKEND_UNSYNCED",
                "wrong error code after `{point}`: {r:?}"
            );
        });

        // Revert config to source and abort cleanly.
        write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
        let (ab_out, ab_json) =
            run_umbel_json_at(ws.path(), &["store", "move-abort", "main"], Some(t + 3_000));
        assert_no_secrets_leaked(&ab_out, &secrets);
        assert!(
            ab_out.status.success() && ab_json["data"]["state"] == json!("aborted"),
            "store-move-abort after `{point}` failed: {ab_json}"
        );
    }

    // 2. Crash at `move-after-verified`: source stays frozen; switching `umbel.toml` to target
    //    switches cleanly on first open, retires embedded source, and serves byte-identical data.
    let t_ver = T0 + 100_000;
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let _ = spawn_umbel_crash(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        "move-after-verified",
        Some(t_ver),
        &secrets,
    );

    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), t_ver + 1_000);
        let snap = snapshot_space_answers(&host, "main", &ids).await;
        assert_eq!(snap, baseline);
        let w = call(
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
        assert_eq!(w.error.as_ref().unwrap().code, "SPACE_MOVING");
    });

    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), t_ver + 2_000);
        let after = snapshot_space_answers(&host, "main", &ids).await;
        assert_eq!(after, baseline);
    });
    assert_embedded_retired_only_mark(ws.path(), "main", "pg1", &pre_move_host_entries);
    assert_bytes_absent_in_tree(&ws.path().join("state"), MEMORY_CANARY.as_bytes());

    // 3. Pre-switch crash points in the reverse direction (`pg1 -> embedded`), where the embedded
    //    target carries D240 `move.json` (`copying`): `move-after-copying-record`,
    //    `move-after-copy`, and `move-after-verified`.
    for (idx, point) in ["move-after-copying-record", "move-after-copy"]
        .into_iter()
        .enumerate()
    {
        let t = T0 + 200_000 + (idx as i64 + 1) * 10_000;
        write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
        let _ = spawn_umbel_crash(
            ws.path(),
            &["store", "move", "main", "--to", "embedded"],
            point,
            Some(t),
            &secrets,
        );

        // Premature switch to embedded target (`move.json` in `copying` with no `frozen.json`):
        // must refuse with `SPACE_BACKEND_UNSYNCED`.
        write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
        rt.block_on(async {
            let host = seal_probes_at(ws.path(), t + 1_000);
            let r = call(
                &host,
                human("ada"),
                "sp-read",
                json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
            )
            .await;
            assert!(!r.success, "embedded target after `{point}` must fail");
            assert_eq!(
                r.error.as_ref().unwrap().code,
                "SPACE_BACKEND_UNSYNCED",
                "wrong error code on pg1->embedded `{point}`: {r:?}"
            );
        });

        // Abort from `pg1` source restores embedded target cleanly and thaws `pg1`.
        write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
        let (ab_out, ab_json) =
            run_umbel_json_at(ws.path(), &["store", "move-abort", "main"], Some(t + 2_000));
        assert_no_secrets_leaked(&ab_out, &secrets);
        assert!(
            ab_out.status.success() && ab_json["data"]["state"] == json!("aborted"),
            "store-move-abort on pg1->embedded `{point}` failed: {ab_json}"
        );
    }

    let t_rev_ver = T0 + 260_000;
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let _ = spawn_umbel_crash(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        "move-after-verified",
        Some(t_rev_ver),
        &secrets,
    );
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), t_rev_ver + 1_000);
        assert_eq!(snapshot_space_answers(&host, "main", &ids).await, baseline);
    });
}

/// Exercise post-switch crash points (`move-after-switched` including unreachable target returning
/// `STORE_UNAVAILABLE` on reads AND writes, plus `retire-mark`, `retire-keys`, and `retire-delete`
/// on BOTH embedded and PostgreSQL sources).
#[test]
fn crash_recovery_switched_unreachable_and_retire_steps() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    let opts_cli = |main_backend: &'static str, port_override: Option<u16>| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: port_override,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    };
    let opts_probes = |main_backend: &'static str, port_override: Option<u16>| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: port_override,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: true,
    };

    init_and_certify_backends(ws.path(), &opts_cli("embedded", None), &["pg1"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded", None)));
    let (ids, baseline) = rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        let ids = seed_rich_space(&host, "main").await;
        let snap = snapshot_space_answers(&host, "main", &ids).await;
        (ids, snap)
    });
    let pre_move_host_entries = snapshot_host_root_entries(ws.path(), "main");

    // --- Case A: Crash at `move-after-switched` (source still frozen, target switched) ---
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded", None)));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0),
    );
    assert_no_secrets_leaked(&mv_out, &secrets);
    assert!(mv_out.status.success() && mv_json["data"]["state"] == json!("verified"));

    // Switch `umbel.toml` to `pg1` and crash the child right after writing `switched`!
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1", None)));
    let _ = spawn_umbel_crash(
        ws.path(),
        &["call", "store-show", "space=main"],
        "move-after-switched",
        Some(T0 + 1_000),
        &secrets,
    );
    // Embedded source still has `frozen.json` and NO `move.json` yet.
    assert!(ws.path().join("state/spaces/main/frozen.json").is_file());
    assert!(!ws.path().join("state/spaces/main/move.json").exists());

    // Subcase A1: Revert config to `embedded` while target `pg1` is UNREACHABLE (port = 1).
    // Source MUST answer `STORE_UNAVAILABLE` (`retryable: true`) for BOTH reads AND writes!
    write_toml(
        ws.path(),
        &render_move_toml(&opts_probes("embedded", Some(1))),
    );
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 2_000);
        let read_res = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(
            !read_res.success,
            "frozen source with unreachable switched target must refuse reads"
        );
        let rerr = read_res.error.as_ref().unwrap();
        assert_eq!(rerr.code, "STORE_UNAVAILABLE", "read err: {rerr:?}");
        assert_eq!(rerr.retryable, Some(true));

        let write_res = call(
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
        assert!(
            !write_res.success,
            "frozen source with unreachable switched target must refuse writes"
        );
        let werr = write_res.error.as_ref().unwrap();
        assert_eq!(werr.code, "STORE_UNAVAILABLE", "write err: {werr:?}");
        assert_eq!(werr.retryable, Some(true));
    });

    // Subcase A2: Restore connectivity to `pg1` while config is still reverted to `embedded`:
    // source checks target (`switched`), writes retired mark + finishes retire, and answers `SPACE_MOVED`!
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded", None)));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 3_000);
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
    assert_embedded_retired_only_mark(ws.path(), "main", "pg1", &pre_move_host_entries);
    assert_bytes_absent_in_tree(&ws.path().join("state"), MEMORY_CANARY.as_bytes());

    // Target `pg1` serves byte-identical answers cleanly.
    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1", None)));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 4_000);
        assert_eq!(snapshot_space_answers(&host, "main", &ids).await, baseline);
    });

    // --- Case B: Crash at `retire-mark`, `retire-keys`, and `retire-delete` alternating
    //     `pg1 -> embedded` and `embedded -> pg1` so BOTH backends' retirement crash paths are proven! ---
    let sequence = [
        ("pg1", "embedded", "retire-mark"),
        ("embedded", "pg1", "retire-mark"),
        ("pg1", "embedded", "retire-keys"),
        ("embedded", "pg1", "retire-keys"),
        ("pg1", "embedded", "retire-delete"),
        ("embedded", "pg1", "retire-delete"),
    ];
    let files_keyring = std::sync::Arc::new(Keyring::new(std::sync::Arc::new(
        FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
    )));
    let schema_main = space_schema_name(&files_keyring, "main");

    for (step, (from_b, to_b, point)) in sequence.into_iter().enumerate() {
        let t = T0 + 200_000 + (step as i64) * 10_000;
        let pg_pre_epoch: Option<u64> = if from_b == "pg1" {
            let ep = pg1
                .run_sql_socket(
                    pg1.superuser(),
                    pg1.database(),
                    &format!(
                        "SELECT current_epoch FROM {}.head WHERE id = 1;",
                        schema_main.as_str()
                    ),
                )
                .expect("query pg1 epoch before retire crash");
            Some(ep.trim().parse().expect("parse pg1 epoch"))
        } else {
            None
        };

        write_toml(ws.path(), &render_move_toml(&opts_cli(from_b, None)));
        let (out, j) =
            run_umbel_json_at(ws.path(), &["store", "move", "main", "--to", to_b], Some(t));
        assert_no_secrets_leaked(&out, &secrets);
        assert!(
            out.status.success() && j["data"]["state"] == json!("verified"),
            "move {from_b}->{to_b} before `{point}` failed: {j}"
        );

        // Switch `umbel.toml` to `to_b` and crash at `point` during source retirement!
        write_toml(ws.path(), &render_move_toml(&opts_cli(to_b, None)));
        if let Some(ep) = pg_pre_epoch {
            assert!(
                files_keyring
                    .backend()
                    .load_epoch_key("pg1", schema_main.as_str(), ep)
                    .is_ok(),
                "positive control: PG epoch {ep} must exist before `{point}` crash"
            );
        }
        let _ = spawn_umbel_crash(
            ws.path(),
            &["call", "store-show", "space=main"],
            point,
            Some(t + 1_000),
            &secrets,
        );

        // Inspect PG source rows and keyring epoch state at the exact crash point (`retire-keys`
        // destroys epoch keys before deleting rows; `retire-delete` deletes rows before setting
        // `retired_complete = true`).
        if let Some(ep) = pg_pre_epoch {
            match point {
                "retire-keys" => {
                    // Keys-first: epoch key is ALREADY gone before data rows are deleted!
                    assert!(
                        files_keyring
                            .backend()
                            .load_epoch_key("pg1", schema_main.as_str(), ep)
                            .is_err(),
                        "at `retire-keys`, PG epoch {ep} must already be destroyed"
                    );
                    assert!(
                        pg_table_count(&pg1, &schema_main, "documents") > 0,
                        "at `retire-keys`, PG data rows should still be pending deletion"
                    );
                }
                "retire-delete" => {
                    assert!(
                        files_keyring
                            .backend()
                            .load_epoch_key("pg1", schema_main.as_str(), ep)
                            .is_err(),
                        "at `retire-delete`, PG epoch {ep} must already be destroyed"
                    );
                    for table in ["documents", "memory_records", "memory_keys"] {
                        assert_eq!(
                            pg_table_count(&pg1, &schema_main, table),
                            0,
                            "at `retire-delete`, PG table {table} must already be empty"
                        );
                    }
                }
                _ => {}
            }
        }

        // `spaces.moves` warns about the unfinished retirement before roll-forward.
        let warn_check = doctor_moves_check(ws.path(), Some(t + 1_500));
        assert_eq!(
            warn_check["status"],
            json!("warn"),
            "spaces.moves should warn on unfinished retire after `{point}` ({from_b}->{to_b}): {warn_check}"
        );

        // Alternate recovery side: even steps recover from target open, odd steps recover from
        // source open (verifying BOTH columns of Row 4!).
        if step % 2 == 0 {
            write_toml(ws.path(), &render_move_toml(&opts_probes(to_b, None)));
            rt.block_on(async {
                let host = seal_probes_at(ws.path(), t + 2_000);
                assert_eq!(
                    snapshot_space_answers(&host, "main", &ids).await,
                    baseline,
                    "target recovery after `{point}` ({from_b}->{to_b}) must be byte-identical"
                );
            });
            // Reverted source answers `SPACE_MOVED`.
            write_toml(ws.path(), &render_move_toml(&opts_probes(from_b, None)));
            rt.block_on(async {
                let host = seal_probes_at(ws.path(), t + 2_500);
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
        } else {
            // Source open finishes the retire and answers `SPACE_MOVED`.
            write_toml(ws.path(), &render_move_toml(&opts_probes(from_b, None)));
            rt.block_on(async {
                let host = seal_probes_at(ws.path(), t + 2_000);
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
            // Then target serves byte-identical answers and marks `retired`.
            write_toml(ws.path(), &render_move_toml(&opts_probes(to_b, None)));
            rt.block_on(async {
                let host = seal_probes_at(ws.path(), t + 2_500);
                assert_eq!(
                    snapshot_space_answers(&host, "main", &ids).await,
                    baseline,
                    "target open after source roll-forward (`{point}`, {from_b}->{to_b}) must be byte-identical"
                );
            });
        }

        if from_b == "embedded" {
            assert_embedded_retired_only_mark(ws.path(), "main", to_b, &pre_move_host_entries);
            assert_bytes_absent_in_tree(&ws.path().join("state"), MEMORY_CANARY.as_bytes());
        } else if let Some(ep) = pg_pre_epoch {
            assert_pg_retired_clean(&pg1, &files_keyring, "pg1", &schema_main, ep);
        }

        write_toml(ws.path(), &render_move_toml(&opts_cli(to_b, None)));
        let pass_check = doctor_moves_check(ws.path(), Some(t + 3_000));
        assert_eq!(
            pass_check["status"],
            json!("pass"),
            "spaces.moves must pass after recovery from `{point}` ({from_b}->{to_b}): {pass_check}"
        );
    }
}
