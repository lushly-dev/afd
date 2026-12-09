//! Focused regression tests for `PgLimitStore`'s `O(log n + delta)` `write_xid` /
//! `pg_current_snapshot()` / `limit_delete_gen` verified window cache (#4341):
//! - Per-call cached-window work (`WindowVerifyCounters` + PostgreSQL `EXPLAIN (ANALYZE, FORMAT
//!   JSON)`) stays `O(delta)` independent of window size (10 vs 500 unexpired rows).
//! - Unrelated long-running write transactions (`pg_snapshot_xip` non-empty) do not cause per-call
//!   work to grow with window size.
//! - Out-of-order concurrent `limit_bytes` commits (`x1 < x2` where `x2` commits and is cached
//!   before `x1` commits) are caught immediately on the fast path via `pg_snapshot_xip`.
//! - The runtime role cannot mutate `limit_delete_gen`, forge `write_xid`, or move a row's
//!   `key_lookup` past the warm cache.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread;

use serde_json::Value;
use umbel_store::StoreError;
use umbel_store::state::{Admission, LimitStore, StateError};
use umbel_store_postgres::{
    LookupDomain, LookupKey, MigrationStatus, PgLimitStore, STATE_LOOKUP_KEY, TxAccess,
    begin_read_tx, encode_hex, lookup_value, migrate_state,
};

use crate::state_hardening::{setup_hardening_env, setup_hardening_env_with_reload};

fn walk_plan_nodes<'a>(node: &'a Value, out: &mut Vec<&'a Value>) {
    out.push(node);
    if let Some(plans) = node.get("Plans").and_then(Value::as_array) {
        for child in plans {
            walk_plan_nodes(child, out);
        }
    }
}

#[test]
fn limit_window_fast_path_is_o_delta_independent_of_window_size() {
    let (content, _kr, _admin, _kr_admin, _pg_kr, ctx, _stores) = setup_hardening_env();
    let warm = PgLimitStore::new(ctx.clone());
    let peer = PgLimitStore::new(ctx.clone());
    let s = ctx.schema().as_str();
    let now = 1_750_000_000_000_i64;
    let window_ms = 600_000_i64;

    // 1. Small window: 10 hits + 10 byte rows, then warm `bytes_admit` once so both caches are
    //    caught up to the 10-row window before measuring steady-state warm reads.
    for i in 0..10_i64 {
        assert_eq!(
            warm.hit("k-scale-hits", 10_000, window_ms, now + i)
                .expect("seed small hit"),
            Admission::Allowed
        );
        warm.bytes_add("b-scale-bytes", 10, window_ms, now + i)
            .expect("seed small bytes");
    }
    assert_eq!(
        warm.bytes_admit("b-scale-bytes", 100_000, window_ms, now + 50)
            .expect("catch up small bytes_admit"),
        Admission::Allowed
    );

    // Warm read with 0 peer writes on 10-row window: 0 verify, 0 delta rows, 0 reconciles.
    let (v0, f0, r0) = warm.window_cache_stats();
    let (d0, s0) = warm.window_scan_stats();
    assert_eq!(
        warm.hit("k-scale-hits", 10_000, window_ms, now + 100)
            .expect("warm small hit"),
        Admission::Allowed
    );
    assert_eq!(
        warm.bytes_admit("b-scale-bytes", 100_000, window_ms, now + 100)
            .expect("warm small bytes_admit"),
        Admission::Allowed
    );
    assert_eq!(warm.window_cache_stats(), (v0, f0 + 2, r0));
    assert_eq!(
        warm.window_scan_stats(),
        (d0, s0),
        "warm 10-row window with 0 peer writes must fetch 0 delta rows and scan 0 reconcile rows"
    );

    // Peer appends 1 row to each table -> warm reads fetch and verify ONLY 1 delta row each.
    assert_eq!(
        peer.hit("k-scale-hits", 10_000, window_ms, now + 101)
            .expect("peer small hit"),
        Admission::Allowed
    );
    peer.bytes_add("b-scale-bytes", 10, window_ms, now + 101)
        .expect("peer small bytes");
    let (v1, f1, r1) = warm.window_cache_stats();
    let (d1, s1) = warm.window_scan_stats();
    assert_eq!(
        warm.hit("k-scale-hits", 10_000, window_ms, now + 102)
            .expect("warm small peer-delta hit"),
        Admission::Allowed
    );
    assert_eq!(
        warm.bytes_admit("b-scale-bytes", 100_000, window_ms, now + 102)
            .expect("warm small peer-delta bytes"),
        Admission::Allowed
    );
    assert_eq!(warm.window_cache_stats(), (v1 + 2, f1 + 2, r1));
    assert_eq!(
        warm.window_scan_stats(),
        (d1 + 2, s1),
        "1 peer row per table on 10-row window must fetch and verify exactly 1 delta row each"
    );

    // 2. Grow BOTH windows 50x to 500 unexpired rows (all stay inside `window_ms`), then catch up
    //    `bytes_admit` once so both caches are warm at 500 rows.
    for i in 0..488_i64 {
        assert_eq!(
            warm.hit("k-scale-hits", 10_000, window_ms, now + 200 + i)
                .expect("grow hits window"),
            Admission::Allowed
        );
        warm.bytes_add("b-scale-bytes", 10, window_ms, now + 200 + i)
            .expect("grow bytes window");
    }
    assert_eq!(
        warm.bytes_admit("b-scale-bytes", 100_000, window_ms, now + 900)
            .expect("catch up large bytes_admit"),
        Admission::Allowed
    );

    // Warm read with 0 peer writes on 500-row window: STILL 0 verify, 0 delta rows, 0 reconciles!
    let (v2, f2, r2) = warm.window_cache_stats();
    let (d2, s2) = warm.window_scan_stats();
    assert_eq!(
        warm.hit("k-scale-hits", 10_000, window_ms, now + 1_000)
            .expect("warm large hit"),
        Admission::Allowed
    );
    assert_eq!(
        warm.bytes_admit("b-scale-bytes", 100_000, window_ms, now + 1_000)
            .expect("warm large bytes_admit"),
        Admission::Allowed
    );
    assert_eq!(
        warm.window_cache_stats(),
        (v2, f2 + 2, r2),
        "500-row warm window must still take the fast path with 0 AEAD opens and 0 reconciles"
    );
    assert_eq!(
        warm.window_scan_stats(),
        (d2, s2),
        "500-row warm window with 0 peer writes must fetch 0 delta rows (O(delta), not O(n))"
    );

    // Peer appends 1 row to each 500-row table -> STILL fetches and verifies ONLY 1 row each!
    assert_eq!(
        peer.hit("k-scale-hits", 10_000, window_ms, now + 1_001)
            .expect("peer large hit"),
        Admission::Allowed
    );
    peer.bytes_add("b-scale-bytes", 10, window_ms, now + 1_001)
        .expect("peer large bytes");
    let (v3, f3, r3) = warm.window_cache_stats();
    let (d3, s3) = warm.window_scan_stats();
    assert_eq!(
        warm.hit("k-scale-hits", 10_000, window_ms, now + 1_002)
            .expect("warm large peer-delta hit"),
        Admission::Allowed
    );
    assert_eq!(
        warm.bytes_admit("b-scale-bytes", 100_000, window_ms, now + 1_002)
            .expect("warm large peer-delta bytes"),
        Admission::Allowed
    );
    assert_eq!(warm.window_cache_stats(), (v3 + 2, f3 + 2, r3));
    assert_eq!(
        warm.window_scan_stats(),
        (d3 + 2, s3),
        "1 peer row per table on 500-row window must fetch and verify exactly 1 delta row each"
    );

    // Peer appends 3 rows to each 500-row table -> fetches and verifies ONLY 3 rows each!
    for j in 0..3_i64 {
        assert_eq!(
            peer.hit("k-scale-hits", 10_000, window_ms, now + 1_010 + j)
                .expect("peer 3 hits"),
            Admission::Allowed
        );
        peer.bytes_add("b-scale-bytes", 10, window_ms, now + 1_010 + j)
            .expect("peer 3 bytes");
    }
    let (v4, f4, r4) = warm.window_cache_stats();
    let (d4, s4) = warm.window_scan_stats();
    assert_eq!(
        warm.hit("k-scale-hits", 10_000, window_ms, now + 1_020)
            .expect("warm large 3-delta hit"),
        Admission::Allowed
    );
    assert_eq!(
        warm.bytes_admit("b-scale-bytes", 100_000, window_ms, now + 1_020)
            .expect("warm large 3-delta bytes"),
        Admission::Allowed
    );
    assert_eq!(warm.window_cache_stats(), (v4 + 6, f4 + 2, r4));
    assert_eq!(
        warm.window_scan_stats(),
        (d4 + 6, s4),
        "3 peer rows per table on 500-row window must fetch and verify exactly 3 delta rows each"
    );

    // 3. PostgreSQL planner/executor proof on the 500+ row tables: EXPLAIN (ANALYZE, FORMAT JSON)
    //    on the fast-path query must use `limit_*_key_xid` index scan with Actual Rows == 0 and no
    //    Seq Scan or Aggregate over the limit table.
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!("ANALYZE {s}.limit_hits; ANALYZE {s}.limit_bytes;"),
        )
        .expect("analyze limit tables");

    let lk = LookupKey::from_zeroizing(
        ctx.keyring()
            .long_lived_key(STATE_LOOKUP_KEY)
            .expect("state_lookup key"),
    );
    for (table, expected_index, key_str) in [
        ("limit_hits", "limit_hits_key_xid", "k-scale-hits"),
        ("limit_bytes", "limit_bytes_key_xid", "b-scale-bytes"),
    ] {
        let lookup_hex = encode_hex(&lookup_value(
            &lk,
            LookupDomain::LimitKey,
            key_str.as_bytes(),
        ));
        let pool_inner = ctx.pool().inner().clone();
        let schema_name = s.to_owned();
        let plan_json: Value = ctx
            .pool()
            .runtime()
            .block_on(async move {
                let mut client = pool_inner.get().await.expect("pool client");
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let xmax_text: String = tx
                    .query_one(
                        "SELECT pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot())::pg_catalog.text",
                        &[],
                    )
                    .await
                    .expect("snap xmax")
                    .get(0);
                let msgs = tx
                    .simple_query(&format!(
                        "EXPLAIN (ANALYZE, FORMAT JSON) \
                         SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, \
                                write_xid::pg_catalog.text \
                         FROM {schema_name}.{table} \
                         WHERE key_lookup OPERATOR(pg_catalog.=) ANY(ARRAY[E'\\\\x{lookup_hex}'::bytea]) \
                           AND write_xid OPERATOR(pg_catalog.>=) '{xmax_text}'::pg_catalog.text::pg_catalog.xid8"
                    ))
                    .await
                    .expect("explain analyze");
                let mut json_buf = String::new();
                for msg in msgs {
                    if let tokio_postgres::SimpleQueryMessage::Row(row) = msg
                        && let Some(line) = row.get(0)
                    {
                        json_buf.push_str(line);
                    }
                }
                let parsed: Value =
                    serde_json::from_str(&json_buf).expect("parse EXPLAIN JSON");
                tx.commit().await.expect("commit explain");
                Ok(parsed)
            })
            .expect("run explain");

        let root = &plan_json[0]["Plan"];
        let mut nodes = Vec::new();
        walk_plan_nodes(root, &mut nodes);
        let used_xid_index = nodes.iter().any(|n| {
            n.get("Index Name").and_then(Value::as_str) == Some(expected_index)
                && matches!(
                    n.get("Node Type").and_then(Value::as_str),
                    Some("Index Scan" | "Index Only Scan" | "Bitmap Index Scan")
                )
        });
        assert!(
            used_xid_index,
            "{table}: expected fast-path delta query to use index `{expected_index}`, got plan: {plan_json}"
        );
        assert!(
            !nodes.iter().any(|n| matches!(
                n.get("Node Type").and_then(Value::as_str),
                Some("Seq Scan" | "Aggregate" | "Sort")
            )),
            "{table}: fast-path delta query must not Seq Scan, Aggregate, or Sort: {plan_json}"
        );
        // PostgreSQL 18 reports `Actual Rows` as a fractional per-loop average (`0.0`); earlier
        // versions report an integer, so read it as a float either way.
        let actual_rows = root
            .get("Actual Rows")
            .and_then(Value::as_f64)
            .expect("Actual Rows");
        assert_eq!(
            actual_rows, 0.0,
            "{table}: zero-delta fast-path query on 500-row window must scan 0 rows, got {actual_rows}"
        );
    }
}

