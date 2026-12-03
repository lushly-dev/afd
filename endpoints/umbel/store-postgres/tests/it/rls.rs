//! Forced row-level security tests (phase 6 specification, section 4.5):
//! runs a deliberately unfiltered `SELECT` on EVERY table (`umbel_meta` and all 30 space tables)
//! under each conformance reader (`outsider`, `engineer`, `ada`), under no declared mode, under
//! missing/empty `umbel.reader`, under every privileged mode, and as the table owner (`FORCE ROW
//! LEVEL SECURITY`).

use std::collections::BTreeMap;

use serde::Deserialize;
use tokio_postgres::Client;
use umbel_store_postgres::{
    META_SCHEMA, META_TABLES, SPACE_ACCESS_TABLES, SPACE_PRIVILEGED_TABLES, SPACE_SHARED_TABLES,
    SchemaName, TxAccess, TxMode, all_space_tables, begin_read_tx, begin_write_tx, migrate_meta,
    migrate_space, record_certify_scratch,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, test_schema, token_lookup};

const ACCESS_FIXTURE: &str = include_str!("../../../store/fixtures/access/documents.json");

#[derive(Deserialize)]
struct ConformanceFixture {
    readers: BTreeMap<String, Vec<String>>,
}

/// Six distinct access shapes covering every conformance reader (`outsider`, `engineer`, `ada`)
/// plus an unreadable secret group so every reader has both admitted and hidden rows.
const ACCESS_SHAPES: &[&[&str]] = &[
    &["space"],
    &["group:eng"],
    &["principal:human:ada"],
    &["group:ops"],
    &["group:eng", "group:ops"],
    &["group:secret"],
];

/// Identifying `bytea` column for each of the 17 access-checked tables (seeded with `row-{idx}`).
const ACCESS_TABLE_ID_COLS: &[(&str, &str)] = &[
    ("documents", "id_lookup"),
    ("records", "id_lookup"),
    ("changes", "target_lookup"),
    ("graph_nodes", "origin_lookup"),
    ("graph_edges", "origin_lookup"),
    ("memory_records", "record_lookup"),
    ("memory_versions", "record_lookup"),
    ("memory_keys", "record_lookup"),
    ("memory_partitions", "partition_id"),
    ("memory_terms", "record_lookup"),
    ("memory_changes", "record_lookup"),
    ("record_lane", "id_lookup"),
    ("record_terms", "term_lookup"),
    ("record_keys", "value_lookup"),
    ("record_vectors", "wrapped_key"),
    ("record_evidence", "doc_lookup"),
    ("record_decisions", "id_lookup"),
];

fn expected_visible_ids(reader_tokens: &[String]) -> Vec<Vec<u8>> {
    let mut ids: Vec<Vec<u8>> = ACCESS_SHAPES
        .iter()
        .enumerate()
        .filter(|(_, shape)| {
            shape
                .iter()
                .any(|tok| reader_tokens.iter().any(|r| r == tok))
        })
        .map(|(idx, _)| format!("row-{idx}").into_bytes())
        .collect();
    ids.sort();
    ids
}

