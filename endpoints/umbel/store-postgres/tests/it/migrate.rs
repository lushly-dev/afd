//! Schema migration, version checks, runtime DDL refusal, `pg_temp` table shadowing defence,
//! and `head`-row write serialisation tests (sections 4.3, 4.4 and 4.10).

use std::collections::BTreeSet;
use std::sync::{Arc, Barrier};
use std::thread;

use umbel_store::StoreError;
use umbel_store_postgres::{
    MigrationStatus, SCHEMA_VERSION, TxAccess, TxMode, begin_read_tx, begin_space_write_tx,
    begin_write_tx, check_database_schemas, check_readable_head, check_rls, check_schema_version,
    drop_space_schema, migrate_meta, migrate_space, next_doc_rev, next_memory_rev,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, test_schema};

#[test]
fn migrate_meta_and_space_are_idempotent_and_enforce_version_checks() {
    let cluster = PgCluster::start().expect("start cluster");
    let (pool, admin) = open_runtime_and_admin(&cluster);
    let schema = test_schema("alpha");

    // Unmigrated database reports SchemaMismatch { found: 0, supported: 1 } (STORE_SCHEMA_OUTDATED).
    assert_eq!(
        check_schema_version(&pool),
        Err(StoreError::SchemaMismatch {
            found: 0,
            supported: SCHEMA_VERSION,
        })
    );
    // Space migration before meta migration is refused.
    assert_eq!(
        migrate_space(&admin, &schema, cluster.runtime().user(), "store-alpha"),
        Err(StoreError::SchemaMismatch {
            found: 0,
            supported: SCHEMA_VERSION,
        })
    );

    // Admin creates umbel_meta at v1; second run is idempotent `UpToDate`.
    let meta1 = migrate_meta(&admin, cluster.runtime().user()).expect("migrate meta 1");
    assert_eq!(meta1.version, SCHEMA_VERSION);
    assert_eq!(meta1.status, MigrationStatus::Created);

    let meta2 = migrate_meta(&admin, cluster.runtime().user()).expect("migrate meta 2");
    assert_eq!(meta2.status, MigrationStatus::UpToDate);
    assert_eq!(check_schema_version(&pool), Ok(SCHEMA_VERSION));

    // Admin creates space schema; second run is idempotent and preserves head state.
    let space1 =
        migrate_space(&admin, &schema, cluster.runtime().user(), "store-alpha").expect("space 1");
    assert_eq!(space1.status, MigrationStatus::Created);

    // Advance doc_rev to 1, then re-run migrate_space and confirm doc_rev and store_id survive.
    let inner = pool.inner().clone();
    let s_clone = schema.clone();
    let rev1 = pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("client");
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            let (rev, _) = next_doc_rev(&tx, &s_clone).await?;
            tx.commit().await.expect("commit");
            Ok(rev)
        })
        .expect("next_doc_rev");
    assert_eq!(rev1, 1);

    let space2 =
        migrate_space(&admin, &schema, cluster.runtime().user(), "store-other").expect("space 2");
    assert_eq!(space2.status, MigrationStatus::UpToDate);

    let inner = pool.inner().clone();
    let s_clone = schema.clone();
    let head = pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("client");
            let tx = begin_read_tx(&mut client, &TxAccess::Read(Vec::new()), false).await?;
            let h = check_readable_head(&tx, &s_clone).await?;
            tx.commit().await.expect("commit");
            Ok(h)
        })
        .expect("read head");
    assert_eq!(head.doc_rev, 1);
    assert_eq!(head.store_id, "store-alpha");

    // Forced RLS and policies cover every umbel_meta and space table.
    let rls_report = check_rls(&pool, std::slice::from_ref(&schema)).expect("check rls");
    assert!(
        rls_report.is_ok(),
        "tables missing forced RLS: {:?}",
        rls_report.missing
    );

    // A rogue extra permissive policy is flagged by `check_rls` AND refused by `migrate_space`.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "CREATE POLICY rogue_bypass ON {}.documents FOR ALL USING (true);",
                schema.as_str()
            ),
        )
        .expect("plant rogue policy");
    let rogue_report = check_rls(&pool, std::slice::from_ref(&schema)).expect("check rogue rls");
    assert_eq!(
        rogue_report.missing,
        vec![format!("{}.documents", schema.as_str())]
    );
    assert!(
        matches!(
            migrate_space(&admin, &schema, cluster.runtime().user(), "store-alpha"),
            Err(StoreError::Corrupt(_))
        ),
        "migrate_space must fail closed when an unmanaged RLS policy exists"
    );
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!("DROP POLICY rogue_bypass ON {}.documents;", schema.as_str()),
        )
        .expect("drop rogue policy");

    // Tampering with an existing managed policy's predicate (`USING (true)`) is caught by
    // `check_rls`, and re-running `migrate_space` restores the exact predicate.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "DROP POLICY umbel_rls_select ON {s}.documents; \
                 CREATE POLICY umbel_rls_select ON {s}.documents AS PERMISSIVE FOR SELECT USING (true);",
                s = schema.as_str()
            ),
        )
        .expect("tamper select policy");
    let tampered_select =
        check_rls(&pool, std::slice::from_ref(&schema)).expect("check tampered select");
    assert_eq!(
        tampered_select.missing,
        vec![format!("{}.documents", schema.as_str())]
    );

    // Restore managed policies and confirm clean before isolating the next tamper check.
    migrate_space(&admin, &schema, cluster.runtime().user(), "store-alpha")
        .expect("restore managed policies before delete tamper");
    assert!(
        check_rls(&pool, std::slice::from_ref(&schema))
            .expect("recheck rls before delete tamper")
            .is_ok()
    );

    // Tampering ONLY `umbel_rls_delete` to admit `read` mode is caught by `check_rls`.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "DROP POLICY umbel_rls_delete ON {s}.documents; \
                 CREATE POLICY umbel_rls_delete ON {s}.documents AS PERMISSIVE FOR DELETE \
                 USING (pg_catalog.current_setting('umbel.mode', true) = 'read');",
                s = schema.as_str()
            ),
        )
        .expect("tamper delete policy");
    let tampered_delete =
        check_rls(&pool, std::slice::from_ref(&schema)).expect("check tampered delete");
    assert_eq!(
        tampered_delete.missing,
        vec![format!("{}.documents", schema.as_str())]
    );

    // Restore managed policies and confirm clean before isolating the quoted-setting-name tamper.
    migrate_space(&admin, &schema, cluster.runtime().user(), "store-alpha")
        .expect("restore managed policies before quoted-setting tamper");
    assert!(
        check_rls(&pool, std::slice::from_ref(&schema))
            .expect("recheck rls before quoted-setting tamper")
            .is_ok()
    );

    // Tampering ONLY a quoted setting name (inserting `pg_catalog.` inside the string literal)
    // must NOT be erased by normalization and MUST be caught by `check_rls`.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "DROP POLICY umbel_rls_delete ON {s}.documents; \
                 CREATE POLICY umbel_rls_delete ON {s}.documents AS PERMISSIVE FOR DELETE \
                 USING (pg_catalog.current_setting('pg_catalog.umbel.mode', true) IN ('derivation', 'admin', 'rotation', 'erase'));",
                s = schema.as_str()
            ),
        )
        .expect("tamper delete policy setting name");
    let tampered_setting_name =
        check_rls(&pool, std::slice::from_ref(&schema)).expect("check tampered setting name");
    assert_eq!(
        tampered_setting_name.missing,
        vec![format!("{}.documents", schema.as_str())]
    );

    // Re-running `migrate_space` restores managed policies so `check_rls` passes again.
    migrate_space(&admin, &schema, cluster.runtime().user(), "store-alpha")
        .expect("restore managed policies");
    assert!(
        check_rls(&pool, std::slice::from_ref(&schema))
            .expect("recheck rls")
            .is_ok()
    );

    // Missing `head` row on an existing space schema must fail closed as `Corrupt`, never
    // silently re-seeding revision 0 / epoch 1 and hiding surviving rows.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!("DELETE FROM {}.head;", schema.as_str()),
        )
        .expect("delete head row to simulate corruption");
    let missing_head_err = migrate_space(&admin, &schema, cluster.runtime().user(), "store-alpha")
        .expect_err("migrate_space must fail closed when existing space is missing head");
    assert!(
        matches!(missing_head_err, StoreError::Corrupt(ref msg) if msg.contains("head")),
        "expected Corrupt on missing head row, got {missing_head_err:?}"
    );

    // Clean database reports no foreign schemas; creating a non-Umbel schema (including a
    // `us_`-prefixed schema that fails the 26-char base32 grammar, like `us_sales`) is flagged.
    assert!(
        check_database_schemas(&pool)
            .expect("schemas clean")
            .is_empty()
    );
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            "CREATE SCHEMA foreign_app; CREATE SCHEMA us_sales;",
        )
        .expect("create foreign schemas");
    assert_eq!(
        check_database_schemas(&pool).expect("schemas foreign"),
        vec!["foreign_app".to_owned(), "us_sales".to_owned()]
    );

    // Scratch schema cleanup works cleanly.
    drop_space_schema(&admin, &schema).expect("drop scratch schema");
}

#[test]
fn runtime_role_cannot_mutate_schema_or_schema_version() {
    let cluster = PgCluster::start().expect("start cluster");
    let (pool, admin) = open_runtime_and_admin(&cluster);
    let schema = test_schema("alpha");
    migrate_meta(&admin, cluster.runtime().user()).expect("meta");
    migrate_space(&admin, &schema, cluster.runtime().user(), "store-alpha").expect("space");

    let inner = pool.inner().clone();
    let s = schema.as_str().to_owned();
    let (create_meta_err, create_space_err, update_ver_err) = pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("client");
            let e1 = client
                .batch_execute("CREATE TABLE umbel_meta.rogue (id integer);")
                .await
                .is_err();
            let e2 = client
                .batch_execute(&format!("CREATE TABLE {s}.rogue (id integer);"))
                .await
                .is_err();
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let e3 = tx
                .execute(
                    "UPDATE umbel_meta.schema_version SET version = 99 WHERE id = 1",
                    &[],
                )
                .await
                .is_err();
            let _ = tx.rollback().await;
            Ok((e1, e2, e3))
        })
        .expect("runtime ddl checks");
    assert!(
        create_meta_err,
        "runtime role must not CREATE in umbel_meta"
    );
    assert!(
        create_space_err,
        "runtime role must not CREATE in space schema"
    );
    assert!(
        update_ver_err,
        "runtime role must not UPDATE umbel_meta.schema_version"
    );
}