#[test]
fn limit_window_xip_handles_long_running_tx_and_out_of_order_bytes_commits() {
    let (_content, _kr, _admin, _kr_admin, _pg_kr, ctx, _stores) = setup_hardening_env();
    let warm = PgLimitStore::new(ctx.clone());
    let peer = PgLimitStore::new(ctx.clone());
    let s = ctx.schema().as_str().to_owned();
    let now = 1_750_000_000_000_i64;
    let window_ms = 600_000_i64;

    // 1. Long-running unrelated write transaction (`xip` non-empty): warm reads must stay O(delta),
    //    never re-scanning rows written while the unrelated transaction remains open.
    assert_eq!(
        warm.hit("k-long-tx", 10_000, window_ms, now).unwrap(),
        Admission::Allowed
    );
    warm.bytes_add("b-long-tx", 10, window_ms, now).unwrap();
    assert_eq!(
        warm.bytes_admit("b-long-tx", 100_000, window_ms, now + 1)
            .unwrap(),
        Admission::Allowed
    );

    let (tx_ready_tx, tx_ready_rx) = std::sync::mpsc::sync_channel::<()>(1);
    let (tx_release_tx, tx_release_rx) = std::sync::mpsc::sync_channel::<()>(1);
    let pool_hold = ctx.pool().inner().clone();
    let rt_hold = std::sync::Arc::clone(ctx.pool().runtime());
    let holder = std::thread::spawn(move || {
        rt_hold
            .block_on(async move {
                let mut client = pool_hold.get().await.expect("holder client");
                let tx = client.transaction().await.expect("holder begin");
                let _: String = tx
                    .query_one(
                        "SELECT pg_catalog.pg_current_xact_id()::pg_catalog.text",
                        &[],
                    )
                    .await
                    .expect("assign unrelated xid")
                    .get(0);
                tx_ready_tx.send(()).unwrap();
                let _ = tx_release_rx.recv();
                tx.rollback().await.expect("holder rollback");
                Ok(())
            })
            .expect("holder tx");
    });
    tx_ready_rx.recv().expect("unrelated tx holds active xid");

    // Append 25 hits and 25 byte rows (paired with `bytes_admit` like real requests) while the
    // unrelated tx stays open: `snap.xmax` must keep advancing past the open tx's XID so per-call
    // delta scans stay O(1), never growing toward 25.
    for i in 1..=25_i64 {
        assert_eq!(
            warm.hit("k-long-tx", 10_000, window_ms, now + i).unwrap(),
            Admission::Allowed
        );
        warm.bytes_add("b-long-tx", 10, window_ms, now + i).unwrap();
        assert_eq!(
            warm.bytes_admit("b-long-tx", 100_000, window_ms, now + i)
                .unwrap(),
            Admission::Allowed
        );
    }
    let (v_before, f_before, r_before) = warm.window_cache_stats();
    let (d_before, s_before) = warm.window_scan_stats();
    assert_eq!(
        warm.hit("k-long-tx", 10_000, window_ms, now + 50).unwrap(),
        Admission::Allowed
    );
    assert_eq!(
        warm.bytes_admit("b-long-tx", 100_000, window_ms, now + 50)
            .unwrap(),
        Admission::Allowed
    );
    let (v_after, f_after, r_after) = warm.window_cache_stats();
    let (d_after, s_after) = warm.window_scan_stats();
    assert_eq!(
        (v_after, f_after, r_after),
        (v_before, f_before + 2, r_before),
        "long-running unrelated tx must not trigger reconciles or AEAD re-opens"
    );
    assert_eq!(
        (d_after, s_after),
        (d_before, s_before),
        "long-running unrelated tx must fetch 0 delta rows on steady-state warm reads (got delta={})",
        d_after - d_before
    );
    let _ = tx_release_tx.send(());
    holder.join().expect("holder joined");

    // 2. Out-of-order concurrent `limit_bytes` commit:
    //    Seed a genuine sealed 100-byte row `R`, copy its columns, delete it, then re-insert `R` in
    //    an uncommitted transaction `tx1` (earlier XID `x1`). Commit a 50-byte row via `peer`
    //    (later XID `x2 > x1`), warm `warm.bytes_admit` (caches `x2` while `x1` is in `xip`),
    //    then commit `tx1`. The next `warm.bytes_admit` MUST see `R` (total 150 >= 100 -> Refused)
    //    via the fast path (`reconcile_fallbacks` unchanged, 1 delta row verified).
    peer.bytes_add("k-ooo", 100, window_ms, now)
        .expect("seed genuine sealed row R");
    let lk = LookupKey::from_zeroizing(
        ctx.keyring()
            .long_lived_key(STATE_LOOKUP_KEY)
            .expect("state_lookup key"),
    );
    let ooo_lookup = lookup_value(&lk, LookupDomain::LimitKey, b"k-ooo");

    struct SavedLimitByteRow {
        id: i64,
        key_lookup: Vec<u8>,
        epoch: i64,
        at_ms: i64,
        expires_ms: i64,
        wrapped_key: Vec<u8>,
        sealed_mirror: Vec<u8>,
        sealed_key: Vec<u8>,
    }

    let saved_row = {
        let pool_inner = ctx.pool().inner().clone();
        let s_name = s.clone();
        let kl = ooo_lookup.clone();
        ctx.pool()
            .runtime()
            .block_on(async move {
                let mut client = pool_inner.get().await.expect("pool client");
                let tx = client.transaction().await.expect("begin");
                tx.execute("SET LOCAL umbel.mode = 'admin'", &[])
                    .await
                    .expect("set mode");
                let r = tx
                    .query_one(
                        &format!(
                            "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key \
                             FROM {s_name}.limit_bytes WHERE key_lookup = $1"
                        ),
                        &[&kl],
                    )
                    .await
                    .expect("fetch row R");
                let row = SavedLimitByteRow {
                    id: r.get(0),
                    key_lookup: r.get(1),
                    epoch: r.get(2),
                    at_ms: r.get(3),
                    expires_ms: r.get(4),
                    wrapped_key: r.get(5),
                    sealed_mirror: r.get(6),
                    sealed_key: r.get(7),
                };
                tx.execute(
                    &format!("DELETE FROM {s_name}.limit_bytes WHERE id = $1"),
                    &[&row.id],
                )
                .await
                .expect("delete R before ooo reinsert");
                tx.commit().await.expect("commit delete");
                Ok(row)
            })
            .expect("capture row R")
    };

    let (ooo_ready_tx, ooo_ready_rx) = std::sync::mpsc::sync_channel::<()>(1);
    let (ooo_commit_tx, ooo_commit_rx) = std::sync::mpsc::sync_channel::<()>(1);
    let (ooo_done_tx, ooo_done_rx) = std::sync::mpsc::sync_channel::<()>(1);
    let pool_ooo = ctx.pool().inner().clone();
    let rt_ooo = std::sync::Arc::clone(ctx.pool().runtime());
    let s_ooo = s.clone();
    let ooo_writer = std::thread::spawn(move || {
        rt_ooo
            .block_on(async move {
                let mut client = pool_ooo.get().await.expect("ooo client");
                let tx = client.transaction().await.expect("ooo begin");
                tx.execute("SET LOCAL umbel.mode = 'admin'", &[])
                    .await
                    .expect("set mode");
                tx.execute(
                    &format!(
                        "INSERT INTO {s_ooo}.limit_bytes \
                         (id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key) \
                         OVERRIDING SYSTEM VALUE \
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
                    ),
                    &[
                        &saved_row.id,
                        &saved_row.key_lookup,
                        &saved_row.epoch,
                        &saved_row.at_ms,
                        &saved_row.expires_ms,
                        &saved_row.wrapped_key,
                        &saved_row.sealed_mirror,
                        &saved_row.sealed_key,
                    ],
                )
                .await
                .expect("ooo insert R");
                ooo_ready_tx.send(()).unwrap();
                ooo_commit_rx.recv().unwrap();
                tx.commit().await.expect("ooo commit R");
                ooo_done_tx.send(()).unwrap();
                Ok(())
            })
            .expect("ooo writer");
    });
    ooo_ready_rx.recv().expect("tx1 inserted R uncommitted");

    // Commit a later-XID 50-byte charge while `tx1` is still uncommitted.
    peer.bytes_add("k-ooo", 50, window_ms, now + 1)
        .expect("later xid bytes_add");
    // Warm `warm` cache: sees only 50 bytes -> Allowed (records `tx1` in `snap.xip`).
    assert_eq!(
        warm.bytes_admit("k-ooo", 100, window_ms, now + 2)
            .expect("warm admit before tx1 commit"),
        Admission::Allowed
    );

    // Commit the earlier-XID `tx1` now!
    ooo_commit_tx.send(()).unwrap();
    ooo_done_rx.recv().expect("tx1 committed");
    ooo_writer.join().expect("ooo writer joined");

    let (v_o, f_o, r_o) = warm.window_cache_stats();
    let (d_o, s_o) = warm.window_scan_stats();
    let post_ooo = warm
        .bytes_admit("k-ooo", 100, window_ms, now + 3)
        .expect("warm admit after out-of-order tx1 commit");
    assert!(
        matches!(post_ooo, Admission::Refused { .. }),
        "out-of-order earlier-XID commit must be observed immediately via snap.xip: got {post_ooo:?}"
    );
    assert_eq!(
        warm.window_cache_stats(),
        (v_o + 1, f_o + 1, r_o),
        "out-of-order commit must resolve on the fast path with 1 AEAD open and 0 reconciles"
    );
    assert_eq!(
        warm.window_scan_stats(),
        (d_o + 1, s_o),
        "out-of-order commit must fetch only the 1 newly visible xip row"
    );
}