async fn seed_all_tables(client: &mut Client, schema: &SchemaName) {
    let s = schema.as_str();
    let tx = begin_write_tx(client, TxMode::Derivation)
        .await
        .expect("begin seed tx");

    // Seed umbel_meta tables (schema_version already has 1 row from migrate_meta).
    let b = b"seed".as_slice();
    tx.execute(
        "INSERT INTO umbel_meta.spaces (space_lookup, schema_name, created_at, updated_at) \
         VALUES ($1, $2, 1, 1)",
        &[&b, &s],
    )
    .await
    .expect("seed spaces");
    tx.execute(
        "INSERT INTO umbel_meta.certifications \
         (crate_name, crate_version, schema_version, server_product, server_major, suite_version, \
          system_identifier, outcome, report_json, mac, recorded_at) \
         VALUES ('umbel-store-postgres', '0.1.0', 1, 'PostgreSQL', 18, 4, '1', 'passed', $1, $1, 1)",
        &[&b],
    )
    .await
    .expect("seed certifications");
    tx.execute(
        "INSERT INTO umbel_meta.moves (move_id, space_lookup, state, record_json, mac, updated_at) \
         VALUES ('mv-1', $1, 'verified', $1, $1, 1)",
        &[&b],
    )
    .await
    .expect("seed moves");
    tx.execute(
        "INSERT INTO umbel_meta.epochs (schema_name, epoch, state, created_at) \
         VALUES ($1, 1, 'current', 1)",
        &[&s],
    )
    .await
    .expect("seed epochs");
    tx.execute(
        "INSERT INTO umbel_meta.index_files (schema_name, name_lookup, size_bytes, epoch) \
         VALUES ($1, $2, 64, 1)",
        &[&s, &b],
    )
    .await
    .expect("seed meta index_files");

    // Seed remaining SPACE_SHARED_TABLES (`head`, `graph_applied`, `index_meta`, `record_lane_meta`
    // already have 1 row).
    tx.execute(
        &format!(
            "INSERT INTO {s}.index_atomic \
             (name_lookup, epoch, generation, wrapped_key, sealed_name, sealed_bytes, sealed_mirror) \
             VALUES ($1, 1, 1, $1, $1, $1, $1)"
        ),
        &[&b],
    )
    .await
    .expect("seed index_atomic");
    tx.execute(
        &format!(
            "INSERT INTO {s}.index_files \
             (name_lookup, size_bytes, chunk_count, epoch, wrapped_key, sealed_name, sealed_mirror) \
             VALUES ($1, 64, 1, 1, $1, $1, $1)"
        ),
        &[&b],
    )
    .await
    .expect("seed index_files");
    tx.execute(
        &format!(
            "INSERT INTO {s}.index_chunks (name_lookup, chunk_index, epoch, sealed_bytes) \
             VALUES ($1, 0, 1, $1)"
        ),
        &[&b],
    )
    .await
    .expect("seed index_chunks");
    tx.execute(
        &format!(
            "INSERT INTO {s}.record_kinds \
             (ns, kind, decl_hash, decl_json, stale, generation, postings, updated_rev) \
             VALUES ('fixture', 'note', 'hash', '{{}}', false, 1, 0, 1)"
        ),
        &[],
    )
    .await
    .expect("seed record_kinds");
    tx.execute(
        &format!(
            "INSERT INTO {s}.doc_standing \
             (id_lookup, epoch, wrapped_key, sealed_attest, sealed_mirror) \
             VALUES ($1, 1, $1, $1, $1)"
        ),
        &[&b],
    )
    .await
    .expect("seed doc_standing");

    // Seed all 17 SPACE_ACCESS_TABLES with one row per access shape (6 rows each).
    for (idx, shape) in ACCESS_SHAPES.iter().enumerate() {
        let id_bytes = format!("row-{idx}").into_bytes();
        let rev = (idx + 1) as i64;
        let access: Vec<Vec<u8>> = shape.iter().map(|tok| token_lookup(tok)).collect();

        tx.execute(
            &format!(
                "INSERT INTO {s}.documents \
                 (id_lookup, rev, epoch, collection, doc_type, status, sensitivity, flags, \
                  padded_size, updated_at, access, wrapped_key, sealed_id, sealed_body, \
                  sealed_meta, sealed_mirror) \
                 VALUES ($1, $2, 1, 'handbook', 'note', 'active', 'normal', 0, 256, 1, $3, \
                         $1, $1, $1, $1, $1)"
            ),
            &[&id_bytes, &rev, &access],
        )
        .await
        .expect("seed documents");

        let rec_uid: i64 = tx
            .query_one(
                &format!(
                    "INSERT INTO {s}.records \
                     (ns, kind, id_lookup, rev, epoch, updated_at, access, wrapped_key, \
                      sealed_id, sealed_body, sealed_meta, sealed_mirror) \
                     VALUES ('fixture', 'note', $1, $2, 1, 1, $3, $1, $1, $1, $1, $1) \
                     RETURNING rec_uid"
                ),
                &[&id_bytes, &rev, &access],
            )
            .await
            .expect("seed records")
            .get(0);

        tx.execute(
            &format!(
                "INSERT INTO {s}.changes \
                 (rev, kind, epoch, target_lookup, at, access, wrapped_key, \
                  sealed_target, sealed_meta, sealed_mirror) \
                 VALUES ($1, 'put', 1, $2, 1, $3, $2, $2, $2, $2)"
            ),
            &[&rev, &id_bytes, &access],
        )
        .await
        .expect("seed changes");

        tx.execute(
            &format!(
                "INSERT INTO {s}.graph_nodes \
                 (origin_lookup, node_lookup, kind, epoch, access, wrapped_key, \
                  sealed_origin, sealed_node, sealed_label, sealed_mirror) \
                 VALUES ($1, $1, 'document', 1, $2, $1, $1, $1, $1, $1)"
            ),
            &[&id_bytes, &access],
        )
        .await
        .expect("seed graph_nodes");

        tx.execute(
            &format!(
                "INSERT INTO {s}.graph_edges \
                 (origin_lookup, from_lookup, to_lookup, kind, weight, epoch, access, \
                  wrapped_key, sealed_edge, sealed_mirror) \
                 VALUES ($1, $1, $1, 'links_to', 1, 1, $2, $1, $1, $1)"
            ),
            &[&id_bytes, &access],
        )
        .await
        .expect("seed graph_edges");

        tx.execute(
            &format!(
                "INSERT INTO {s}.memory_partitions \
                 (partition_id, epoch, access, wrapped_key, sealed_access, sealed_mirror) \
                 VALUES ($1, 1, $2, $1, $1, $1)"
            ),
            &[&id_bytes, &access],
        )
        .await
        .expect("seed memory_partitions");

        tx.execute(
            &format!(
                "INSERT INTO {s}.memory_keys \
                 (record_lookup, partition_id, epoch, access, wrapped_key, sealed_mirror) \
                 VALUES ($1, $1, 1, $2, $1, $1)"
            ),
            &[&id_bytes, &access],
        )
        .await
        .expect("seed memory_keys");

        tx.execute(
            &format!(
                "INSERT INTO {s}.memory_records \
                 (record_lookup, partition_id, epoch, class, owner_lookup, expires_at, \
                  created_rev, stored_bytes, sensitivity, access, sealed_record, sealed_mirror) \
                 VALUES ($1, $1, 1, 'semantic', $1, 999999, $2, 64, 'normal', $3, $1, $1)"
            ),
            &[&id_bytes, &rev, &access],
        )
        .await
        .expect("seed memory_records");

        tx.execute(
            &format!(
                "INSERT INTO {s}.memory_versions \
                 (record_lookup, record_version, partition_id, epoch, valid_from, recorded_at, \
                  authority, access, sealed_version, sealed_mirror) \
                 VALUES ($1, 1, $1, 1, 1, 1, 'explicit', $2, $1, $1)"
            ),
            &[&id_bytes, &access],
        )
        .await
        .expect("seed memory_versions");

        tx.execute(
            &format!(
                "INSERT INTO {s}.memory_terms \
                 (record_lookup, record_version, column_idx, partition_id, epoch, access, \
                  terms, prefixes) \
                 VALUES ($1, 1, 0, $1, 1, $2, $2, $2)"
            ),
            &[&id_bytes, &access],
        )
        .await
        .expect("seed memory_terms");

        tx.execute(
            &format!(
                "INSERT INTO {s}.memory_changes \
                 (rev, kind, epoch, record_lookup, record_version, owner_lookup, at, bytes, \
                  access, wrapped_key, sealed_change, sealed_mirror) \
                 VALUES ($1, 'created', 1, $2, 1, $2, 1, 64, $3, $2, $2, $2)"
            ),
            &[&rev, &id_bytes, &access],
        )
        .await
        .expect("seed memory_changes");

        tx.execute(
            &format!(
                "INSERT INTO {s}.record_lane \
                 (lane, rec_uid, ns, kind, id_lookup, epoch, rev, created_rev, created_at, \
                  updated_at, match_digest_lookup, n0, n1, n2, n3, affirmed_seq, access, \
                  wrapped_key, sealed_lane, sealed_mirror) \
                 VALUES ($1, $4, 'fixture', 'note', $2, 1, $1, $1, 1, 1, $2, 1, 0, 0, 0, NULL, \
                         $3, $2, $2, $2)"
            ),
            &[&rev, &id_bytes, &access, &rec_uid],
        )
        .await
        .expect("seed record_lane");

        tx.execute(
            &format!(
                "INSERT INTO {s}.record_terms \
                 (ns, kind, field, term_lookup, lane, tf, epoch, access) \
                 VALUES ('fixture', 'note', 0, $1, $2, 1, 1, $3)"
            ),
            &[&id_bytes, &rev, &access],
        )
        .await
        .expect("seed record_terms");

        tx.execute(
            &format!(
                "INSERT INTO {s}.record_keys \
                 (ns, kind, key_pos, value_lookup, lane, epoch, access) \
                 VALUES ('fixture', 'note', 0, $1, $2, 1, $3)"
            ),
            &[&id_bytes, &rev, &access],
        )
        .await
        .expect("seed record_keys");

        tx.execute(
            &format!(
                "INSERT INTO {s}.record_vectors \
                 (lane, model, epoch, dims, access, wrapped_key, sealed_vector, sealed_mirror) \
                 VALUES ($1, 'm@0123456789abcdef', 1, 3, $3, $2, $2, $2)"
            ),
            &[&rev, &id_bytes, &access],
        )
        .await
        .expect("seed record_vectors");

        tx.execute(
            &format!(
                "INSERT INTO {s}.record_evidence \
                 (lane, epoch, doc_lookup, verbatim, access, wrapped_key, sealed_evidence, \
                  sealed_mirror) \
                 VALUES ($1, 1, $2, true, $3, $2, $2, $2)"
            ),
            &[&rev, &id_bytes, &access],
        )
        .await
        .expect("seed record_evidence");

        tx.execute(
            &format!(
                "INSERT INTO {s}.record_decisions \
                 (seq, ns, kind, id_lookup, epoch, decision, by_lookup, at, trace_id, access, \
                  wrapped_key, sealed_decision, sealed_mirror) \
                 VALUES ($1, 'fixture', 'note', $2, 1, 'affirm', $2, 1, NULL, $3, $2, $2, $2)"
            ),
            &[&rev, &id_bytes, &access],
        )
        .await
        .expect("seed record_decisions");
    }

    // Seed all 4 SPACE_PRIVILEGED_TABLES (1 row each).
    tx.execute(
        &format!(
            "INSERT INTO {s}.memory_markers \
             (record_lookup, kind, epoch, created_at, wrapped_key, sealed_marker, sealed_mirror) \
             VALUES ($1, 'forget', 1, 1, $1, $1, $1)"
        ),
        &[&b],
    )
    .await
    .expect("seed memory_markers");
    tx.execute(
        &format!(
            "INSERT INTO {s}.memory_erase_requests \
             (request_id, target_lookup, plan_hash, epoch, created_at, expires_at, \
              wrapped_key, sealed_eraser, sealed_mirror) \
             VALUES ('er-1', $1, $1, 1, 1, 999999, $1, $1, $1)"
        ),
        &[&b],
    )
    .await
    .expect("seed memory_erase_requests");
    tx.execute(
        &format!(
            "INSERT INTO {s}.memory_erasure_outbox \
             (seq, instance_id, epoch, created_at, wrapped_key, sealed_notice, sealed_mirror) \
             VALUES (1, 'inst-1', 1, 1, $1, $1, $1)"
        ),
        &[&b],
    )
    .await
    .expect("seed memory_erasure_outbox");
    tx.execute(
        &format!(
            "INSERT INTO {s}.record_charges \
             (lane, ns, kind, principal_lookup, postings, epoch, wrapped_key, sealed_mirror) \
             VALUES (1, 'fixture', 'note', $1, 1, 1, $1, $1)"
        ),
        &[&b],
    )
    .await
    .expect("seed record_charges");

    tx.commit().await.expect("commit seed");
}