#[test]
fn schema_version_upgrade_and_too_new_refusal() {
    let cluster = PgCluster::start().expect("start cluster");
    let (pool, admin) = open_runtime_and_admin(&cluster);
    migrate_meta(&admin, cluster.runtime().user()).expect("meta");

    // Simulate an older version (0): runtime refuses, admin upgrades atomically to 1.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            "UPDATE umbel_meta.schema_version SET version = 0 WHERE id = 1;",
        )
        .expect("set v0");
    assert_eq!(
        check_schema_version(&pool),
        Err(StoreError::SchemaMismatch {
            found: 0,
            supported: SCHEMA_VERSION,
        })
    );
    let upgraded = migrate_meta(&admin, cluster.runtime().user()).expect("upgrade 0 -> 1");
    assert_eq!(upgraded.status, MigrationStatus::Upgraded { from: 0 });
    assert_eq!(check_schema_version(&pool), Ok(SCHEMA_VERSION));

    // Simulate a newer version (SCHEMA_VERSION + 1): both runtime and admin refuse with
    // STORE_SCHEMA_TOO_NEW.
    let too_new = SCHEMA_VERSION + 1;
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!("UPDATE umbel_meta.schema_version SET version = {too_new} WHERE id = 1;"),
        )
        .expect("set too-new version");
    let expected_err = StoreError::SchemaMismatch {
        found: too_new,
        supported: SCHEMA_VERSION,
    };
    assert_eq!(check_schema_version(&pool), Err(expected_err.clone()));
    assert_eq!(
        migrate_meta(&admin, cluster.runtime().user()),
        Err(expected_err)
    );

    // An existing `umbel_meta.schema_version` table with no version row fails closed as Corrupt
    // instead of reporting a bogus `Upgraded` status after updating zero rows.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            "DELETE FROM umbel_meta.schema_version;",
        )
        .expect("delete version row");
    assert!(matches!(
        check_schema_version(&pool),
        Err(StoreError::Corrupt(_))
    ));
    assert!(matches!(
        migrate_meta(&admin, cluster.runtime().user()),
        Err(StoreError::Corrupt(_))
    ));
}

#[test]
fn pg_temp_table_shadowing_cannot_hijack_umbel_queries() {
    let cluster = PgCluster::start().expect("start cluster");
    let (pool, admin) = open_runtime_and_admin(&cluster);
    let schema = test_schema("shadow");
    migrate_meta(&admin, cluster.runtime().user()).expect("meta");
    migrate_space(&admin, &schema, cluster.runtime().user(), "real-store-id").expect("space");

    // Grant TEMP on the database (PostgreSQL's default for PUBLIC; testkit-pg revokes it) so we
    // can plant hostile `pg_temp` shadow tables and prove `search_path = pg_catalog, pg_temp`
    // plus schema-qualified SQL defeat shadowing even when TEMP is permitted.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "GRANT TEMP ON DATABASE {} TO {};",
                cluster.database(),
                cluster.runtime().user()
            ),
        )
        .expect("grant temp for shadowing test");

    // On a dedicated connection, plant hostile `pg_temp` tables shadowing `head`,
    // `schema_version`, `documents`, and even `pg_class`!
    let dedicated = pool.connect_dedicated().expect("dedicated");
    let s = schema.clone();
    let (rev, store_id, pg_class_real) = dedicated
        .with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            client
                .batch_execute(
                    "CREATE TEMP TABLE head ( \
                         id smallint, doc_rev bigint, memory_rev bigint, current_epoch bigint, \
                         live_epochs bigint[], frozen_move_id text, retired_move_id text, \
                         retired_target text, retired_complete boolean, store_id text \
                     ); \
                     INSERT INTO pg_temp.head VALUES (1, 9999, 9999, 99, ARRAY[99]::bigint[], \
                         NULL, NULL, NULL, false, 'poisoned-temp-head'); \
                     CREATE TEMP TABLE schema_version (id smallint, version integer, updated_at bigint); \
                     INSERT INTO pg_temp.schema_version VALUES (1, 999, 0); \
                     CREATE TEMP TABLE pg_class (relname text); \
                     INSERT INTO pg_temp.pg_class VALUES ('poisoned-pg-class');",
                )
                .await
                .expect("plant pg_temp tables");

            // Inside an Umbel write transaction (`search_path = pg_catalog, pg_temp`),
            // schema-qualified `next_doc_rev` hits the real `<schema>.head` (rev 1, real-store-id),
            // and unqualified `pg_class` still resolves `pg_catalog.pg_class` because `pg_catalog`
            // precedes `pg_temp`.
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            let (rev, head) = next_doc_rev(&tx, &s).await?;
            let count: i64 = tx
                .query_one(
                    "SELECT count(*) FROM pg_class WHERE relname = 'pg_class'",
                    &[],
                )
                .await
                .expect("pg_catalog.pg_class wins over pg_temp.pg_class")
                .get(0);
            let meta_ver: i32 = tx
                .query_one("SELECT version FROM umbel_meta.schema_version WHERE id = 1", &[])
                .await
                .expect("real umbel_meta.schema_version")
                .get(0);
            assert_eq!(meta_ver, i32::try_from(SCHEMA_VERSION).expect("schema ver"));
            tx.commit().await.expect("commit");
            Ok((rev, head.store_id, count >= 1))
        })
        .expect("shadow test");

    assert_eq!(rev, 1);
    assert_eq!(store_id, "real-store-id");
    assert!(pg_class_real);
}

#[test]
fn head_row_serialises_concurrent_writers_and_enforces_freeze_and_retire() {
    let cluster = PgCluster::start().expect("start cluster");
    let (pool, admin) = open_runtime_and_admin(&cluster);
    let schema = test_schema("concurrent");
    migrate_meta(&admin, cluster.runtime().user()).expect("meta");
    migrate_space(&admin, &schema, cluster.runtime().user(), "store-conc").expect("space");

    let pool = Arc::new(pool);
    let workers = 8usize;
    let per_worker = 5usize;
    let barrier = Arc::new(Barrier::new(workers));
    let mut handles = Vec::with_capacity(workers);

    for _ in 0..workers {
        let p = Arc::clone(&pool);
        let b = Arc::clone(&barrier);
        let s = schema.clone();
        handles.push(thread::spawn(move || {
            b.wait();
            let mut doc_revs = Vec::with_capacity(per_worker);
            let mut mem_revs = Vec::with_capacity(per_worker);
            for _ in 0..per_worker {
                let inner = p.inner().clone();
                let s1 = s.clone();
                let d_rev = p
                    .runtime()
                    .block_on(async move {
                        let mut c = inner.get().await.expect("client");
                        let tx = begin_write_tx(&mut c, TxMode::Derivation).await?;
                        let (rev, _) = next_doc_rev(&tx, &s1).await?;
                        tx.commit().await.expect("commit");
                        Ok(rev)
                    })
                    .expect("doc rev");
                doc_revs.push(d_rev);

                let inner = p.inner().clone();
                let s2 = s.clone();
                let m_rev = p
                    .runtime()
                    .block_on(async move {
                        let mut c = inner.get().await.expect("client");
                        let tx = begin_write_tx(&mut c, TxMode::Derivation).await?;
                        let (rev, _) = next_memory_rev(&tx, &s2).await?;
                        tx.commit().await.expect("commit");
                        Ok(rev)
                    })
                    .expect("mem rev");
                mem_revs.push(m_rev);
            }
            (doc_revs, mem_revs)
        }));
    }

    let mut all_docs = BTreeSet::new();
    let mut all_mems = BTreeSet::new();
    for handle in handles {
        let (d, m) = handle.join().expect("worker join");
        all_docs.extend(d);
        all_mems.extend(m);
    }
    let expected: BTreeSet<u64> = (1..=(workers * per_worker) as u64).collect();
    assert_eq!(all_docs, expected, "doc revisions must be dense 1..=N");
    assert_eq!(all_mems, expected, "memory revisions must be dense 1..=N");

    // Frozen space refuses writes with `Frozen` while keeping reads open.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "UPDATE {}.head SET frozen_move_id = 'mv-1', frozen_target = 'other', frozen_at = 1 WHERE id = 1;",
                schema.as_str()
            ),
        )
        .expect("freeze");
    let inner = pool.inner().clone();
    let s = schema.clone();
    let (write_while_frozen, read_while_frozen) = pool
        .runtime()
        .block_on(async move {
            let mut c = inner.get().await.expect("c");
            let tx_w = begin_write_tx(&mut c, TxMode::Derivation).await?;
            let w_err = next_doc_rev(&tx_w, &s).await;
            let _ = tx_w.rollback().await;

            let tx_r = begin_read_tx(&mut c, &TxAccess::Read(Vec::new()), false).await?;
            let r_ok = check_readable_head(&tx_r, &s).await;
            tx_r.commit().await.expect("commit");
            Ok((w_err, r_ok))
        })
        .expect("freeze probe");
    assert_eq!(write_while_frozen, Err(StoreError::Frozen));
    assert!(read_while_frozen.is_ok());

    // `begin_space_write_tx` locks `head` first and rejects frozen spaces immediately.
    let inner = pool.inner().clone();
    let s = schema.clone();
    let space_tx_while_frozen = pool.runtime().block_on(async move {
        let mut c = inner.get().await.expect("c");
        match begin_space_write_tx(&mut c, &s, TxMode::Derivation).await {
            Ok((tx, _)) => {
                let _ = tx.rollback().await;
                Ok(())
            }
            Err(err) => Err(err),
        }
    });
    assert_eq!(space_tx_while_frozen, Err(StoreError::Frozen));

    // Retired space refuses both reads and writes with `Retired { to }`.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "UPDATE {}.head SET retired_move_id = 'mv-1', retired_target = 'other', retired_at = 2 WHERE id = 1;",
                schema.as_str()
            ),
        )
        .expect("retire");
    let inner = pool.inner().clone();
    let s = schema.clone();
    let (write_while_retired, read_while_retired) = pool
        .runtime()
        .block_on(async move {
            let mut c = inner.get().await.expect("c");
            let tx_w = begin_write_tx(&mut c, TxMode::Derivation).await?;
            let w_err = next_doc_rev(&tx_w, &s).await;
            let _ = tx_w.rollback().await;

            let tx_r = begin_read_tx(&mut c, &TxAccess::Read(Vec::new()), false).await?;
            let r_err = check_readable_head(&tx_r, &s).await;
            let _ = tx_r.rollback().await;
            Ok((w_err, r_err))
        })
        .expect("retire probe");
    let retired_expected = StoreError::Retired {
        to: Some("other".to_owned()),
    };
    assert_eq!(write_while_retired, Err(retired_expected.clone()));
    assert_eq!(read_while_retired, Err(retired_expected));
}