#[test]
fn limit_window_runtime_role_cannot_bypass_triggers_or_forge_write_xid_or_delete_gen() {
    let (content, _kr, _admin, _kr_admin, _pg_kr, ctx, stores) = setup_hardening_env();
    let s = ctx.schema().as_str();
    let now = 1_750_000_000_000_i64;

    // 1. Runtime role has SELECT-only privileges on `limit_delete_gen`: UPDATE/DELETE/INSERT must
    //    be refused by PostgreSQL.
    let gen_err = content
        .run_sql_tcp(
            content.runtime(),
            &format!(
                "BEGIN; SET LOCAL umbel.mode = 'admin'; \
                 UPDATE {s}.limit_delete_gen SET gen = 0 WHERE table_kind = 1 AND bucket = 0; \
                 COMMIT;"
            ),
        )
        .expect_err("runtime role must not be allowed to UPDATE limit_delete_gen");
    assert!(
        gen_err.to_string().contains("permission denied"),
        "expected permission denied on limit_delete_gen UPDATE, got: {gen_err}"
    );

    // 2. Runtime role forging `write_xid = '1'::xid8` while tampering `at_ms`: `BEFORE UPDATE`
    //    trigger must unconditionally overwrite `write_xid` with `pg_current_xact_id()` and
    //    `AFTER UPDATE` must bump `limit_delete_gen`, so warm writer fails closed with Corrupt.
    assert_eq!(
        stores
            .limits
            .hit("k-forge-xid", 1, 60_000, now)
            .expect("seed hit"),
        Admission::Allowed
    );
    content
        .run_sql_tcp(
            content.runtime(),
            &format!(
                "BEGIN; SET LOCAL umbel.mode = 'admin'; \
                 UPDATE {s}.limit_hits SET at_ms = {}, write_xid = '1'::xid8; COMMIT;",
                now - 120_000
            ),
        )
        .expect("runtime tamper with forged write_xid");
    let err = stores
        .limits
        .hit("k-forge-xid", 1, 60_000, now + 1_000)
        .expect_err("forged write_xid tamper must fail closed on warm writer");
    assert!(
        matches!(err, StateError::Corrupt { .. }),
        "expected StateError::Corrupt on forged write_xid tamper, got {err:?}"
    );

    // Restore `at_ms` cleanly.
    content
        .run_sql_tcp(
            content.runtime(),
            &format!(
                "BEGIN; SET LOCAL umbel.mode = 'admin'; \
                 UPDATE {s}.limit_hits SET at_ms = {now}; COMMIT;"
            ),
        )
        .expect("restore at_ms");

    // 3. Runtime role moving a row's `key_lookup` from `k-move-src` to `k-move-dst`: both warm
    //    buckets must react — `k-move-dst` receives the moved row and fails closed (`Corrupt` on
    //    mirror `key_lookup` mismatch), while `k-move-src` reconciles and drops the moved row.
    assert_eq!(
        stores
            .limits
            .hit("k-move-src", 1, 60_000, now)
            .expect("seed src"),
        Admission::Allowed
    );
    assert_eq!(
        stores
            .limits
            .hit("k-move-dst", 10, 60_000, now)
            .expect("seed dst"),
        Admission::Allowed
    );
    let lk = LookupKey::from_zeroizing(
        ctx.keyring()
            .long_lived_key(STATE_LOOKUP_KEY)
            .expect("state_lookup key"),
    );
    let src_hex = encode_hex(&lookup_value(&lk, LookupDomain::LimitKey, b"k-move-src"));
    let dst_hex = encode_hex(&lookup_value(&lk, LookupDomain::LimitKey, b"k-move-dst"));
    content
        .run_sql_tcp(
            content.runtime(),
            &format!(
                "BEGIN; SET LOCAL umbel.mode = 'admin'; \
                 UPDATE {s}.limit_hits SET key_lookup = E'\\\\x{dst_hex}'::bytea \
                 WHERE key_lookup = E'\\\\x{src_hex}'::bytea; COMMIT;"
            ),
        )
        .expect("move key_lookup");

    let dst_err = stores
        .limits
        .hit("k-move-dst", 10, 60_000, now + 1_000)
        .expect_err("moved row into warm k-move-dst must fail closed as Corrupt");
    assert!(
        matches!(dst_err, StateError::Corrupt { .. }),
        "expected StateError::Corrupt on k-move-dst, got {dst_err:?}"
    );
    assert_eq!(
        stores
            .limits
            .hit("k-move-src", 1, 60_000, now + 1_000)
            .expect("k-move-src reconciles after key_lookup move"),
        Admission::Allowed,
        "warm k-move-src bucket must reconcile on limit_delete_gen bump and drop the moved row"
    );
}