#[test]
fn unfiltered_select_on_every_table_enforces_rls_for_conformance_readers_and_undeclared_mode() {
    let fixture: ConformanceFixture =
        serde_json::from_str(ACCESS_FIXTURE).expect("parse conformance access fixture");
    assert_eq!(
        fixture
            .readers
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        ["ada", "engineer", "outsider"]
    );

    let cluster = PgCluster::start().expect("start cluster");
    let (pool, admin) = open_runtime_and_admin(&cluster);
    let schema = test_schema("rls-space");
    migrate_meta(&admin, cluster.runtime().user()).expect("meta");
    migrate_space(&admin, &schema, cluster.runtime().user(), "store-rls").expect("space");
    record_certify_scratch(
        &admin,
        &test_schema("scratch-rls"),
        false,
        "pg",
        "files:rls",
    )
    .expect("admin seed certify_scratch");

    // Runtime role must NEVER be able to INSERT into admin-owned umbel_meta.certify_scratch.
    {
        let inner = pool.inner().clone();
        let forbidden = pool.runtime().block_on(async move {
            let mut client = inner.get().await.expect("client");
            let tx = begin_write_tx(&mut client, TxMode::Admin)
                .await
                .expect("begin tx");
            let res = tx
                .execute(
                    "INSERT INTO umbel_meta.certify_scratch (schema_name, is_state, created_at) \
                     VALUES ('us_aaaaaaaaaaaaaaaaaaaaaaaaaa', false, 1)",
                    &[],
                )
                .await;
            Ok(res.is_err())
        });
        assert!(
            forbidden.expect("query"),
            "runtime role must be denied INSERT on umbel_meta.certify_scratch"
        );
    }

    // Seed every table using the runtime role in `derivation` mode.
    let inner = pool.inner().clone();
    let s_seed = schema.clone();
    pool.runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("client");
            seed_all_tables(&mut client, &s_seed).await;
            Ok(())
        })
        .expect("seed all tables");

    let s = schema.as_str().to_owned();

    // 1. No declared mode: unfiltered SELECT on EVERY table returns 0 rows.
    let inner = pool.inner().clone();
    let s1 = s.clone();
    pool.runtime()
        .block_on(async move {
            let client = inner.get().await.expect("client");
            for table in META_TABLES {
                let count: i64 = client
                    .query_one(&format!("SELECT count(*) FROM {META_SCHEMA}.{table}"), &[])
                    .await
                    .unwrap_or_else(|e| panic!("undeclared {META_SCHEMA}.{table}: {e}"))
                    .get(0);
                assert_eq!(
                    count, 0,
                    "undeclared mode leaked rows in {META_SCHEMA}.{table}"
                );
            }
            for table in all_space_tables() {
                let count: i64 = client
                    .query_one(&format!("SELECT count(*) FROM {s1}.{table}"), &[])
                    .await
                    .unwrap_or_else(|e| panic!("undeclared {s1}.{table}: {e}"))
                    .get(0);
                assert_eq!(count, 0, "undeclared mode leaked rows in {s1}.{table}");
            }
            Ok(())
        })
        .expect("undeclared mode check");

    // 2. `read` mode with unset `umbel.reader` or empty `umbel.reader = '{}'`:
    //    0 rows on all 11 access tables and all 3 privileged tables.
    let inner = pool.inner().clone();
    let s2 = s.clone();
    pool.runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("client");
            // Explicitly set `umbel.mode = 'read'` WITHOUT setting `umbel.reader`.
            let tx = client.transaction().await.expect("tx");
            tx.query_one(
                "SELECT pg_catalog.set_config('umbel.mode', 'read', true)",
                &[],
            )
            .await
            .expect("set read only");
            for table in SPACE_ACCESS_TABLES
                .iter()
                .chain(SPACE_PRIVILEGED_TABLES.iter())
            {
                let count: i64 = tx
                    .query_one(&format!("SELECT count(*) FROM {s2}.{table}"), &[])
                    .await
                    .expect("select unset reader")
                    .get(0);
                assert_eq!(count, 0, "read mode with unset reader leaked {table}");
            }
            tx.commit().await.expect("commit");

            // Empty reader token list (`{}`).
            let tx = begin_read_tx(&mut client, &TxAccess::Read(Vec::new()), true).await?;
            for table in SPACE_ACCESS_TABLES
                .iter()
                .chain(SPACE_PRIVILEGED_TABLES.iter())
            {
                let count: i64 = tx
                    .query_one(&format!("SELECT count(*) FROM {s2}.{table}"), &[])
                    .await
                    .expect("select empty reader")
                    .get(0);
                assert_eq!(count, 0, "read mode with empty reader leaked {table}");
            }
            tx.commit().await.expect("commit");
            Ok(())
        })
        .expect("unset/empty reader check");

    // Verify ACCESS_TABLE_ID_COLS covers every table in SPACE_ACCESS_TABLES.
    let id_col_tables: Vec<&str> = ACCESS_TABLE_ID_COLS.iter().map(|(t, _)| *t).collect();
    assert_eq!(id_col_tables.as_slice(), SPACE_ACCESS_TABLES);

    // 3. Each conformance reader (`outsider`, `engineer`, `ada`): unfiltered SELECT on EVERY table,
    //    asserting exact visible row identities on all 11 access-checked tables plus every shared,
    //    privileged, and `umbel_meta` table.
    for (reader_name, reader_tokens) in &fixture.readers {
        let expected_ids = expected_visible_ids(reader_tokens);
        assert!(
            !expected_ids.is_empty() && expected_ids.len() < ACCESS_SHAPES.len(),
            "conformance reader {reader_name} must see a strict subset (got {})",
            expected_ids.len()
        );
        let lookups: Vec<Vec<u8>> = reader_tokens.iter().map(|t| token_lookup(t)).collect();
        let inner = pool.inner().clone();
        let s3 = s.clone();
        let name = reader_name.clone();
        pool.runtime()
            .block_on(async move {
                let mut client = inner.get().await.expect("client");
                let tx = begin_read_tx(&mut client, &TxAccess::Read(lookups), true).await?;
                for &(table, id_col) in ACCESS_TABLE_ID_COLS {
                    let rows = tx
                        .query(
                            &format!("SELECT {id_col} FROM {s3}.{table} ORDER BY {id_col}"),
                            &[],
                        )
                        .await
                        .unwrap_or_else(|e| panic!("{name} {table}: {e}"));
                    let mut actual_ids: Vec<Vec<u8>> = rows.iter().map(|r| r.get(0)).collect();
                    actual_ids.sort();
                    assert_eq!(
                        actual_ids, expected_ids,
                        "conformance reader `{name}` saw wrong row set in `{table}`"
                    );
                }
                for table in SPACE_SHARED_TABLES {
                    let count: i64 = tx
                        .query_one(&format!("SELECT count(*) FROM {s3}.{table}"), &[])
                        .await
                        .unwrap_or_else(|e| panic!("{name} {table}: {e}"))
                        .get(0);
                    assert_eq!(
                        count, 1,
                        "conformance reader `{name}` must see shared table `{table}`"
                    );
                }
                for table in META_TABLES {
                    let count: i64 = tx
                        .query_one(&format!("SELECT count(*) FROM {META_SCHEMA}.{table}"), &[])
                        .await
                        .unwrap_or_else(|e| panic!("{name} {META_SCHEMA}.{table}: {e}"))
                        .get(0);
                    assert_eq!(
                        count, 1,
                        "conformance reader `{name}` must see meta table `{META_SCHEMA}.{table}`"
                    );
                }
                for table in SPACE_PRIVILEGED_TABLES {
                    let count: i64 = tx
                        .query_one(&format!("SELECT count(*) FROM {s3}.{table}"), &[])
                        .await
                        .unwrap_or_else(|e| panic!("{name} {table}: {e}"))
                        .get(0);
                    assert_eq!(
                        count, 0,
                        "conformance reader `{name}` must see 0 rows in privileged table `{table}`"
                    );
                }
                // Read-only transaction refuses writes.
                let write_err = tx
                    .execute(
                        &format!("UPDATE {s3}.head SET doc_rev = 42 WHERE id = 1"),
                        &[],
                    )
                    .await
                    .is_err();
                assert!(write_err, "begin_read_tx must refuse writes");
                let _ = tx.rollback().await;
                Ok(())
            })
            .expect("conformance reader check");
    }

    // 4. Privileged modes (`derivation`, `admin`, `rotation`, `erase`) match section 4.5's table
    //    (amended in step 4b: `rotation` sees `SPACE_PRIVILEGED_TABLES` so `KeyAdmin` can rotate
    //    and reference-count their `epoch`/`wrapped_key` rows while `read` remains closed).
    let all_access_count = ACCESS_SHAPES.len() as i64;
    for (mode, sees_privileged) in [
        (TxAccess::Derivation, true),
        (TxAccess::Admin, true),
        (TxAccess::Rotation, true),
        (TxAccess::Erase, true),
    ] {
        let inner = pool.inner().clone();
        let s4 = s.clone();
        pool.runtime()
            .block_on(async move {
                let mut client = inner.get().await.expect("client");
                let tx = begin_read_tx(&mut client, &mode, true).await?;
                for table in SPACE_ACCESS_TABLES {
                    let count: i64 = tx
                        .query_one(&format!("SELECT count(*) FROM {s4}.{table}"), &[])
                        .await
                        .expect("privileged access table")
                        .get(0);
                    assert_eq!(count, all_access_count, "{mode:?} on {table}");
                }
                for table in SPACE_PRIVILEGED_TABLES {
                    let count: i64 = tx
                        .query_one(&format!("SELECT count(*) FROM {s4}.{table}"), &[])
                        .await
                        .expect("privileged table")
                        .get(0);
                    let want = if sees_privileged { 1 } else { 0 };
                    assert_eq!(count, want, "{mode:?} on {table}");
                }
                tx.commit().await.expect("commit");
                Ok(())
            })
            .expect("privileged modes check");
    }

    // 5. `FORCE ROW LEVEL SECURITY`: even the table owner (`umbel_admin`) sees 0 rows with no mode.
    for table in all_space_tables() {
        let out = cluster
            .run_sql_tcp(
                cluster.admin(),
                &format!("SELECT count(*) FROM {s}.{table};"),
            )
            .expect("admin select without mode");
        assert_eq!(
            out, "0",
            "FORCE ROW LEVEL SECURITY must block table owner without mode on {table}"
        );
    }

    // 6. Per-command RLS policies block INSERT, UPDATE, and DELETE when `umbel.mode` is `'read'`
    //    (even with matching reader tokens) or undeclared, on a read-write transaction.
    let inner = pool.inner().clone();
    let s6 = s.clone();
    pool.runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("client");
            let space_tok = token_lookup("space");
            let reader_literal = {
                let mut hex = String::with_capacity(space_tok.len() * 2 + 6);
                hex.push_str("{\"\\\\x");
                for b in &space_tok {
                    use std::fmt::Write as _;
                    let _ = write!(hex, "{b:02x}");
                }
                hex.push_str("\"}");
                hex
            };
            for mode_opt in [None, Some("read")] {
                // INSERT is refused by `umbel_rls_insert` WITH CHECK.
                let tx = client.transaction().await.expect("rw insert tx");
                if let Some(m) = mode_opt {
                    tx.query_one(
                        "SELECT pg_catalog.set_config('umbel.mode', $1, true), \
                                pg_catalog.set_config('umbel.reader', $2, true)",
                        &[&m, &reader_literal],
                    )
                    .await
                    .expect("set mode+reader");
                }
                let b = b"blocked".as_slice();
                let access = vec![token_lookup("space")];
                let res = tx
                    .execute(
                        &format!(
                            "INSERT INTO {s6}.documents \
                             (id_lookup, rev, epoch, collection, doc_type, status, sensitivity, \
                              flags, padded_size, updated_at, access, wrapped_key, sealed_id, \
                              sealed_body, sealed_meta, sealed_mirror) \
                             VALUES ($1, 99, 1, 'handbook', 'note', 'active', 'normal', 0, 256, 1, \
                                     $2, $1, $1, $1, $1, $1)"
                        ),
                        &[&b, &access],
                    )
                    .await;
                let err = res.expect_err("RLS must refuse INSERT on documents");
                assert_eq!(
                    err.code(),
                    Some(&tokio_postgres::error::SqlState::INSUFFICIENT_PRIVILEGE),
                    "documents INSERT in mode {mode_opt:?} must fail with RLS 42501, got {err}"
                );
                let _ = tx.rollback().await;

                // INSERT on shared `head` table is also refused by `umbel_rls_insert` WITH CHECK.
                let tx = client.transaction().await.expect("rw head insert tx");
                if let Some(m) = mode_opt {
                    tx.query_one(
                        "SELECT pg_catalog.set_config('umbel.mode', $1, true), \
                                pg_catalog.set_config('umbel.reader', $2, true)",
                        &[&m, &reader_literal],
                    )
                    .await
                    .expect("set mode+reader");
                }
                let head_insert_err = tx
                    .execute(
                        &format!(
                            "INSERT INTO {s6}.head \
                             (id, doc_rev, memory_rev, current_epoch, live_epochs, store_id) \
                             VALUES (1, 99, 99, 1, ARRAY[1]::bigint[], 'tampered')"
                        ),
                        &[],
                    )
                    .await
                    .expect_err("RLS must refuse INSERT on head");
                assert_eq!(
                    head_insert_err.code(),
                    Some(&tokio_postgres::error::SqlState::INSUFFICIENT_PRIVILEGE),
                    "head INSERT in mode {mode_opt:?} must fail with RLS 42501, got {head_insert_err}"
                );
                let _ = tx.rollback().await;

                // UPDATE and DELETE on both access-checked (`documents`) and shared (`head`)
                // tables must affect 0 rows in `read` or undeclared mode, even on a read-write tx.
                let tx = client.transaction().await.expect("rw update/delete tx");
                if let Some(m) = mode_opt {
                    tx.query_one(
                        "SELECT pg_catalog.set_config('umbel.mode', $1, true), \
                                pg_catalog.set_config('umbel.reader', $2, true)",
                        &[&m, &reader_literal],
                    )
                    .await
                    .expect("set mode+reader");
                }
                let updated_docs = tx
                    .execute(
                        &format!("UPDATE {s6}.documents SET status = 'tampered'"),
                        &[],
                    )
                    .await
                    .expect("update documents executes under RLS");
                assert_eq!(
                    updated_docs, 0,
                    "UPDATE on documents must affect 0 rows in mode {mode_opt:?}"
                );
                let deleted_docs = tx
                    .execute(&format!("DELETE FROM {s6}.documents"), &[])
                    .await
                    .expect("delete documents executes under RLS");
                assert_eq!(
                    deleted_docs, 0,
                    "DELETE on documents must affect 0 rows in mode {mode_opt:?}"
                );
                let updated_head = tx
                    .execute(&format!("UPDATE {s6}.head SET doc_rev = 99"), &[])
                    .await
                    .expect("update head executes under RLS");
                assert_eq!(
                    updated_head, 0,
                    "UPDATE on head must affect 0 rows in mode {mode_opt:?}"
                );
                let deleted_head = tx
                    .execute(&format!("DELETE FROM {s6}.head"), &[])
                    .await
                    .expect("delete head executes under RLS");
                assert_eq!(
                    deleted_head, 0,
                    "DELETE on head must affect 0 rows in mode {mode_opt:?}"
                );
                tx.commit().await.expect("commit rw tx");
            }

            // Confirm all seeded rows remain completely untouched after those committed rw txs.
            let tx = begin_read_tx(&mut client, &TxAccess::Derivation, true).await?;
            let doc_count: i64 = tx
                .query_one(
                    &format!("SELECT count(*) FROM {s6}.documents WHERE status = 'active'"),
                    &[],
                )
                .await
                .expect("verify documents intact")
                .get(0);
            assert_eq!(doc_count, ACCESS_SHAPES.len() as i64);
            let head_rev: i64 = tx
                .query_one(&format!("SELECT doc_rev FROM {s6}.head WHERE id = 1"), &[])
                .await
                .expect("verify head intact")
                .get(0);
            assert_eq!(head_rev, 0);
            tx.commit().await.expect("commit verify");
            Ok(())
        })
        .expect("per-command write enforcement");
}