#[test]
fn upgrade_schema_v1_space_to_v2_preserves_data_enforces_rls_and_serves_record_lane() {
    use serde_json::json;
    use umbel_store::admin::{CheckSeverity, StoreAdmin};
    use umbel_store::conformance::samples;
    use umbel_store::lane::{
        Evidence, FindOrder, LaneState, LaneWrite, OwnCollection, OwnMark, Pointer, RecordDecl,
        RecordFind, Standing, StandingView,
    };
    use umbel_store::{Assurance, DocumentStore, Expect, ReaderFilter};
    use umbel_store_postgres::{
        DEFAULT_ROTATE_HOURS, Keyring, KeyringBackend, PgDocumentStore, PgSpaceAdmin,
        PgSpaceContext, PostgresKeyring, TestKeyService, migrate_keyring,
    };

    let content_cluster = PgCluster::start().expect("content cluster");
    let keyring_cluster = PgCluster::start().expect("keyring cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("keyring");
    let schema = test_schema("upgrade-v1");
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-upgrade-v1",
    )
    .expect("space");

    let ks = Arc::new(TestKeyService::new());
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(&content_pool, keyring_pool, ks).expect("open keyring"),
    );
    let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
    let ctx = PgSpaceContext::new(
        content_pool.clone(),
        keyring,
        "main",
        "upgrade-v1",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    ctx.key_admin().initialize_epoch().expect("init epoch 1");
    let docs = PgDocumentStore::new(ctx.clone());
    let admin = PgSpaceAdmin::new(ctx.clone());
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");

    // Seed pre-v2 documents (one held, one unheld) and one undeclared record.
    let mut env = samples::envelope(&["space"], "trace-v1", "2026-11-30T10:00:00.000Z");
    env.space = "upgrade-v1".to_owned();
    let mut held_doc = samples::document("own/brief", &["space"], "brief content", "trace-v1");
    held_doc.space = "upgrade-v1".to_owned();
    held_doc.envelope = env.clone();
    let held_meta = docs
        .put_document_held(held_doc, Expect::Absent)
        .expect("put held doc");

    let mut plain_doc = samples::document("notes/other", &["space"], "other note", "trace-v1");
    plain_doc.space = "upgrade-v1".to_owned();
    plain_doc.envelope = env.clone();
    let plain_meta = docs
        .put_document(plain_doc, Expect::Absent)
        .expect("put plain doc");

    docs.put_record(
        "ideas",
        "idea",
        "pre-v2-rec",
        json!({ "title": "legacy idea", "status": "open" }),
        env.clone(),
        Expect::Absent,
    )
    .expect("put pre-v2 record");

    // Roll the database back to an authentic schema v1 layout (drop all 10 v2 tables and set
    // umbel_meta.schema_version = 1) while keeping all v1 documents, records and changes intact.
    let s = schema.as_str();
    let drop_v2_sql = format!(
        "DROP TABLE {s}.record_charges, {s}.record_decisions, {s}.record_evidence, \
                    {s}.record_vectors, {s}.record_keys, {s}.record_terms, \
                    {s}.record_lane, {s}.doc_standing, {s}.record_lane_meta, \
                    {s}.record_kinds; \
         ALTER TABLE {s}.records DROP COLUMN rec_uid; \
         UPDATE umbel_meta.schema_version SET version = 1 WHERE id = 1;"
    );
    content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &drop_v2_sql,
        )
        .expect("simulate v1 schema");

    // Runtime check must refuse v1 until admin migrates to v2.
    assert_eq!(
        check_schema_version(&content_pool),
        Err(StoreError::SchemaMismatch {
            found: 1,
            supported: SCHEMA_VERSION,
        })
    );

    // Admin upgrades meta and the existing space from v1 -> v2; second run is idempotent.
    let meta_up = migrate_meta(&content_admin, content_cluster.runtime().user()).expect("meta v2");
    assert_eq!(meta_up.version, SCHEMA_VERSION);
    assert_eq!(meta_up.status, MigrationStatus::Upgraded { from: 1 });
    assert_eq!(check_schema_version(&content_pool), Ok(SCHEMA_VERSION));

    let space_up = migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-should-not-overwrite",
    )
    .expect("space v1->v2");
    assert_eq!(space_up.status, MigrationStatus::Upgraded { from: 1 });

    let space_again = migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-should-not-overwrite",
    )
    .expect("space v2 idempotent");
    assert_eq!(space_again.status, MigrationStatus::UpToDate);

    // Forced RLS must pass across all 30 space tables + 6 meta tables.
    let rls = check_rls(&content_pool, std::slice::from_ref(&schema)).expect("check_rls");
    assert!(
        rls.is_ok(),
        "missing forced RLS after v1->v2 upgrade: {:?}",
        rls.missing
    );

    // Existing v1 data survives untouched and passes check() even before doc_standing backfill.
    assert_eq!(
        docs.get_document("own/brief", &reader)
            .expect("get held doc")
            .expect("present")
            .content_hash,
        held_meta.content_hash
    );
    assert_eq!(
        docs.get_record("ideas", "idea", "pre-v2-rec", &reader)
            .expect("get pre-v2 rec")
            .expect("present")
            .body["title"],
        "legacy idea"
    );
    let rep = admin.check().expect("check after upgrade");
    assert!(
        !rep.findings
            .iter()
            .any(|f| f.severity == CheckSeverity::Fail),
        "check after upgrade findings: {:?}",
        rep.findings
    );

    let view = StandingView {
        own: vec![OwnCollection {
            id: "own".to_owned(),
            speaker: None,
        }],
        command_writable: Vec::new(),
        person: vec!["human:ada".to_owned()],
        admit: vec![Standing::Affirmed, Standing::Attested, Standing::Unverified],
        levels: Vec::new(),
    };

    // Pre-v2 document without doc_standing can be marked own and cited by a new standing record
    // (lazy backfill of doc_standing).
    let mark = OwnMark {
        doc: "notes/other".to_owned(),
        doc_hash: plain_meta.content_hash,
        speaker: Some("human:ada".to_owned()),
        by: "human:ada".to_owned(),
        at: "2026-11-30T11:00:00.000Z".to_owned(),
        assurance: Assurance::terminal(),
        trace_id: None,
    };
    docs.mark_document_own(mark, &reader)
        .expect("mark pre-v2 doc own");
    assert!(
        docs.document_own("notes/other", &view, &reader)
            .expect("document_own")
            .is_some()
    );

    let decl = RecordDecl {
        kind: "idea".to_owned(),
        standing: true,
        text: vec![Pointer::parse("/title").expect("ptr")],
        keys: vec![Pointer::parse("/status").expect("ptr")],
        matched: Some(0),
    };
    // Pre-v2 undeclared record is indexed by reindex_records.
    // Both an authorized reader AND an unauthorized reader must observe `LaneState::Stale` /
    // `StoreError::LaneStale` before reindex (no cross-reader inconsistency or existence leak).
    let unauth_reader = ReaderFilter::tokens(vec!["group:other".to_owned()]).expect("other reader");
    assert_eq!(
        docs.lane_state("ideas", &decl)
            .expect("state before reindex"),
        LaneState::Stale
    );
    assert!(matches!(
        docs.read_record("ideas", &decl, "pre-v2-rec", &view, &unauth_reader),
        Err(StoreError::LaneStale)
    ));
    let st_before = docs
        .lane_status("ideas", &decl)
        .expect("status before reindex");
    assert_eq!(st_before.state, LaneState::Stale);
    docs.reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("reindex pre-v2 record");
    let st_after = docs
        .lane_status("ideas", &decl)
        .expect("status after reindex");
    assert_eq!(st_after.state, LaneState::Ready);
    assert_eq!(st_after.records, 1);

    // Putting a new declared record citing the pre-v2 held document lazily backfills doc_standing
    // and attests cleanly.
    let lane_write = LaneWrite {
        evidence: Some(Evidence {
            doc: "own/brief".to_owned(),
            doc_hash: held_meta.content_hash,
            units: vec![1],
            rule: "sentences/1".to_owned(),
            speaker: None,
            verbatim: true,
        }),
        ..LaneWrite::default()
    };
    docs.put_declared_record(
        "ideas",
        &decl,
        "v2-rec",
        json!({ "title": "new v2 idea", "status": "open" }),
        env,
        Expect::Absent,
        lane_write,
        &reader,
    )
    .expect("put declared citing pre-v2 held doc");

    let find = RecordFind {
        kind: "idea".to_owned(),
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        text: None,
        order: FindOrder::Id,
        after: None,
        limit: 10,
        total: true,
    };
    let page = docs
        .find_records("ideas", &decl, &find, &view, &reader)
        .expect("find_records after upgrade");
    assert_eq!(page.total, Some(2));
    let rep2 = admin.check().expect("check after v2 writes");
    assert!(
        !rep2
            .findings
            .iter()
            .any(|f| f.severity == CheckSeverity::Fail),
        "check after v2 writes findings: {:?}",
        rep2.findings
    );

    // Blocker #10: a populated v2 space with regressed or missing `record_lane_meta` must fail
    // closed as `StoreError::Corrupt` on `migrate_space` rather than resetting `next_lane` to 0.
    content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &format!("UPDATE {s}.record_lane_meta SET next_lane = 0 WHERE id = 1;"),
        )
        .expect("regress next_lane");
    let regressed_err = migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-should-not-overwrite",
    )
    .expect_err("regressed next_lane must fail closed");
    assert!(
        matches!(regressed_err, StoreError::Corrupt(_)),
        "expected Corrupt on regressed next_lane, got {regressed_err:?}"
    );
    content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &format!("DELETE FROM {s}.record_lane_meta;"),
        )
        .expect("delete record_lane_meta");
    let missing_meta_err = migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-should-not-overwrite",
    )
    .expect_err("missing record_lane_meta must fail closed");
    assert!(
        matches!(missing_meta_err, StoreError::Corrupt(_)),
        "expected Corrupt on missing record_lane_meta, got {missing_meta_err:?}"
    );

    // Blocker #7 (Round 2): dropping `record_kinds` and `record_lane_meta` while leaving
    // surviving v2 tables (`record_lane`, etc.) must fail closed as a partial v2 schema rather
    // than falling into the v1 upgrade branch and seeding `next_lane = 0`.
    content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &format!("DROP TABLE {s}.record_kinds, {s}.record_lane_meta;"),
        )
        .expect("simulate partial v2 schema");
    let partial_v2_err = migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-should-not-overwrite",
    )
    .expect_err("partial v2 schema must fail closed");
    assert!(
        matches!(partial_v2_err, StoreError::Corrupt(ref msg) if msg.contains("partial v2")),
        "expected Corrupt(partial v2) on damaged v2 schema, got {partial_v2_err:?}"
    );
}