#[test]
fn limit_window_upgrade_from_pre_write_xid_schema_preserves_rows_and_limits() {
    let (content, _kr, admin, _kr_admin, _pg_kr, ctx, _stores) = setup_hardening_env();
    let pre_store = PgLimitStore::new(ctx.clone());
    let s = ctx.schema().as_str();
    let now = 1_750_000_000_000_i64;
    let window_ms = 60_000_i64;

    // 1. Seed valid sealed `limit_hits` and `limit_bytes` rows before simulating a pre-#4341
    //    `@state` schema (no `write_xid`, no `limit_*_key_xid`, no `limit_delete_gen`, no triggers).
    assert_eq!(
        pre_store
            .hit("k-legacy-hit", 2, window_ms, now)
            .expect("legacy hit 1"),
        Admission::Allowed
    );
    assert_eq!(
        pre_store
            .hit("k-legacy-hit", 2, window_ms, now + 10)
            .expect("legacy hit 2"),
        Admission::Allowed
    );
    pre_store
        .bytes_add("b-legacy-bytes", 60, window_ms, now)
        .expect("legacy bytes 1");
    pre_store
        .bytes_add("b-legacy-bytes", 40, window_ms, now + 10)
        .expect("legacy bytes 2");

    content
        .run_sql_tcp(
            content.admin(),
            &format!(
                "BEGIN; SET LOCAL umbel.mode = 'admin'; \
                 DROP TRIGGER limit_hits_stamp_xid ON {s}.limit_hits; \
                 DROP TRIGGER limit_hits_after_delete ON {s}.limit_hits; \
                 DROP TRIGGER limit_hits_after_update ON {s}.limit_hits; \
                 DROP TRIGGER limit_hits_after_truncate ON {s}.limit_hits; \
                 DROP TRIGGER limit_bytes_stamp_xid ON {s}.limit_bytes; \
                 DROP TRIGGER limit_bytes_after_delete ON {s}.limit_bytes; \
                 DROP TRIGGER limit_bytes_after_update ON {s}.limit_bytes; \
                 DROP TRIGGER limit_bytes_after_truncate ON {s}.limit_bytes; \
                 DROP FUNCTION {s}.limit_stamp_write_xid(); \
                 DROP FUNCTION {s}.limit_bump_delete_gen_rows(); \
                 DROP FUNCTION {s}.limit_bump_delete_gen_trunc(); \
                 DROP INDEX {s}.limit_hits_key_xid; \
                 DROP INDEX {s}.limit_bytes_key_xid; \
                 ALTER TABLE {s}.limit_hits DROP COLUMN write_xid; \
                 ALTER TABLE {s}.limit_bytes DROP COLUMN write_xid; \
                 DROP TABLE {s}.limit_delete_gen; \
                 COMMIT;"
            ),
        )
        .expect("downgrade @state to pre-write_xid schema");

    // Confirm `write_xid` and `limit_delete_gen` are genuinely absent before upgrading.
    let pre_check = content
        .run_sql_tcp(
            content.admin(),
            &format!(
                "SELECT \
                     EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a \
                             JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
                             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                             WHERE n.nspname = '{s}' AND c.relname = 'limit_hits' \
                               AND a.attname = 'write_xid' AND NOT a.attisdropped), \
                     EXISTS (SELECT 1 FROM pg_catalog.pg_class c \
                             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                             WHERE n.nspname = '{s}' AND c.relname = 'limit_delete_gen');"
            ),
        )
        .expect("check downgraded schema");
    assert_eq!(pre_check.trim(), "f|f");

    // 2. Run the new migration on the existing pre-#4341 schema: must succeed cleanly without
    //    failing on index-before-column order.
    let report = migrate_state(&admin, ctx.schema(), content.runtime().user(), "pg-upgrade")
        .expect("upgrade migrate_state on existing schema must succeed");
    assert_eq!(report.status, MigrationStatus::UpToDate);

    let post_check = content
        .run_sql_tcp(
            content.admin(),
            &format!(
                "BEGIN; SET LOCAL umbel.mode = 'admin'; \
                 SELECT \
                     (SELECT count(*) FROM {s}.limit_delete_gen), \
                     (SELECT count(*) FROM {s}.limit_hits WHERE write_xid = '0'::xid8), \
                     (SELECT count(*) FROM {s}.limit_bytes WHERE write_xid = '0'::xid8); \
                 COMMIT;"
            ),
        )
        .expect("verify upgraded schema and legacy rows");
    let counts_line = post_check
        .lines()
        .find(|line| line.contains('|'))
        .expect("upgrade counts row");
    assert_eq!(counts_line.trim(), "512|2|2");

    // 3. Fresh store reads back legacy rows accurately, enforces limits, and uses the fast path
    //    for subsequent traffic.
    let post_store = PgLimitStore::new(ctx.clone());
    assert!(
        matches!(
            post_store
                .hit("k-legacy-hit", 2, window_ms, now + 20)
                .expect("legacy hit refused at limit"),
            Admission::Refused { .. }
        ),
        "legacy limit_hits rows must enforce the limit after upgrade"
    );
    assert!(
        matches!(
            post_store
                .bytes_admit("b-legacy-bytes", 100, window_ms, now + 20)
                .expect("legacy bytes refused at limit"),
            Admission::Refused { .. }
        ),
        "legacy limit_bytes rows must enforce the limit after upgrade"
    );

    // Next call on the warmed key stays on the fast path (0 reconciles, 0 delta rows).
    let (v0, f0, r0) = post_store.window_cache_stats();
    let (d0, s0) = post_store.window_scan_stats();
    assert_eq!(
        post_store
            .hit("k-legacy-hit", 5, window_ms, now + 30)
            .expect("new hit after upgrade"),
        Admission::Allowed
    );
    assert_eq!(
        post_store
            .bytes_admit("b-legacy-bytes", 200, window_ms, now + 30)
            .expect("warm bytes_admit after upgrade"),
        Admission::Allowed
    );
    assert_eq!(post_store.window_cache_stats(), (v0, f0 + 2, r0));
    assert_eq!(post_store.window_scan_stats(), (d0, s0));

    // 4. Runtime-role tampering of a legacy `write_xid = '0'::xid8` row still fires the trigger
    //    and fails closed with `StateError::Corrupt`.
    content
        .run_sql_tcp(
            content.runtime(),
            &format!(
                "BEGIN; SET LOCAL umbel.mode = 'admin'; \
                 UPDATE {s}.limit_hits SET at_ms = {} WHERE write_xid = '0'::xid8; COMMIT;",
                now - 500_000
            ),
        )
        .expect("runtime tamper legacy row");
    let err = post_store
        .hit("k-legacy-hit", 5, window_ms, now + 40)
        .expect_err("tampered legacy row must fail closed as Corrupt");
    assert!(
        matches!(err, StateError::Corrupt { .. }),
        "expected StateError::Corrupt on tampered legacy row, got {err:?}"
    );
}

