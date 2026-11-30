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

    // Simulate a newer version (2): both runtime and admin refuse with STORE_SCHEMA_TOO_NEW.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            "UPDATE umbel_meta.schema_version SET version = 2 WHERE id = 1;",
        )
        .expect("set v2");
    let expected_err = StoreError::SchemaMismatch {
        found: 2,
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
            assert_eq!(meta_ver, 1);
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