#[test]
fn upgrade_v1_preserves_legacy_sealed_meta_standing_across_reindex_and_export() {
    use serde_json::json;
    use umbel_store::admin::{CheckSeverity, StoreAdmin};
    use umbel_store::archive::ArchiveItem;
    use umbel_store::conformance::samples;
    use umbel_store::lane::{
        Decision, Evidence, LaneWrite, MatchVectors, MeaningState, OwnCollection, Pointer,
        RecordDecision, RecordDecl, RecordMatch, Standing, StandingView, match_digest,
    };
    use umbel_store::{Assurance, DocumentStore, Expect, ModelId, ReaderFilter};
    use umbel_store_postgres::{
        DEFAULT_ROTATE_HOURS, Keyring, KeyringBackend, PgDocumentStore, PgSpaceAdmin,
        PgSpaceContext, PostgresKeyring, TestKeyService, migrate_keyring,
    };

    let content_cluster = PgCluster::start().expect("content cluster");
    let keyring_cluster = PgCluster::start().expect("keyring cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);
    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("keyring");

    let ks = std::sync::Arc::new(TestKeyService::new());
    let pg_kr = std::sync::Arc::new(
        PostgresKeyring::open_verified(&content_pool, keyring_pool, ks).expect("open keyring"),
    );
    let keyring = std::sync::Arc::new(Keyring::new(pg_kr as std::sync::Arc<dyn KeyringBackend>));

    let schema = test_schema("v1-legacy-standing");
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-v1-legacy",
    )
    .expect("space");
    let ctx = PgSpaceContext::new(
        content_pool.clone(),
        std::sync::Arc::clone(&keyring),
        "main",
        "v1-legacy-space",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    ctx.key_admin().initialize_epoch().expect("init ep1");
    let docs = PgDocumentStore::new(ctx.clone());
    let admin = PgSpaceAdmin::new(ctx.clone());

    let decl = RecordDecl {
        kind: "idea".to_owned(),
        standing: true,
        text: vec![Pointer::parse("/title").expect("ptr")],
        keys: vec![Pointer::parse("/status").expect("ptr")],
        matched: Some(0),
    };
    let view = StandingView {
        own: vec![OwnCollection {
            id: "own".to_owned(),
            speaker: None,
        }],
        command_writable: Vec::new(),
        person: vec!["human:ada".to_owned()],
        admit: vec![Standing::Affirmed, Standing::Attested, Standing::Unverified],
        levels: Vec::new(),
    };
    let model = ModelId::parse("v1-embed@0123456789abcdef").expect("model");
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");
    let mut env = samples::envelope(&["space"], "tr-v1s", "2026-11-30T10:00:00.000Z");
    env.space = "v1-legacy-space".to_owned();
    env.principal = Some("human:ada".to_owned());

    let mut d1 = samples::document("own/brief", &["space"], "brief text", "tr-v1d");
    d1.space = "v1-legacy-space".to_owned();
    d1.envelope = env.clone();
    let d1_meta = docs.put_document_held(d1, Expect::Absent).expect("doc");

    let lw = LaneWrite {
        evidence: Some(Evidence {
            doc: "own/brief".to_owned(),
            doc_hash: d1_meta.content_hash,
            units: vec![1],
            rule: "sentences/1".to_owned(),
            speaker: None,
            verbatim: true,
        }),
        ..LaneWrite::default()
    };
    docs.put_declared_record(
        "ideas",
        &decl,
        "legacy-1",
        json!({ "title": "preserved v1 standing", "status": "open" }),
        env.clone(),
        Expect::Absent,
        lw,
        &reader,
    )
    .expect("put declared");
    docs.put_record_vector(
        "ideas",
        &decl,
        "legacy-1",
        &match_digest("preserved v1 standing").expect("digest"),
        &model,
        vec![1.0, 0.0, 0.0],
    )
    .expect("put vector");
    docs.decide_record(
        "ideas",
        &decl,
        "legacy-1",
        RecordDecision {
            decision: Decision::Affirm,
            by: "human:ada".to_owned(),
            at: "2026-11-30T10:01:00.000Z".to_owned(),
            assurance: Assurance::terminal(),
            trace_id: None,
        },
        &view,
        &reader,
    )
    .expect("affirm");

    // Capture the exact archived `standing` JSON for `legacy-1`.
    let snap = admin.snapshot().expect("snap");
    let mut archived_standing = None;
    snap.export(&mut |item| {
        if let ArchiveItem::Record { id, standing, .. } = item
            && id == "legacy-1"
        {
            archived_standing = standing;
        }
        Ok(())
    })
    .expect("export");
    drop(snap);
    let standing_val = archived_standing.expect("archived standing");

    // Simulate a schema-v1 space that had imported that archive (so `standing` sits inside
    // `records.sealed_meta` and no v2 lane tables exist yet): overwrite `legacy-1` with
    // `sealed_meta.standing = Some(standing_val)` via a v1-style sealed record, drop v2 tables,
    // and set schema_version = 1.
    let s = schema.as_str();
    let pool_inner = content_pool.inner().clone();
    let s_owned = s.to_owned();
    let rec_row = content_pool
        .runtime()
        .block_on(async move {
            let mut client = pool_inner.get().await.expect("client");
            let tx = umbel_store_postgres::begin_read_tx(
                &mut client,
                &umbel_store_postgres::TxAccess::Admin,
                true,
            )
            .await
            .expect("tx");
            let row = tx
                .query_one(
                    &format!(
                        "SELECT id_lookup, rev, wrapped_key, sealed_meta FROM {s_owned}.records LIMIT 1"
                    ),
                    &[],
                )
                .await
                .expect("select rec");
            tx.commit().await.expect("commit");
            Ok(row)
        })
        .expect("load rec row");
    let id_lookup: Vec<u8> = rec_row.get(0);
    let rev_i64: i64 = rec_row.get(1);
    let wrapped_key: Vec<u8> = rec_row.get(2);
    let sealed_meta: Vec<u8> = rec_row.get(3);
    let ek = keyring.epoch_key("main", s, 1).expect("ek1");
    let mut pk = Vec::new();
    for part in [
        b"ideas".as_slice(),
        b"idea".as_slice(),
        id_lookup.as_slice(),
    ] {
        pk.extend_from_slice(&(part.len() as u32).to_be_bytes());
        pk.extend_from_slice(part);
    }
    let dk = umbel_store_postgres::unwrap_data_key(
        &ek,
        "v1-legacy-space",
        1,
        "records",
        &pk,
        &wrapped_key,
    )
    .expect("unwrap dk");
    let target = umbel_store::record_target("ideas", "idea", "legacy-1");
    let meta_aad = umbel_store_postgres::ValueAad {
        space_id: "v1-legacy-space",
        table: "records",
        row_id: &target,
        rev: u64::try_from(rev_i64).expect("rev"),
        column: "sealed_meta",
    };
    let meta_plain = umbel_store_postgres::open_value(
        &dk,
        &meta_aad,
        &sealed_meta,
        umbel_store_postgres::PaddingBucket::Content,
    )
    .expect("open meta");
    let mut meta_json: serde_json::Value = serde_json::from_slice(&meta_plain).expect("parse meta");
    meta_json["standing"] = standing_val.clone();
    let new_meta_bytes = serde_json::to_vec(&meta_json).expect("encode meta");
    let new_sealed_meta = umbel_store_postgres::seal_value(
        &dk,
        &meta_aad,
        &new_meta_bytes,
        umbel_store_postgres::PaddingBucket::Content,
    )
    .expect("seal meta");

    let pool_inner2 = content_pool.inner().clone();
    let s_owned2 = s.to_owned();
    content_pool
        .runtime()
        .block_on(async move {
            let mut client = pool_inner2.get().await.expect("client");
            let tx = begin_write_tx(&mut client, TxMode::Admin)
                .await
                .expect("admin tx");
            tx.execute(
                &format!("UPDATE {s_owned2}.records SET sealed_meta = $1 WHERE id_lookup = $2"),
                &[&new_sealed_meta, &id_lookup],
            )
            .await
            .expect("update sealed_meta");
            tx.commit().await.expect("commit");
            Ok(())
        })
        .expect("write legacy sealed_meta");

    content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &format!(
                "DROP TABLE {s}.record_charges, {s}.record_decisions, {s}.record_evidence, \
                            {s}.record_vectors, {s}.record_keys, {s}.record_terms, \
                            {s}.record_lane, {s}.doc_standing, {s}.record_lane_meta, \
                            {s}.record_kinds; \
                 ALTER TABLE {s}.records DROP COLUMN rec_uid; \
                 UPDATE umbel_meta.schema_version SET version = 1 WHERE id = 1;"
            ),
        )
        .expect("roll back to v1 with legacy standing in records.sealed_meta");

    // Upgrade v1 -> v2, then reindex.
    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("meta v2");
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-v1-legacy",
    )
    .expect("space v1->v2");
    docs.reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("reindex v1 legacy standing");

    // Standing (Affirmed), evidence, and vector must all survive upgrade + reindex!
    let rec = docs
        .read_record("ideas", &decl, "legacy-1", &view, &reader)
        .expect("read legacy-1")
        .expect("present");
    let label = rec.label.expect("standing label");
    assert_eq!(label.standing, Standing::Affirmed);
    assert!(label.source.is_some(), "legacy evidence must be preserved");
    assert!(
        label.affirmed.is_some(),
        "legacy affirmation must be preserved"
    );

    let mq = RecordMatch {
        kind: "idea".to_owned(),
        texts: vec!["preserved v1 standing".to_owned()],
        k: 5,
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        exclude: Vec::new(),
    };
    let mv = MatchVectors {
        model: model.clone(),
        weight: 0.5,
        vectors: vec![vec![1.0, 0.0, 0.0]],
    };
    let page = docs
        .match_records("ideas", &decl, &mq, Some(&mv), &view, &reader)
        .expect("match legacy-1");
    assert_eq!(page.meaning, MeaningState::Served(model.clone()));

    // Re-export must keep the decisions, evidence, and vectors intact.
    let snap2 = admin.snapshot().expect("snap2");
    let mut reexported_standing = None;
    snap2
        .export(&mut |item| {
            if let ArchiveItem::Record { id, standing, .. } = item
                && id == "legacy-1"
            {
                reexported_standing = standing;
            }
            Ok(())
        })
        .expect("reexport");
    drop(snap2);
    let re_st = reexported_standing.expect("reexported standing");
    assert_eq!(re_st["decisions"], standing_val["decisions"]);
    assert_eq!(re_st["evidence"], standing_val["evidence"]);
    assert_eq!(re_st["vectors"], standing_val["vectors"]);
    assert_eq!(re_st["affirmedSeq"], standing_val["affirmedSeq"]);

    let rep = admin.check().expect("check");
    assert!(
        !rep.findings
            .iter()
            .any(|f| f.severity == CheckSeverity::Fail),
        "check findings after legacy standing materialization: {:?}",
        rep.findings
    );

    // Round 2 Blocker #1 (Opus + Astra): legacy `sealed_meta.standing` must have been cleared on
    // materialization so withdrawing, dropping the lane (unindexable body), and restoring the body
    // NEVER resurrects the withdrawn affirmation or exports stale v1 standing while unindexed.
    docs.decide_record(
        "ideas",
        &decl,
        "legacy-1",
        RecordDecision {
            decision: Decision::Withdraw,
            by: "human:ada".to_owned(),
            at: "2026-11-30T10:02:00.000Z".to_owned(),
            assurance: Assurance::terminal(),
            trace_id: None,
        },
        &view,
        &reader,
    )
    .expect("withdraw legacy-1");
    docs.put_record(
        "ideas",
        "idea",
        "legacy-1",
        json!({ "title": 42, "status": "open" }),
        env.clone(),
        Expect::Any,
    )
    .expect("make legacy-1 unindexable");
    docs.reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("reindex drops lane");

    // While unindexed, export must preserve the record's decision history (including the withdraw)
    // with `unindexed: true`, `affirmedSeq: null`, `evidence: null`, and `vectors: []` — never the
    // stale pre-withdraw v1 standing.
    let snap_unidx = admin.snapshot().expect("snap unindexed");
    let mut unidx_standing = None;
    snap_unidx
        .export(&mut |item| {
            if let ArchiveItem::Record { id, standing, .. } = item
                && id == "legacy-1"
            {
                unidx_standing = standing;
            }
            Ok(())
        })
        .expect("export unindexed");
    drop(snap_unidx);
    let unidx_st = unidx_standing.expect("unindexed record keeps decision history on export");
    assert_eq!(unidx_st["unindexed"], json!(true));
    assert_eq!(unidx_st["affirmedSeq"], serde_json::Value::Null);
    assert_eq!(unidx_st["evidence"], serde_json::Value::Null);
    assert_eq!(unidx_st["vectors"], json!([]));
    assert_eq!(
        unidx_st["decisions"].as_array().map(Vec::len),
        Some(2),
        "both affirm and withdraw decisions must survive unindexed export"
    );

    // Restoring original wording and reindexing must NOT resurrect the withdrawn affirmation!
    docs.put_record(
        "ideas",
        "idea",
        "legacy-1",
        json!({ "title": "preserved v1 standing", "status": "open" }),
        env,
        Expect::Any,
    )
    .expect("restore legacy-1 wording");
    docs.reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("reindex restored legacy-1");
    let after_restore = docs
        .read_record("ideas", &decl, "legacy-1", &view, &reader)
        .expect("read restored")
        .expect("present");
    let restored_label = after_restore.label.expect("label");
    assert_eq!(
        restored_label.standing,
        Standing::Unverified,
        "withdrawn v1 affirmation must never resurrect after lane drop + reindex"
    );
    assert!(restored_label.affirmed.is_none());
    assert!(restored_label.source.is_none());

    // Round 2 Blocker #2 (A25): reindexing a v1-upgraded affirmed record first with
    // `decl.standing = false` and then toggling back to `decl.standing = true` keeps the
    // affirmation when wording is unchanged.
    let schema2 = test_schema("v1-a25-toggle");
    migrate_space(
        &content_admin,
        &schema2,
        content_cluster.runtime().user(),
        "st-v1-a25",
    )
    .expect("space2");
    let ctx2 = PgSpaceContext::new(
        content_pool.clone(),
        keyring.clone(),
        "main",
        "v1-a25-space",
        schema2.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    ctx2.key_admin().initialize_epoch().expect("init ep1");
    let docs2 = PgDocumentStore::new(ctx2);
    let mut env2 = samples::envelope(&["space"], "tr-a25", "2026-11-30T10:00:00.000Z");
    env2.space = "v1-a25-space".to_owned();
    env2.principal = Some("human:ada".to_owned());
    docs2
        .put_declared_record(
            "ideas",
            &decl,
            "a25-1",
            json!({ "title": "toggle standing wording", "status": "open" }),
            env2,
            Expect::Absent,
            LaneWrite::default(),
            &reader,
        )
        .expect("put a25-1");
    docs2
        .decide_record(
            "ideas",
            &decl,
            "a25-1",
            RecordDecision {
                decision: Decision::Affirm,
                by: "human:ada".to_owned(),
                at: "2026-11-30T10:01:00.000Z".to_owned(),
                assurance: Assurance::terminal(),
                trace_id: None,
            },
            &view,
            &reader,
        )
        .expect("affirm a25-1");
    let admin2 = PgSpaceAdmin::new(PgSpaceContext::new(
        content_pool.clone(),
        keyring.clone(),
        "main",
        "v1-a25-space",
        schema2.clone(),
        DEFAULT_ROTATE_HOURS,
    ));
    let snap_a25 = admin2.snapshot().expect("snap a25");
    let mut a25_standing = None;
    snap_a25
        .export(&mut |item| {
            if let ArchiveItem::Record { id, standing, .. } = item
                && id == "a25-1"
            {
                a25_standing = standing;
            }
            Ok(())
        })
        .expect("export a25");
    drop(snap_a25);
    let a25_standing_val = a25_standing.expect("a25 standing");

    // Inject `a25_standing_val` into `records.sealed_meta` and roll `schema2` back to v1.
    let s2 = schema2.as_str();
    let pool_a = content_pool.inner().clone();
    let s2_a = s2.to_owned();
    let row2 = content_pool
        .runtime()
        .block_on(async move {
            let mut client = pool_a.get().await.expect("client");
            let tx = umbel_store_postgres::begin_read_tx(
                &mut client,
                &umbel_store_postgres::TxAccess::Admin,
                true,
            )
            .await
            .expect("tx");
            let r = tx
                .query_one(
                    &format!(
                        "SELECT id_lookup, rev, wrapped_key, sealed_meta FROM {s2_a}.records LIMIT 1"
                    ),
                    &[],
                )
                .await
                .expect("sel");
            tx.commit().await.expect("commit");
            Ok(r)
        })
        .expect("row2");
    let id_lk2: Vec<u8> = row2.get(0);
    let rev2: i64 = row2.get(1);
    let wk2: Vec<u8> = row2.get(2);
    let sm2: Vec<u8> = row2.get(3);
    let ek2 = keyring.epoch_key("main", s2, 1).expect("ek2");
    let mut pk2 = Vec::new();
    for part in [b"ideas".as_slice(), b"idea".as_slice(), id_lk2.as_slice()] {
        pk2.extend_from_slice(&(part.len() as u32).to_be_bytes());
        pk2.extend_from_slice(part);
    }
    let dk2 = umbel_store_postgres::unwrap_data_key(&ek2, "v1-a25-space", 1, "records", &pk2, &wk2)
        .expect("dk2");
    let target2 = umbel_store::record_target("ideas", "idea", "a25-1");
    let aad2 = umbel_store_postgres::ValueAad {
        space_id: "v1-a25-space",
        table: "records",
        row_id: &target2,
        rev: u64::try_from(rev2).expect("rev2"),
        column: "sealed_meta",
    };
    let mut mj2: serde_json::Value = serde_json::from_slice(
        &umbel_store_postgres::open_value(
            &dk2,
            &aad2,
            &sm2,
            umbel_store_postgres::PaddingBucket::Content,
        )
        .expect("open"),
    )
    .expect("json");
    mj2["standing"] = a25_standing_val;
    let new_sm2 = umbel_store_postgres::seal_value(
        &dk2,
        &aad2,
        &serde_json::to_vec(&mj2).expect("enc"),
        umbel_store_postgres::PaddingBucket::Content,
    )
    .expect("seal");
    let pool_b = content_pool.inner().clone();
    let s2_b = s2.to_owned();
    content_pool
        .runtime()
        .block_on(async move {
            let mut client = pool_b.get().await.expect("client");
            let tx = begin_write_tx(&mut client, TxMode::Admin)
                .await
                .expect("tx");
            tx.execute(
                &format!("UPDATE {s2_b}.records SET sealed_meta = $1 WHERE id_lookup = $2"),
                &[&new_sm2, &id_lk2],
            )
            .await
            .expect("upd");
            tx.commit().await.expect("commit");
            Ok(())
        })
        .expect("write sm2");
    content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &format!(
                "DROP TABLE {s2}.record_charges, {s2}.record_decisions, {s2}.record_evidence, \
                            {s2}.record_vectors, {s2}.record_keys, {s2}.record_terms, \
                            {s2}.record_lane, {s2}.doc_standing, {s2}.record_lane_meta, \
                            {s2}.record_kinds; \
                 ALTER TABLE {s2}.records DROP COLUMN rec_uid;"
            ),
        )
        .expect("rollback schema2 to v1");
    migrate_space(
        &content_admin,
        &schema2,
        content_cluster.runtime().user(),
        "st-v1-a25",
    )
    .expect("upgrade schema2");

    let mut decl_no_standing = decl.clone();
    decl_no_standing.standing = false;
    docs2
        .reindex_records("ideas", &decl_no_standing, &|_| Vec::new(), None, false)
        .expect("reindex standing=false");
    docs2
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("reindex standing=true");
    let got_a25 = docs2
        .read_record("ideas", &decl, "a25-1", &view, &reader)
        .expect("read a25-1")
        .expect("present");
    assert_eq!(
        got_a25.label.expect("label").standing,
        Standing::Affirmed,
        "A25: toggling standing false -> true across v1 upgrade must preserve affirmation"
    );

    // Round 3 Blockers #1, #2, #3:
    // - #1: snapshot taken between rebuild chunks after chunk 1 materialized + cleared legacy
    //   standing must export chunk 1's materialized standing (not drop it due to empty decl_json);
    // - #2: an unrelated undeclared body edit (changing only `status`, keeping text & match field
    //   identical) before the first rebuild must preserve affirmation, evidence, and vector;
    // - #3: a backup taken before the first rebuild must carry `kindStale: true` even if legacy
    //   `meta.standing` had `kindStale: false`, and restore cleanly (even with an unindexable body).
    let schema3 = test_schema("v1-r3-checks");
    migrate_space(
        &content_admin,
        &schema3,
        content_cluster.runtime().user(),
        "st-v1-r3",
    )
    .expect("space3");
    let ctx3 = PgSpaceContext::new(
        content_pool.clone(),
        keyring.clone(),
        "main",
        "v1-r3-space",
        schema3.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    ctx3.key_admin().initialize_epoch().expect("init ep1");
    let docs3 = PgDocumentStore::new(ctx3.clone());
    let admin3 = PgSpaceAdmin::new(ctx3.clone());
    let mut env3 = samples::envelope(&["space"], "tr-r3", "2026-11-30T10:00:00.000Z");
    env3.space = "v1-r3-space".to_owned();
    env3.principal = Some("human:ada".to_owned());

    let mut d3 = samples::document("own/r3doc", &["space"], "r3 source", "tr-r3d");
    d3.space = "v1-r3-space".to_owned();
    d3.envelope = env3.clone();
    let d3_meta = docs3.put_document_held(d3, Expect::Absent).expect("d3");

    for (rid, title) in [
        ("r3-a", "chunk one wording"),
        ("r3-b", "chunk two wording"),
        ("r3-c", "will turn unindexable"),
    ] {
        let lw = LaneWrite {
            evidence: Some(Evidence {
                doc: "own/r3doc".to_owned(),
                doc_hash: d3_meta.content_hash.clone(),
                units: vec![1],
                rule: "sentences/1".to_owned(),
                speaker: None,
                verbatim: true,
            }),
            ..LaneWrite::default()
        };
        docs3
            .put_declared_record(
                "ideas",
                &decl,
                rid,
                json!({ "title": title, "status": "open" }),
                env3.clone(),
                Expect::Absent,
                lw,
                &reader,
            )
            .expect("put r3");
        docs3
            .put_record_vector(
                "ideas",
                &decl,
                rid,
                &match_digest(title).expect("digest"),
                &model,
                vec![1.0, 0.0, 0.0],
            )
            .expect("vec r3");
        docs3
            .decide_record(
                "ideas",
                &decl,
                rid,
                RecordDecision {
                    decision: Decision::Affirm,
                    by: "human:ada".to_owned(),
                    at: "2026-11-30T10:01:00.000Z".to_owned(),
                    assurance: Assurance::terminal(),
                    trace_id: None,
                },
                &view,
                &reader,
            )
            .expect("affirm r3");
    }

    let snap3 = admin3.snapshot().expect("snap3");
    let mut r3_standings: std::collections::HashMap<String, serde_json::Value> =
        std::collections::HashMap::new();
    snap3
        .export(&mut |item| {
            if let ArchiveItem::Record {
                id,
                standing: Some(st),
                ..
            } = item
            {
                r3_standings.insert(id, st);
            }
            Ok(())
        })
        .expect("export3");
    drop(snap3);

    // Inject all 3 standings into `records.sealed_meta` and roll `schema3` back to v1.
    let s3 = schema3.as_str();
    let pool_3a = content_pool.inner().clone();
    let s3_a = s3.to_owned();
    let rows3 = content_pool
        .runtime()
        .block_on(async move {
            let mut client = pool_3a.get().await.expect("client");
            let tx = umbel_store_postgres::begin_read_tx(
                &mut client,
                &umbel_store_postgres::TxAccess::Admin,
                true,
            )
            .await
            .expect("tx");
            let rs = tx
                .query(
                    &format!("SELECT id_lookup, rev, wrapped_key, sealed_meta FROM {s3_a}.records"),
                    &[],
                )
                .await
                .expect("sel3");
            tx.commit().await.expect("commit");
            Ok(rs)
        })
        .expect("rows3");
    let ek3 = keyring.epoch_key("main", s3, 1).expect("ek3");
    let lk3 = keyring
        .lookup_key("main", s3, "v1-r3-space", 1)
        .expect("lk3");
    let id_by_lookup: std::collections::HashMap<Vec<u8>, String> = r3_standings
        .keys()
        .map(|rid| {
            (
                umbel_store_postgres::lookup_value(
                    &lk3,
                    umbel_store_postgres::LookupDomain::RecordId,
                    rid.as_bytes(),
                ),
                rid.clone(),
            )
        })
        .collect();
    let mut updates3: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
    for row in rows3 {
        let id_lk: Vec<u8> = row.get(0);
        let rev_v: i64 = row.get(1);
        let wk: Vec<u8> = row.get(2);
        let sm: Vec<u8> = row.get(3);
        let rec_id = id_by_lookup.get(&id_lk).expect("known rec_id").clone();
        let mut pk = Vec::new();
        for part in [b"ideas".as_slice(), b"idea".as_slice(), id_lk.as_slice()] {
            pk.extend_from_slice(&(part.len() as u32).to_be_bytes());
            pk.extend_from_slice(part);
        }
        let dk = umbel_store_postgres::unwrap_data_key(&ek3, "v1-r3-space", 1, "records", &pk, &wk)
            .expect("dk3");
        let tgt = umbel_store::record_target("ideas", "idea", &rec_id);
        let aad = umbel_store_postgres::ValueAad {
            space_id: "v1-r3-space",
            table: "records",
            row_id: &tgt,
            rev: u64::try_from(rev_v).expect("rev"),
            column: "sealed_meta",
        };
        let mut mj: serde_json::Value = serde_json::from_slice(
            &umbel_store_postgres::open_value(
                &dk,
                &aad,
                &sm,
                umbel_store_postgres::PaddingBucket::Content,
            )
            .expect("open meta"),
        )
        .expect("json");
        mj["standing"] = r3_standings.get(&rec_id).expect("standing for rec").clone();
        let new_sm = umbel_store_postgres::seal_value(
            &dk,
            &aad,
            &serde_json::to_vec(&mj).expect("enc"),
            umbel_store_postgres::PaddingBucket::Content,
        )
        .expect("seal");
        updates3.push((id_lk, new_sm));
    }
    let pool_3b = content_pool.inner().clone();
    let s3_b = s3.to_owned();
    content_pool
        .runtime()
        .block_on(async move {
            let mut client = pool_3b.get().await.expect("client");
            let tx = begin_write_tx(&mut client, TxMode::Admin)
                .await
                .expect("tx");
            for (id_lk, new_sm) in updates3 {
                tx.execute(
                    &format!("UPDATE {s3_b}.records SET sealed_meta = $1 WHERE id_lookup = $2"),
                    &[&new_sm, &id_lk],
                )
                .await
                .expect("upd3");
            }
            tx.commit().await.expect("commit");
            Ok(())
        })
        .expect("write sm3");
    content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &format!(
                "DROP TABLE {s3}.record_charges, {s3}.record_decisions, {s3}.record_evidence, \
                            {s3}.record_vectors, {s3}.record_keys, {s3}.record_terms, \
                            {s3}.record_lane, {s3}.doc_standing, {s3}.record_lane_meta, \
                            {s3}.record_kinds; \
                 ALTER TABLE {s3}.records DROP COLUMN rec_uid;"
            ),
        )
        .expect("rollback schema3 to v1");
    migrate_space(
        &content_admin,
        &schema3,
        content_cluster.runtime().user(),
        "st-v1-r3",
    )
    .expect("upgrade schema3");

    // R4 Blocker #2: a temporary invalid key (`status: 123`) followed by correcting it before
    // rebuild must NOT erase valid legacy standing (affirmation, evidence, or vectors).
    docs3
        .put_record(
            "ideas",
            "idea",
            "r3-a",
            json!({ "title": "chunk one wording", "status": 123 }),
            env3.clone(),
            Expect::Any,
        )
        .expect("temporary invalid key on r3-a");
    // R3 Blocker #2: unrelated valid key edit (`status: "archived"`) on `r3-a` before rebuild.
    docs3
        .put_record(
            "ideas",
            "idea",
            "r3-a",
            json!({ "title": "chunk one wording", "status": "archived" }),
            env3.clone(),
            Expect::Any,
        )
        .expect("edit status only on r3-a");
    // R3 Blocker #3: make `r3-c` unindexable before first rebuild, and add a plain sibling
    // `r3-plain` with NO legacy `meta.standing` (R5 Blocker #2), then backup & restore BEFORE
    // running any rebuild!
    docs3
        .put_record(
            "ideas",
            "idea",
            "r3-c",
            json!({ "title": 999, "status": "open" }),
            env3.clone(),
            Expect::Any,
        )
        .expect("make r3-c unindexable");
    docs3
        .put_record(
            "ideas",
            "idea",
            "r3-plain",
            json!({ "title": "plain sibling without legacy standing", "status": "open" }),
            env3,
            Expect::Absent,
        )
        .expect("put plain sibling r3-plain");

    let snap_pre = admin3.snapshot().expect("pre-rebuild snap");
    let snap_pre_digest = snap_pre.archive_digest().expect("pre-rebuild digest");
    let mut pre_items = Vec::new();
    snap_pre
        .export(&mut |item| {
            if let ArchiveItem::Record {
                ref id,
                standing: Some(ref st),
                ..
            } = item
            {
                assert_eq!(
                    st["kindStale"],
                    json!(true),
                    "pre-rebuild backup for `{id}` must propagate kindStale=true"
                );
                if id == "r3-plain" {
                    assert_eq!(
                        st["unindexed"],
                        json!(true),
                        "plain sibling without legacy standing must export as unindexed stale (R5 Blocker #2)"
                    );
                } else {
                    assert!(
                        st.get("laneWordingHash").is_some() && st.get("laneMatchDigest").is_some(),
                        "pre-rebuild backup for `{id}` must emit consistent stale binding fields"
                    );
                }
            }
            pre_items.push(item);
            Ok(())
        })
        .expect("export pre-rebuild");
    drop(snap_pre);

    // Restoring that pre-rebuild backup into both PG and Embedded must succeed, keep kind Stale,
    // and preserve exact archive_digest before any write or rebuild (R4 Blocker #3 + R5 Blocker #2).
    let schema3_restore = test_schema("v1-r3-pre-restore");
    migrate_space(
        &content_admin,
        &schema3_restore,
        content_cluster.runtime().user(),
        "st-v1-r3-res",
    )
    .expect("space3 restore");
    let ctx3_res = PgSpaceContext::new(
        content_pool.clone(),
        keyring.clone(),
        "main",
        "v1-r3-space",
        schema3_restore,
        DEFAULT_ROTATE_HOURS,
    );
    ctx3_res.key_admin().initialize_epoch().expect("init ep1");
    let docs3_res = PgDocumentStore::new(ctx3_res.clone());
    let admin3_res = PgSpaceAdmin::new(ctx3_res);
    let mut pre_iter = pre_items.clone().into_iter().map(Ok);
    admin3_res
        .import(&mut pre_iter)
        .expect("import pre-rebuild backup with unindexable record must succeed");
    assert_eq!(
        docs3_res.lane_state("ideas", &decl).expect("stale state"),
        umbel_store::lane::LaneState::Stale,
        "pre-rebuild backup must restore as Stale, never Ready"
    );
    let snap_pre_res = admin3_res.snapshot().expect("pre-rebuild restored snap");
    assert_eq!(
        snap_pre_res.archive_digest().expect("restored digest"),
        snap_pre_digest,
        "pre-rebuild backup with plain sibling must preserve archive_digest on PG restore (R4 #3 + R5 #2)"
    );
    drop(snap_pre_res);

    let emb_pre_dir = tempfile::tempdir().expect("emb pre dir");
    let emb_pre = umbel_store_embedded::EmbeddedBackend::new(
        emb_pre_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    )
    .open_space_concrete("v1-r3-space")
    .expect("open emb pre");
    let mut pre_emb_iter = pre_items.into_iter().map(Ok);
    emb_pre
        .admin
        .import(&mut pre_emb_iter)
        .expect("import pre-rebuild backup into Embedded");
    let snap_pre_emb = emb_pre.admin.snapshot().expect("emb pre snap");
    assert_eq!(
        snap_pre_emb.archive_digest().expect("emb pre digest"),
        snap_pre_digest,
        "pre-rebuild backup with plain sibling must preserve archive_digest on Embedded restore (R5 #2)"
    );
    drop(snap_pre_emb);

    // R3 Blocker #1 + R4 Blocker #4: rebuild `schema3` with chunk size 1 under a declaration that
    // toggles `standing` from `true` to `false`; take a snapshot right after chunk 1 (`r3-a`) has
    // materialized and cleared its legacy standing, BEFORE chunk 2 (`r3-b`) commits!
    let decl_no_standing = RecordDecl {
        standing: false,
        ..decl.clone()
    };
    let chunked_docs3 =
        PgDocumentStore::new(ctx3).with_lane_limits(umbel_store::lane::LaneLimits {
            reindex_chunk: 1,
            ..umbel_store::lane::LaneLimits::default()
        });
    let mid_snap_capture: std::sync::Mutex<Option<(umbel_store::ContentHash, Vec<ArchiveItem>)>> =
        std::sync::Mutex::new(None);
    let scan_idx = std::sync::atomic::AtomicUsize::new(0);
    let admin3_for_cb = admin3.clone();
    chunked_docs3
        .reindex_records(
            "ideas",
            &decl_no_standing,
            &|_| {
                let n = scan_idx.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                // n == 0 is chunk 1 (`r3-a`, before its write tx); n == 1 is chunk 2 (`r3-b`,
                // right AFTER chunk 1 committed and cleared `r3-a`'s legacy standing!).
                if n == 1 {
                    let mid_snap = admin3_for_cb.snapshot().expect("mid-rebuild snap");
                    let mid_digest = mid_snap.archive_digest().expect("mid-rebuild digest");
                    let mut mid_items = Vec::new();
                    mid_snap
                        .export(&mut |item| {
                            mid_items.push(item);
                            Ok(())
                        })
                        .expect("mid-rebuild export");
                    *mid_snap_capture.lock().unwrap() = Some((mid_digest, mid_items));
                }
                Vec::new()
            },
            None,
            false,
        )
        .expect("chunked rebuild");
    let (mid_digest, mid_items) = mid_snap_capture
        .into_inner()
        .unwrap()
        .expect("mid-rebuild snapshot captured");
    let expected_mid_decl = decl_no_standing.to_json();
    let mut saw_r3_a = false;
    let mut saw_r3_b = false;
    for item in &mid_items {
        if let ArchiveItem::Record {
            id,
            standing: Some(st),
            ..
        } = item
        {
            assert_eq!(
                st["decl"], expected_mid_decl,
                "mid-rebuild snapshot must emit one snapshot-level decl for `{id}` (R4 Blocker #4)"
            );
            assert_eq!(st["kindStale"], json!(true));
            if id == "r3-a" {
                saw_r3_a = true;
                assert!(st["affirmedSeq"].as_i64().is_some());
                assert!(!st["evidence"].is_null());
                assert_eq!(st["vectors"].as_array().map(Vec::len), Some(1));
            } else if id == "r3-b" {
                saw_r3_b = true;
                assert!(st["affirmedSeq"].as_i64().is_some());
                assert!(!st["evidence"].is_null());
                assert_eq!(st["vectors"].as_array().map(Vec::len), Some(1));
            }
        }
    }
    assert!(saw_r3_a && saw_r3_b);

    // Restoring that mid-rebuild snapshot into both PG and Embedded must preserve exact digest,
    // and toggling `standing` back to `true` after rebuild must keep both records `Affirmed`!
    let schema3_mid = test_schema("v1-r4-mid-restore");
    migrate_space(
        &content_admin,
        &schema3_mid,
        content_cluster.runtime().user(),
        "st-v1-r4-mid",
    )
    .expect("space3 mid restore");
    let ctx3_mid = PgSpaceContext::new(
        content_pool.clone(),
        keyring.clone(),
        "main",
        "v1-r3-space",
        schema3_mid,
        DEFAULT_ROTATE_HOURS,
    );
    ctx3_mid.key_admin().initialize_epoch().expect("init ep1");
    let docs3_mid = PgDocumentStore::new(ctx3_mid.clone());
    let admin3_mid = PgSpaceAdmin::new(ctx3_mid);
    let mut mid_pg_iter = mid_items.clone().into_iter().map(Ok);
    admin3_mid
        .import(&mut mid_pg_iter)
        .expect("import mid-rebuild snapshot into PG");
    let mid_pg_snap = admin3_mid.snapshot().expect("mid pg snap");
    assert_eq!(
        mid_pg_snap.archive_digest().expect("mid pg digest"),
        mid_digest,
        "mid-rebuild snapshot must keep exact archive_digest on PG restore"
    );
    drop(mid_pg_snap);

    let emb_mid_dir = tempfile::tempdir().expect("emb mid dir");
    let emb_mid = umbel_store_embedded::EmbeddedBackend::new(
        emb_mid_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    )
    .open_space_concrete("v1-r3-space")
    .expect("open emb mid");
    let mut mid_emb_iter = mid_items.into_iter().map(Ok);
    emb_mid
        .admin
        .import(&mut mid_emb_iter)
        .expect("import mid-rebuild snapshot into Embedded");
    let mid_emb_snap = emb_mid.admin.snapshot().expect("mid emb snap");
    assert_eq!(
        mid_emb_snap.archive_digest().expect("mid emb digest"),
        mid_digest,
        "mid-rebuild snapshot must keep exact archive_digest on Embedded restore"
    );
    drop(mid_emb_snap);

    docs3_mid
        .reindex_records("ideas", &decl_no_standing, &|_| Vec::new(), None, false)
        .expect("finish mid-restored rebuild with standing=false");
    docs3_mid
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("toggle standing back to true");
    for rid in ["r3-a", "r3-b"] {
        let rec = docs3_mid
            .read_record("ideas", &decl, rid, &view, &reader)
            .expect("read toggled")
            .expect("present");
        let lbl = rec.label.expect("label");
        assert_eq!(
            lbl.standing,
            Standing::Affirmed,
            "`{rid}` must stay Affirmed after mid-rebuild restore + standing toggle"
        );
        assert!(lbl.source.is_some());
    }

    // Re-toggle `schema3` back to `decl` (`standing: true`) and verify R3/R4 Blocker #2:
    // `r3-a` (temporary invalid key `status: 123` -> `status: "archived"`) kept affirmation,
    // evidence, AND vector!
    docs3
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("re-enable standing on schema3");
    let r3_a = docs3
        .read_record("ideas", &decl, "r3-a", &view, &reader)
        .expect("read r3-a")
        .expect("present");
    let r3_a_lbl = r3_a.label.expect("label");
    assert_eq!(
        r3_a_lbl.standing,
        Standing::Affirmed,
        "temporary invalid key + status edit before rebuild must keep affirmation"
    );
    assert!(
        r3_a_lbl.source.is_some(),
        "temporary invalid key + status edit before rebuild must keep evidence"
    );
    // Give the plain sibling `r3-plain` (added for R5 Blocker #2 without a vector) its own vector
    // so `MeaningState::Served` proves `r3-a` and `r3-b` both retained their pre-rebuild vectors!
    docs3
        .put_record_vector(
            "ideas",
            &decl,
            "r3-plain",
            &match_digest("plain sibling without legacy standing").expect("plain digest"),
            &model,
            vec![0.0, 1.0, 0.0],
        )
        .expect("vec r3-plain");
    let r3_match = docs3
        .match_records(
            "ideas",
            &decl,
            &RecordMatch {
                kind: "idea".to_owned(),
                texts: vec!["chunk one wording".to_owned()],
                k: 5,
                keys: Vec::new(),
                standings: Vec::new(),
                verified_only: false,
                exclude: Vec::new(),
            },
            Some(&MatchVectors {
                model: model.clone(),
                weight: 0.5,
                vectors: vec![vec![1.0, 0.0, 0.0]],
            }),
            &view,
            &reader,
        )
        .expect("match r3");
    assert_eq!(
        r3_match.meaning,
        MeaningState::Served(model.clone()),
        "temporary invalid key + status edit before rebuild must keep vectors"
    );

    // R4 Blocker #1: an un-affirmed legacy v1 record whose wording was edited while still on v1
    // (so `sealed_meta.standing` has `evidence` + `vectors`, no `affirmedSeq`, and no explicit
    // `laneWordingHash`/`laneMatchDigest`) must fail closed on v1->v2 upgrade + reindex: its old
    // evidence must NOT make the edited wording appear `Attested` and its old vector must NOT
    // serve the edited text!
    let schema4 = test_schema("v1-r4-unaffirmed");
    migrate_space(
        &content_admin,
        &schema4,
        content_cluster.runtime().user(),
        "st-v1-r4-unaff",
    )
    .expect("space4");
    let ctx4 = PgSpaceContext::new(
        content_pool.clone(),
        keyring.clone(),
        "main",
        "v1-r4-unaff-space",
        schema4.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    ctx4.key_admin().initialize_epoch().expect("init ep1");
    let docs4 = PgDocumentStore::new(ctx4.clone());
    let admin4 = PgSpaceAdmin::new(ctx4);
    let mut env4 = samples::envelope(&["space"], "tr-v1-r4", "2026-11-30T10:00:00.000Z");
    env4.space = "v1-r4-unaff-space".to_owned();
    env4.principal = Some("human:ada".to_owned());
    let mut doc4 = samples::document("own/src", &["space"], "source text", "tr-v1-r4-d");
    doc4.space = "v1-r4-unaff-space".to_owned();
    doc4.envelope = env4.clone();
    let doc4_meta = docs4.put_document_held(doc4, Expect::Absent).expect("doc4");
    docs4
        .put_declared_record(
            "ideas",
            &decl,
            "unaff-1",
            json!({ "title": "original attested wording", "status": "open" }),
            env4.clone(),
            Expect::Absent,
            LaneWrite {
                evidence: Some(Evidence {
                    doc: "own/src".to_owned(),
                    doc_hash: doc4_meta.content_hash,
                    units: vec![1],
                    rule: "sentences/1".to_owned(),
                    speaker: None,
                    verbatim: true,
                }),
                ..LaneWrite::default()
            },
            &reader,
        )
        .expect("put unaff-1");
    docs4
        .put_record_vector(
            "ideas",
            &decl,
            "unaff-1",
            &match_digest("original attested wording").expect("digest4"),
            &model,
            vec![1.0, 0.0, 0.0],
        )
        .expect("vec unaff-1");
    let snap4 = admin4.snapshot().expect("snap4");
    let mut unaff_standing = None;
    snap4
        .export(&mut |item| {
            if let ArchiveItem::Record { id, standing, .. } = item
                && id == "unaff-1"
            {
                unaff_standing = standing;
            }
            Ok(())
        })
        .expect("export unaff-1");
    drop(snap4);
    let mut unaff_st = unaff_standing.expect("unaff standing");
    // Strip `laneWordingHash` and `laneMatchDigest` to match an actual PostgreSQL schema-v1
    // payload/backup (which carried `kindStale: false` and no binding fields).
    if let serde_json::Value::Object(ref mut map) = unaff_st {
        map.remove("laneWordingHash");
        map.remove("laneMatchDigest");
    }
    assert_eq!(unaff_st["kindStale"], json!(false));
    assert!(unaff_st["affirmedSeq"].is_null());
    assert!(!unaff_st["evidence"].is_null());
    assert_eq!(unaff_st["vectors"].as_array().map(Vec::len), Some(1));

    // Simulate editing the record while still on v1 (new body, old `sealed_meta.standing` kept
    // verbatim with `kindStale: false` and no `laneWordingHash`/`laneMatchDigest`).
    docs4
        .put_record(
            "ideas",
            "idea",
            "unaff-1",
            json!({ "title": "edited while on v1", "status": "open" }),
            env4,
            Expect::Any,
        )
        .expect("edit unaff-1 body");

    // R5 Blocker #1: Direct restore of a PostgreSQL schema-v1 backup (exported verbatim with
    // `kindStale: false` and no binding fields after the v1 body edit) must fail closed on BOTH
    // PostgreSQL and Embedded: old evidence must NOT make edited wording appear `Attested`, and
    // old vector must NOT serve the edited text!
    let snap4_v1_backup = admin4.snapshot().expect("snap4 v1 backup");
    let mut v1_backup_items = Vec::new();
    snap4_v1_backup
        .export(&mut |mut item| {
            if let ArchiveItem::Record {
                ref id,
                ref mut standing,
                ..
            } = item
                && id == "unaff-1"
            {
                *standing = Some(unaff_st.clone());
            }
            v1_backup_items.push(item);
            Ok(())
        })
        .expect("export simulated v1 backup");
    drop(snap4_v1_backup);

    let v1_direct_mq = RecordMatch {
        kind: "idea".to_owned(),
        texts: vec!["edited while on v1".to_owned()],
        k: 5,
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        exclude: Vec::new(),
    };
    let v1_direct_mv = MatchVectors {
        model: model.clone(),
        weight: 0.5,
        vectors: vec![vec![1.0, 0.0, 0.0]],
    };

    let scan_edited = |text: &str| {
        if text.contains("edited while on v1") {
            vec![umbel_store::MemoryFlag::HiddenText]
        } else {
            Vec::new()
        }
    };

    let schema4_direct = test_schema("v1-r5-direct-pg");
    migrate_space(
        &content_admin,
        &schema4_direct,
        content_cluster.runtime().user(),
        "st-v1-r5-dir",
    )
    .expect("space4 direct");
    let ctx4_direct = PgSpaceContext::new(
        content_pool.clone(),
        keyring.clone(),
        "main",
        "v1-r4-unaff-space",
        schema4_direct,
        DEFAULT_ROTATE_HOURS,
    );
    ctx4_direct
        .key_admin()
        .initialize_epoch()
        .expect("init ep1");
    let docs4_direct = PgDocumentStore::new(ctx4_direct.clone());
    let admin4_direct = PgSpaceAdmin::new(ctx4_direct);
    let mut v1_pg_iter = v1_backup_items.clone().into_iter().map(Ok);
    admin4_direct
        .import(&mut v1_pg_iter)
        .expect("direct restore v1 backup into PG");
    // R6 Blocker #3: unverified wording binding must promote the kind to Stale so stale empty
    // scan flags are NEVER served before `reindex_records` rescans the restored body!
    assert_eq!(
        docs4_direct
            .lane_state("ideas", &decl)
            .expect("pg direct stale"),
        umbel_store::lane::LaneState::Stale,
        "PG direct restore of unverified v1 wording must stay Stale until rescanned (R6 Blocker #3)"
    );
    assert!(matches!(
        docs4_direct.read_record("ideas", &decl, "unaff-1", &view, &reader),
        Err(StoreError::LaneStale)
    ));
    docs4_direct
        .reindex_records("ideas", &decl, &scan_edited, None, false)
        .expect("pg direct reindex");
    let pg_dir_rec = docs4_direct
        .read_record("ideas", &decl, "unaff-1", &view, &reader)
        .expect("pg direct read")
        .expect("present");
    assert_eq!(
        pg_dir_rec.flags,
        vec![umbel_store::MemoryFlag::HiddenText],
        "PG direct restore + reindex must recompute scan flags for edited wording (R6 Blocker #3)"
    );
    let pg_dir_lbl = pg_dir_rec.label.expect("pg direct label");
    assert_eq!(
        pg_dir_lbl.standing,
        Standing::Unverified,
        "PG direct restore of edited v1 backup must NOT attach old evidence (R5 Blocker #1)"
    );
    assert!(pg_dir_lbl.source.is_none());
    let pg_dir_page = docs4_direct
        .match_records(
            "ideas",
            &decl,
            &v1_direct_mq,
            Some(&v1_direct_mv),
            &view,
            &reader,
        )
        .expect("pg direct match");
    assert_eq!(
        pg_dir_page.meaning,
        MeaningState::Incomplete,
        "PG direct restore of edited v1 backup must NOT serve old vector (R5 Blocker #1)"
    );

    let emb_dir_v1 = tempfile::tempdir().expect("emb v1 direct dir");
    let emb_v1 = umbel_store_embedded::EmbeddedBackend::new(
        emb_dir_v1.path(),
        umbel_store_embedded::StoreOptions::default(),
    )
    .open_space_concrete("v1-r4-unaff-space")
    .expect("open emb v1 direct");
    let mut v1_emb_iter = v1_backup_items.into_iter().map(Ok);
    emb_v1
        .admin
        .import(&mut v1_emb_iter)
        .expect("direct restore v1 backup into Embedded");
    assert_eq!(
        emb_v1
            .sqlite
            .lane_state("ideas", &decl)
            .expect("emb direct stale"),
        umbel_store::lane::LaneState::Stale,
        "Embedded direct restore of unverified v1 wording must stay Stale until rescanned (R6 Blocker #3)"
    );
    assert!(matches!(
        emb_v1
            .sqlite
            .read_record("ideas", &decl, "unaff-1", &view, &reader),
        Err(StoreError::LaneStale)
    ));
    emb_v1
        .sqlite
        .reindex_records("ideas", &decl, &scan_edited, None, false)
        .expect("emb direct reindex");
    let emb_dir_rec = emb_v1
        .sqlite
        .read_record("ideas", &decl, "unaff-1", &view, &reader)
        .expect("emb direct read")
        .expect("present");
    assert_eq!(
        emb_dir_rec.flags,
        vec![umbel_store::MemoryFlag::HiddenText],
        "Embedded direct restore + reindex must recompute scan flags for edited wording (R6 Blocker #3)"
    );
    let emb_dir_lbl = emb_dir_rec.label.expect("emb direct label");
    assert_eq!(
        emb_dir_lbl.standing,
        Standing::Unverified,
        "Embedded direct restore of edited v1 backup must NOT attach old evidence (R5 Blocker #1)"
    );
    assert!(emb_dir_lbl.source.is_none());
    let emb_dir_page = emb_v1
        .sqlite
        .match_records(
            "ideas",
            &decl,
            &v1_direct_mq,
            Some(&v1_direct_mv),
            &view,
            &reader,
        )
        .expect("emb direct match");
    assert_eq!(
        emb_dir_page.meaning,
        MeaningState::Incomplete,
        "Embedded direct restore of edited v1 backup must NOT serve old vector (R5 Blocker #1)"
    );
    let s4 = schema4.as_str();
    let pool_4a = content_pool.inner().clone();
    let s4_a = s4.to_owned();
    let row4 = content_pool
        .runtime()
        .block_on(async move {
            let mut client = pool_4a.get().await.expect("client");
            let tx = umbel_store_postgres::begin_read_tx(
                &mut client,
                &umbel_store_postgres::TxAccess::Admin,
                true,
            )
            .await
            .expect("tx");
            let r = tx
                .query_one(
                    &format!("SELECT id_lookup, rev, wrapped_key, sealed_meta FROM {s4_a}.records"),
                    &[],
                )
                .await
                .expect("sel4");
            tx.commit().await.expect("commit");
            Ok(r)
        })
        .expect("row4");
    let id_lk4: Vec<u8> = row4.get(0);
    let rev4: i64 = row4.get(1);
    let wk4: Vec<u8> = row4.get(2);
    let sm4: Vec<u8> = row4.get(3);
    let ek4 = keyring.epoch_key("main", s4, 1).expect("ek4");
    let mut pk4 = Vec::new();
    for part in [b"ideas".as_slice(), b"idea".as_slice(), id_lk4.as_slice()] {
        pk4.extend_from_slice(&(part.len() as u32).to_be_bytes());
        pk4.extend_from_slice(part);
    }
    let dk4 =
        umbel_store_postgres::unwrap_data_key(&ek4, "v1-r4-unaff-space", 1, "records", &pk4, &wk4)
            .expect("dk4");
    let tgt4 = umbel_store::record_target("ideas", "idea", "unaff-1");
    let aad4 = umbel_store_postgres::ValueAad {
        space_id: "v1-r4-unaff-space",
        table: "records",
        row_id: &tgt4,
        rev: u64::try_from(rev4).expect("rev"),
        column: "sealed_meta",
    };
    let mut mj4: serde_json::Value = serde_json::from_slice(
        &umbel_store_postgres::open_value(
            &dk4,
            &aad4,
            &sm4,
            umbel_store_postgres::PaddingBucket::Content,
        )
        .expect("open meta4"),
    )
    .expect("json4");
    mj4["standing"] = unaff_st;
    let new_sm4 = umbel_store_postgres::seal_value(
        &dk4,
        &aad4,
        &serde_json::to_vec(&mj4).expect("enc4"),
        umbel_store_postgres::PaddingBucket::Content,
    )
    .expect("seal4");
    let pool_4b = content_pool.inner().clone();
    let s4_b = s4.to_owned();
    content_pool
        .runtime()
        .block_on(async move {
            let mut client = pool_4b.get().await.expect("client");
            let tx = begin_write_tx(&mut client, TxMode::Admin)
                .await
                .expect("tx");
            tx.execute(
                &format!("UPDATE {s4_b}.records SET sealed_meta = $1 WHERE id_lookup = $2"),
                &[&new_sm4, &id_lk4],
            )
            .await
            .expect("upd4");
            tx.commit().await.expect("commit");
            Ok(())
        })
        .expect("write sm4");
    content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &format!(
                "DROP TABLE {s4}.record_charges, {s4}.record_decisions, {s4}.record_evidence, \
                            {s4}.record_vectors, {s4}.record_keys, {s4}.record_terms, \
                            {s4}.record_lane, {s4}.doc_standing, {s4}.record_lane_meta, \
                            {s4}.record_kinds; \
                 ALTER TABLE {s4}.records DROP COLUMN rec_uid;"
            ),
        )
        .expect("rollback schema4 to v1");
    migrate_space(
        &content_admin,
        &schema4,
        content_cluster.runtime().user(),
        "st-v1-r4-unaff",
    )
    .expect("upgrade schema4");
    docs4
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("reindex schema4");
    let rec4 = docs4
        .read_record("ideas", &decl, "unaff-1", &view, &reader)
        .expect("read unaff-1")
        .expect("present");
    let lbl4 = rec4.label.expect("label4");
    assert_eq!(
        lbl4.standing,
        Standing::Unverified,
        "edited un-affirmed v1 record must NOT appear Attested after v1->v2 upgrade (R4 Blocker #1)"
    );
    assert!(lbl4.source.is_none());
    let m4 = docs4
        .match_records(
            "ideas",
            &decl,
            &RecordMatch {
                kind: "idea".to_owned(),
                texts: vec!["edited while on v1".to_owned()],
                k: 5,
                keys: Vec::new(),
                standings: Vec::new(),
                verified_only: false,
                exclude: Vec::new(),
            },
            Some(&MatchVectors {
                model,
                weight: 0.5,
                vectors: vec![vec![1.0, 0.0, 0.0]],
            }),
            &view,
            &reader,
        )
        .expect("match unaff-1");
    assert_eq!(
        m4.meaning,
        MeaningState::Incomplete,
        "edited un-affirmed v1 record must drop unproven vector on v1->v2 upgrade (R4 Blocker #1)"
    );
}