#[test]
fn limit_window_own_xid_in_xip_prevents_commit_race_and_commit_error_over_admission() {
    let (_content, _kr, _admin, _kr_admin, _pg_kr, ctx, _stores) = setup_hardening_env();
    let now = 1_750_000_000_000_i64;
    let window_ms = 60_000_i64;

    // Part 1: T1 commits hit #2 (at limit 2) and pauses BEFORE updating `hits_cache`. T2 sharing
    // the same `PgLimitStore` (`hits_cache`) calls `hit()` at limit 2 and MUST see T1's committed
    // row via `own_xid` in `wm.snap.xip` and refuse (never admitting a 3rd hit).
    let armed = Arc::new(AtomicBool::new(false));
    let (entered_tx, entered_rx) = mpsc::sync_channel::<()>(1);
    let (release_tx, release_rx) = mpsc::sync_channel::<()>(1);
    let release_rx = Arc::new(std::sync::Mutex::new(release_rx));

    let armed_hook = Arc::clone(&armed);
    let release_rx_hook = Arc::clone(&release_rx);
    let store_t1 = PgLimitStore::new(ctx.clone()).with_after_hit_commit_hook(Arc::new(move || {
        if armed_hook.swap(false, Ordering::SeqCst) {
            entered_tx.send(()).expect("signal T1 post-commit pause");
            release_rx_hook
                .lock()
                .expect("release lock")
                .recv()
                .expect("wait for T2 to finish");
        }
        Ok(())
    }));
    let store_t2 = store_t1.clone();

    // Seed hit #1 (count = 1/2) so the cache is warm before the race.
    assert_eq!(
        store_t1
            .hit("k-commit-race", 2, window_ms, now)
            .expect("seed hit 1"),
        Admission::Allowed
    );

    armed.store(true, Ordering::SeqCst);
    let t1_store = store_t1.clone();
    let t1 = thread::spawn(move || t1_store.hit("k-commit-race", 2, window_ms, now + 10));

    // Wait until T1 has durably committed hit #2 on PostgreSQL, before T1 touches `hits_cache`.
    entered_rx.recv().expect("T1 reached post-commit hook");

    let (_, _, r_before) = store_t2.window_cache_stats();
    let t2_adm = store_t2
        .hit("k-commit-race", 2, window_ms, now + 20)
        .expect("T2 hit during T1 post-commit window");
    assert!(
        matches!(t2_adm, Admission::Refused { .. }),
        "T2 must see T1's committed hit #2 via own_xid in xip and refuse, got {t2_adm:?}"
    );
    let (_, _, r_after) = store_t2.window_cache_stats();
    assert_eq!(
        r_after, r_before,
        "T2 should fetch T1's row on the xip fast path without falling back to reconcile"
    );

    release_tx.send(()).expect("resume T1");
    assert_eq!(
        t1.join().expect("join T1").expect("T1 hit 2"),
        Admission::Allowed
    );
    assert!(
        matches!(
            store_t2
                .hit("k-commit-race", 2, window_ms, now + 30)
                .expect("post-race hit"),
            Admission::Refused { .. }
        ),
        "post-race call must remain refused at limit 2"
    );

    // Part 2: `tx.commit()` succeeds on PostgreSQL, then returns a client-side error before cache
    // update. `decide()` drops the loaded bucket on error AND `own_xid` was in `xip`, so the next
    // call MUST see hit #2 and refuse rather than hiding it.
    let fail_once = Arc::new(AtomicBool::new(false));
    let fail_once_hook = Arc::clone(&fail_once);
    let err_store =
        PgLimitStore::new(ctx.clone()).with_after_hit_commit_hook(Arc::new(move || {
            if fail_once_hook.swap(false, Ordering::SeqCst) {
                return Err(StoreError::Unavailable { retryable: true });
            }
            Ok(())
        }));

    assert_eq!(
        err_store
            .hit("k-commit-err", 2, window_ms, now)
            .expect("seed err key hit 1"),
        Admission::Allowed
    );
    fail_once.store(true, Ordering::SeqCst);
    let err = err_store
        .hit("k-commit-err", 2, window_ms, now + 10)
        .expect_err("simulated post-commit error must propagate");
    assert!(
        matches!(err, StateError::Unavailable { .. }),
        "expected StateError::Unavailable, got {err:?}"
    );
    let after_err = err_store
        .hit("k-commit-err", 2, window_ms, now + 20)
        .expect("call after post-commit error");
    assert!(
        matches!(after_err, Admission::Refused { .. }),
        "hit #2 committed before client disconnect must remain visible and enforce limit 2, got {after_err:?}"
    );
}

#[test]
fn limit_window_expiring_short_window_stays_bounded_without_reconcile() {
    let (_content, _kr, _admin, _kr_admin, _pg_kr, ctx, _stores) = setup_hardening_env();
    let warm = PgLimitStore::new(ctx.clone());
    let peer = PgLimitStore::new(ctx.clone());
    let now = 1_750_000_000_000_i64;
    let window_ms = 200_i64;

    // 1. Seed 200 unexpired rows spread 1 ms apart over [now, now + 199] in both tables, then warm
    //    `bytes_admit` so both caches hold a complete 200-row window before expiration begins.
    for i in 0..200_i64 {
        assert_eq!(
            warm.hit("k-expire-hits", 10_000, window_ms, now + i)
                .expect("seed expiring hit"),
            Admission::Allowed
        );
        warm.bytes_add("b-expire-bytes", 10, window_ms, now + i)
            .expect("seed expiring bytes");
    }
    assert_eq!(
        warm.bytes_admit("b-expire-bytes", 100_000, window_ms, now + 199)
            .expect("warm expiring bytes_admit"),
        Admission::Allowed
    );

    // 2. Advance `now_ms` by +2 ms on each of 60 calls over [now + 200, now + 318]. Every single
    //    call expires and purges 2 old rows in the caller's own bucket while ~140–200 unexpired
    //    rows stay live in the window. Folding the caller's own purge into `delete_gens` must keep
    //    every call on the O(delta) fast path with ZERO reconcile scans and ZERO AEAD opens:
    //    - 60 expiring `hit` calls scan 0 delta rows and 0 reconcile rows.
    //    - 60 expiring `bytes_add` + `bytes_admit` pairs scan 0 delta rows and 0 reconcile rows.
    let (v0, f0, r0) = warm.window_cache_stats();
    let (d0, s0) = warm.window_scan_stats();
    for step in 0..60_i64 {
        let t = now + 200 + step * 2;
        assert_eq!(
            warm.hit("k-expire-hits", 10_000, window_ms, t)
                .expect("steady-state expiring hit"),
            Admission::Allowed
        );
    }
    assert_eq!(
        warm.window_cache_stats(),
        (v0, f0 + 60, r0),
        "60 self-purging hit calls must stay on fast path with 0 reconciles and 0 AEAD opens"
    );
    assert_eq!(
        warm.window_scan_stats(),
        (d0, s0),
        "60 self-purging hit calls must scan 0 delta and 0 reconcile rows"
    );

    // Now run 60 self-purging `bytes_add` + `bytes_admit` pairs: the first `bytes_admit` after
    // the 60 `hit` XIDs fetches at most the 1 row written by `bytes_add #0` (0 AEAD opens), and
    // every subsequent pair scans 0 delta rows and 0 reconcile rows.
    let (vb0, fb0, rb0) = warm.window_cache_stats();
    let (db0, sb0) = warm.window_scan_stats();
    for step in 0..60_i64 {
        let t = now + 200 + step * 2;
        warm.bytes_add("b-expire-bytes", 10, window_ms, t)
            .expect("steady-state expiring bytes_add");
        assert_eq!(
            warm.bytes_admit("b-expire-bytes", 100_000, window_ms, t)
                .expect("steady-state expiring bytes_admit"),
            Admission::Allowed
        );
    }
    assert_eq!(
        warm.window_cache_stats(),
        (vb0, fb0 + 60, rb0),
        "60 self-purging bytes_add+bytes_admit pairs must stay on fast path with 0 reconciles and 0 AEAD opens"
    );
    let (db1, sb1) = warm.window_scan_stats();
    assert_eq!(
        sb1, sb0,
        "60 self-purging bytes_add+bytes_admit pairs must scan 0 reconcile rows"
    );
    assert!(
        db1 - db0 <= 1,
        "60 self-purging bytes_add+bytes_admit pairs must scan <= 1 total delta row, got {}",
        db1 - db0
    );

    // 3. Verify exact admission counts after 60 expiring purges: at `t_last = now + 318`,
    //    unexpired timestamps are strictly `> now + 118` (`now + 119..=now + 199` = 81 seeded rows
    //    + 60 newly inserted rows = 141 active rows, and 141 * 10 = 1,410 active bytes).
    let t_last = now + 318;
    assert!(
        matches!(
            warm.hit("k-expire-hits", 141, window_ms, t_last)
                .expect("exact hit count at limit"),
            Admission::Refused { .. }
        ),
        "active hit count must equal 141 (refused at limit 141)"
    );
    assert_eq!(
        warm.hit("k-expire-hits", 142, window_ms, t_last)
            .expect("exact hit count at limit + 1"),
        Admission::Allowed
    );
    assert!(
        matches!(
            warm.bytes_admit("b-expire-bytes", 1_410, window_ms, t_last)
                .expect("exact bytes sum at limit"),
            Admission::Refused { .. }
        ),
        "active byte sum must equal 1,410 (refused at limit 1,410)"
    );
    assert_eq!(
        warm.bytes_admit("b-expire-bytes", 1_411, window_ms, t_last)
            .expect("exact bytes sum at limit + 1"),
        Admission::Allowed
    );

    // 4. Peer purge in the same bucket must NOT be swallowed by local folding: `warm` reconciles
    //    once (reusing all surviving rows via batched single-lock lookup with 0 AEAD opens for
    //    survivors, verifying only the peer's 1 new row) and immediately resumes fast-path reads.
    let t_peer = t_last + 10;
    assert_eq!(
        peer.hit("k-expire-hits", 10_000, window_ms, t_peer)
            .expect("peer expiring hit + purge"),
        Admission::Allowed
    );
    let (vp, fp, rp) = warm.window_cache_stats();
    assert_eq!(
        warm.hit("k-expire-hits", 10_000, window_ms, t_peer)
            .expect("warm reconciles peer purge"),
        Admission::Allowed
    );
    assert_eq!(
        warm.window_cache_stats(),
        (vp + 1, fp, rp + 1),
        "peer purge must trigger exactly 1 reconcile verifying only the 1 new peer row"
    );
    let (v_after, f_after, r_after) = warm.window_cache_stats();
    let (d_after, s_after) = warm.window_scan_stats();
    assert_eq!(
        warm.hit("k-expire-hits", 10_000, window_ms, t_peer)
            .expect("warm returns to fast path after peer purge"),
        Admission::Allowed
    );
    assert_eq!(warm.window_cache_stats(), (v_after, f_after + 1, r_after));
    assert_eq!(warm.window_scan_stats(), (d_after, s_after));
}

#[test]
fn limit_window_delayed_writer_does_not_resurrect_cross_key_purged_row() {
    let (_content, _kr, _admin, _kr_admin, _pg_kr, ctx, _stores) = setup_hardening_env();
    let now = 1_750_000_000_000_i64;

    // Key A is warm with 1 hit at `now` (60s window). T1 commits a short-lived hit on A
    // (`at_ms = now + 100`, `window_ms = 10` -> `expires_ms = now + 110`) and pauses BEFORE
    // updating `hits_cache`. While T1 is paused, a hit on a different key B purges A's
    // short-lived row and advances A's `limit_delete_gen` bucket while A's cached `snap` still
    // excludes T1's XID. When T1 resumes, it MUST NOT resurrect the deleted row into A's cache.
    let armed = Arc::new(AtomicBool::new(false));
    let (entered_tx, entered_rx) = mpsc::sync_channel::<()>(1);
    let (release_tx, release_rx) = mpsc::sync_channel::<()>(1);
    let release_rx = Arc::new(std::sync::Mutex::new(release_rx));

    let armed_hook = Arc::clone(&armed);
    let release_rx_hook = Arc::clone(&release_rx);
    let store_a = PgLimitStore::new(ctx.clone()).with_after_hit_commit_hook(Arc::new(move || {
        if armed_hook.swap(false, Ordering::SeqCst) {
            entered_tx.send(()).expect("signal T1 post-commit pause");
            release_rx_hook
                .lock()
                .expect("release lock")
                .recv()
                .expect("wait for cross-key purge");
        }
        Ok(())
    }));
    let store_b = store_a.clone();

    assert_eq!(
        store_a
            .hit("k-resurrect-a", 10, 60_000, now)
            .expect("seed warm key A"),
        Admission::Allowed
    );

    armed.store(true, Ordering::SeqCst);
    let t1_store = store_a.clone();
    let t1 = thread::spawn(move || t1_store.hit("k-resurrect-a", 10, 10, now + 100));

    entered_rx.recv().expect("T1 paused after commit");

    // Cross-key hit on B at `now + 500` purges A's short-lived row (`expires_ms = now + 110`)
    // and advances A's bucket `delete_gen` from G to G+1.
    assert_eq!(
        store_b
            .hit("k-purger-b", 10, 60_000, now + 500)
            .expect("cross-key B purge"),
        Admission::Allowed
    );

    // Resume T1 so its delayed `apply_local_commit` runs after B already bumped A's bucket gen.
    release_tx.send(()).expect("resume T1");
    assert_eq!(
        t1.join().expect("join T1").expect("T1 short-lived hit"),
        Admission::Allowed
    );

    // At `t = now + 60_050` with a 60s window `(now + 50, now + 60_050]`:
    // - A's original row (`at_ms = now`) is outside the window.
    // - A's short-lived row (`at_ms = now + 100`) was DELETED by B.
    // True count in PostgreSQL is 0, so `limit = 1` MUST allow (never falsely refuse due to a
    // resurrected cached row).
    let adm = store_b
        .hit("k-resurrect-a", 1, 60_000, now + 60_050)
        .expect("longer-window hit on A after cross-key purge");
    assert_eq!(
        adm,
        Admission::Allowed,
        "delayed writer must not resurrect a row deleted by another key's purge"
    );
}

#[test]
fn limit_window_pinned_reader_does_not_undercount_after_peer_and_local_cross_key_purge() {
    let (_content, _kr, _admin, _kr_admin, _pg_kr, ctx, _stores) = setup_hardening_env();
    let now = 1_750_000_000_000_i64;

    let lk = LookupKey::from_zeroizing(
        ctx.keyring()
            .long_lived_key(STATE_LOOKUP_KEY)
            .expect("state_lookup key"),
    );
    let key_a = "b-pinned-a";
    let bucket_a = lookup_value(&lk, LookupDomain::LimitKey, key_a.as_bytes())[0];
    let key_peer_same_bucket = (0_u32..)
        .map(|i| format!("b-peer-same-bucket-{i}"))
        .find(|cand| lookup_value(&lk, LookupDomain::LimitKey, cand.as_bytes())[0] == bucket_a)
        .expect("find sibling key in same delete_gen bucket");

    let armed = Arc::new(AtomicBool::new(false));
    let (pinned_tx, pinned_rx) = mpsc::sync_channel::<()>(1);
    let (release_tx, release_rx) = mpsc::sync_channel::<()>(1);
    let release_rx = Arc::new(std::sync::Mutex::new(release_rx));

    let armed_hook = Arc::clone(&armed);
    let release_rx_hook = Arc::clone(&release_rx);
    let warm =
        PgLimitStore::new(ctx.clone()).with_before_bytes_window_load_hook(Arc::new(move || {
            if armed_hook.swap(false, Ordering::SeqCst) {
                pinned_tx.send(()).expect("signal reader pinned at G");
                release_rx_hook
                    .lock()
                    .expect("release lock")
                    .recv()
                    .expect("wait for peer + local cross-key purges");
            }
        }));
    let peer = PgLimitStore::new(ctx.clone());

    // 1. Seed key A with two 60-byte samples (sum = 120): A1 expires at `now + 100`, A2 stays live
    //    until `now + 60_000`. Seed sibling key P in the SAME `limit_delete_gen` bucket expiring
    //    earlier (`now + 50`), and warm `warm`'s cache for A at generation G.
    warm.bytes_add(key_a, 60, 100, now)
        .expect("seed A1 (expiring)");
    warm.bytes_add(key_a, 60, 60_000, now)
        .expect("seed A2 (live)");
    peer.bytes_add(&key_peer_same_bucket, 10, 50, now)
        .expect("seed P1 in same bucket");
    assert_eq!(
        warm.bytes_admit(key_a, 1_000, 60_000, now + 10)
            .expect("warm A at G"),
        Admission::Allowed
    );

    // 2. Start reader R calling `bytes_admit(A, limit = 100, window = 60_000, now + 20)`. Its
    //    `REPEATABLE READ` snapshot pins generation G (seeing BOTH A1=60 and A2=60, sum=120 >= 100)
    //    and pauses before calling `load_verified_window`.
    armed.store(true, Ordering::SeqCst);
    let reader_store = warm.clone();
    let reader = thread::spawn(move || reader_store.bytes_admit(key_a, 100, 60_000, now + 20));
    pinned_rx.recv().expect("reader pinned snapshot at G");

    // 3. Peer purge expires P1 (`expires_ms = now + 50 <= now + 60`), moving `bucket_a` G -> G+1.
    peer.bytes_add("b-peer-trigger", 1, 60_000, now + 60)
        .expect("peer purge bumps bucket_a G -> G+1");

    // 4. Local cross-key write on B expires A1 (`expires_ms = now + 100 <= now + 200`), moving
    //    `bucket_a` G+1 -> G+2. Because `warm`'s cache for A is still at G (two generations behind
    //    G+2), `apply_local_commit` MUST NOT remove A1 while leaving A's watermark at G.
    warm.bytes_add("b-local-purger", 1, 60_000, now + 200)
        .expect("local cross-key purge bumps bucket_a G+1 -> G+2");

    // 5. Release reader R pinned at G: it MUST see sum = 120 >= 100 and refuse (never undercount
    //    A1 by accepting a mutated cache bucket still advertising G).
    release_tx.send(()).expect("resume pinned reader");
    let adm = reader
        .join()
        .expect("join reader")
        .expect("pinned reader bytes_admit");
    assert!(
        matches!(adm, Admission::Refused { .. }),
        "pinned reader at generation G must see both A1+A2 (120 >= 100) and refuse, got {adm:?}"
    );
}

/// The window cache survives the keyring cache's periodic reconciliation when no key was
/// retired, and still honours the erasure bound when one was (#4422): after a window's epoch key
/// is deleted out of band without a generation bump, the first admission after `reload_interval`
/// re-fetches the window and fails closed, as it did before the key-set stamp.
#[test]
fn limit_window_survives_unchanged_keyring_reload_and_fails_after_epoch_key_deleted() {
    use std::time::{Duration, Instant};

    let reload = Duration::from_secs(2);
    let (_content, keyring_cluster, _admin, _kr_admin, _pg_kr, ctx, _stores) =
        setup_hardening_env_with_reload(reload);
    let store = PgLimitStore::new(ctx.clone());
    let now = 1_750_000_000_000_i64;
    let window_ms = 600_000_i64;
    for i in 0..20_i64 {
        store
            .bytes_add("b-reload", 10, window_ms, now + i)
            .expect("seed bytes");
    }
    let admit = |at: i64| store.bytes_admit("b-reload", 1_000_000, window_ms, at);
    assert_eq!(admit(now + 50).expect("catch up"), Admission::Allowed);
    assert_eq!(admit(now + 51).expect("warm read"), Admission::Allowed);

    // Keep reading through more than one `reload_interval`, so the keyring cache runs at least
    // one full live-set reconciliation (each read forces a generation check, which also keeps
    // the idle reaper away). Nothing was retired, so every read stays on the fast path: no
    // reconcile fallback and no AEAD verification of the window again.
    let (v0, f0, r0) = store.window_cache_stats();
    let started = Instant::now();
    let mut reads = 0;
    while started.elapsed() < reload + reload / 2 {
        assert_eq!(
            admit(now + 100).expect("read across reload"),
            Admission::Allowed
        );
        reads += 1;
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(
        store.window_cache_stats(),
        (v0, f0 + reads, r0),
        "a keyring reload that retires no key must not re-fetch or re-verify the window"
    );

    // Delete the window's epoch key out of band, without advancing the keyring generation.
    keyring_cluster
        .run_sql_socket(
            keyring_cluster.superuser(),
            keyring_cluster.database(),
            &format!(
                "DELETE FROM umbel_keyring.epoch_keys \
                 WHERE schema_name OPERATOR(pg_catalog.=) '{}' AND epoch OPERATOR(pg_catalog.=) 1",
                ctx.schema().as_str()
            ),
        )
        .expect("delete epoch key out of band");
    let deleted_at = Instant::now();

    // Within `reload_interval` the next reconciliation drops the cached key, the stamp advances,
    // and the following admission re-fetches the window and fails closed on the missing key.
    // The last reconciliation ran no later than the deletion, so any admission that starts
    // `reload_interval` after it must reconcile first and must not succeed.
    let (_, _, r1) = store.window_cache_stats();
    let err = loop {
        let call_started = deleted_at.elapsed();
        match admit(now + 200) {
            Ok(adm) => {
                assert_eq!(adm, Admission::Allowed);
                assert!(
                    call_started < reload,
                    "an admission started {call_started:?} after the deletion was served from a \
                     window whose epoch key was retired (reload_interval {reload:?})"
                );
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(err) => break err,
        }
    };
    assert!(
        matches!(&err, StateError::Failed { message, .. } if message.contains("epoch")),
        "missing epoch key must fail the re-fetch closed, got {err:?}"
    );
    assert!(
        store.window_cache_stats().2 > r1,
        "the failing read must be a re-fetch, not the cached fast path"
    );
}

/// `bytes_admit` brackets its `REPEATABLE READ` snapshot with two keyring checks. A periodic
/// reconciliation landing between them withdraws the `state_lookup` pair (it could have found the
/// pair's keys gone) without advancing the key-set stamp, so the admission must still retry and
/// reload the pair rather than search with the one it loaded before (#4422).
#[test]
fn limit_bytes_admit_reloads_lookup_pair_when_reconciliation_lands_mid_admission() {
    use std::sync::atomic::AtomicUsize;
    use std::time::Duration;

    let reload = Duration::from_millis(600);
    let (_content, _kr_cluster, _admin, _kr_admin, _pg_kr, ctx, _stores) =
        setup_hardening_env_with_reload(reload);
    let now = 1_750_000_000_000_i64;
    let window_ms = 600_000_i64;
    PgLimitStore::new(ctx.clone())
        .bytes_add("b-mid-admit", 10, window_ms, now)
        .expect("seed bytes");

    // The first attempt pauses after its first keyring check for longer than `reload_interval`.
    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_hook = Arc::clone(&attempts);
    let hooked =
        PgLimitStore::new(ctx.clone()).with_read_tx_after_begin_hook(Arc::new(move || {
            if attempts_hook.fetch_add(1, Ordering::SeqCst) == 0 {
                thread::sleep(reload + Duration::from_millis(400));
            }
        }));

    // Meanwhile another caller keeps checking the generation, as live traffic does: that keeps
    // the idle reaper away and runs the periodic reconciliation once verification expires, which
    // clears the published pair without retiring any key.
    let stop = Arc::new(AtomicBool::new(false));
    let stop_bg = Arc::clone(&stop);
    let keyring = Arc::clone(ctx.keyring());
    let refresher = thread::spawn(move || {
        while !stop_bg.load(Ordering::SeqCst) {
            keyring
                .force_refresh()
                .expect("background generation check");
            thread::sleep(Duration::from_millis(50));
        }
    });

    let admitted = hooked.bytes_admit("b-mid-admit", 1_000, window_ms, now + 1);
    stop.store(true, Ordering::SeqCst);
    refresher.join().expect("join refresher");
    assert_eq!(admitted.expect("admission"), Admission::Allowed);
    assert_eq!(
        attempts.load(Ordering::SeqCst),
        2,
        "a reconciliation between the two keyring checks must make the admission reload the pair"
    );
}
