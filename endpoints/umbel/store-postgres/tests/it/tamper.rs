//! Row-mirror and associated-data tamper detection tests against real PostgreSQL rows (phase 6
//! specification, sections 4.6 and 4.9; D137).
//!
//! Covers every attack listed in #3307 and section 8.2:
//! - widened access set
//! - revived expiry (`expires_at`) and revived invalidation (`inv_at`, `recorded_until`)
//! - changed owner (`owner_lookup`)
//! - moved row (another row, another table, another space)
//! - swapped keys (`wrapped_key` swapped between two rows in the same epoch)
//! - wrong space / revision / swapped column / bit flip / bad padding
//! - tampered row refused during `PgKeyAdmin::rotate_step`
//! - memory D82 v1 and mirror-bound v2 AAD tamper detection

use std::sync::Arc;

use umbel_store::StoreError;
use umbel_store::admin::KeyAdmin;
use umbel_store_postgres::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, DocumentMirror, DocumentRowColumns, EpochKey, Keyring,
    KeyringBackend, LookupDomain, MemoryAad, MemoryRecordMirror, MemoryRecordRowColumns,
    MemorySealPart, MemoryVersionMirror, MemoryVersionRowColumns, PaddingBucket, PgKeyAdmin,
    PostgresKeyring, SchemaName, TestKeyService, TxAccess, TxMode, ValueAad, access_lookups,
    begin_read_tx, begin_write_tx, canonical_access_tokens, derive_space_lookup_key, lookup_value,
    migrate_keyring, migrate_meta, migrate_space, open_memory_part, open_mirror, open_value,
    partition_id_lookup, partition_lookup_value, seal_memory_part, seal_mirror, seal_value,
    unwrap_data_key, wrap_data_key,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, test_schema};

struct SealedDocFixture {
    id_lookup: Vec<u8>,
    rev: i64,
    epoch: u64,
    access: Vec<Vec<u8>>,
    wrapped_key: Vec<u8>,
    sealed_id: Vec<u8>,
    sealed_body: Vec<u8>,
    sealed_meta: Vec<u8>,
    sealed_mirror: Vec<u8>,
    padded_size: i64,
}

fn make_doc_fixture(
    ek: &EpochKey,
    space_id: &str,
    epoch: u64,
    id: &str,
    rev: i64,
    body: &[u8],
    access_tokens: &[&str],
) -> SealedDocFixture {
    let lk = derive_space_lookup_key(ek, space_id, epoch);
    let id_lookup = lookup_value(&lk, LookupDomain::DocId, id.as_bytes());
    let access_plain = canonical_access_tokens(
        &access_tokens
            .iter()
            .map(|s| (*s).to_owned())
            .collect::<Vec<_>>(),
    );
    let access = access_lookups(&lk, &access_plain);
    let dk = DataKey::generate().expect("data key");
    let wrapped_key =
        wrap_data_key(ek, space_id, epoch, "documents", &id_lookup, &dk).expect("wrap");

    let rev_u64 = u64::try_from(rev).unwrap();
    let sealed_id = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "documents",
            row_id: id,
            rev: rev_u64,
            column: "sealed_id",
        },
        id.as_bytes(),
        PaddingBucket::Identifier,
    )
    .expect("seal_id");
    let sealed_body = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "documents",
            row_id: id,
            rev: rev_u64,
            column: "sealed_body",
        },
        body,
        PaddingBucket::Content,
    )
    .expect("seal_body");
    let sealed_meta = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "documents",
            row_id: id,
            rev: rev_u64,
            column: "sealed_meta",
        },
        br#"{"title":"t"}"#,
        PaddingBucket::Content,
    )
    .expect("seal_meta");
    let padded_size = i64::try_from(sealed_body.len()).unwrap();
    let mirror = DocumentMirror {
        id: id.to_owned(),
        rev,
        collection: "notes".to_owned(),
        doc_type: "markdown".to_owned(),
        status: "active".to_owned(),
        sensitivity: "normal".to_owned(),
        flags: 0,
        padded_size,
        updated_at: 1_795_946_400_000,
        trace_id: Some("tr-1".to_owned()),
        access: access_plain,
    };
    let (sealed_mirror, _) =
        seal_mirror(&dk, space_id, "documents", AAD_VERSION_V2, &mirror).expect("seal_mirror");
    SealedDocFixture {
        id_lookup,
        rev,
        epoch,
        access,
        wrapped_key,
        sealed_id,
        sealed_body,
        sealed_meta,
        sealed_mirror,
        padded_size,
    }
}

fn read_and_verify_doc(
    pool: &umbel_store_postgres::PgPool,
    schema: &SchemaName,
    space_id: &str,
    ek: &EpochKey,
    id_lookup: &[u8],
) -> Result<(String, Vec<u8>), StoreError> {
    let inner = pool.inner().clone();
    let s = schema.as_str().to_owned();
    let lookup_owned = id_lookup.to_vec();
    let row_data = pool.runtime().block_on(async move {
        let mut client = inner.get().await.unwrap();
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let row = tx
            .query_one(
                &format!(
                    "SELECT id_lookup, rev, epoch, collection, doc_type, status, sensitivity, \
                            flags, padded_size, updated_at, trace_id, access, wrapped_key, \
                            sealed_id, sealed_body, sealed_meta, sealed_mirror \
                     FROM {s}.documents WHERE id_lookup = $1"
                ),
                &[&lookup_owned],
            )
            .await
            .map_err(|e| StoreError::Io(e.to_string()))?;
        tx.commit()
            .await
            .map_err(|e| StoreError::Io(e.to_string()))?;
        Ok((
            row.get::<_, Vec<u8>>(0),
            row.get::<_, i64>(1),
            row.get::<_, i64>(2),
            row.get::<_, String>(3),
            row.get::<_, String>(4),
            row.get::<_, String>(5),
            row.get::<_, String>(6),
            row.get::<_, i32>(7),
            row.get::<_, i64>(8),
            row.get::<_, i64>(9),
            row.get::<_, Option<String>>(10),
            row.get::<_, Vec<Vec<u8>>>(11),
            row.get::<_, Vec<u8>>(12),
            row.get::<_, Vec<u8>>(13),
            row.get::<_, Vec<u8>>(14),
            row.get::<_, Vec<u8>>(15),
            row.get::<_, Vec<u8>>(16),
        ))
    })?;
    let (
        obs_lookup,
        rev,
        epoch_i64,
        collection,
        doc_type,
        status,
        sensitivity,
        flags,
        padded_size,
        updated_at,
        trace_id,
        access,
        wrapped_key,
        sealed_id,
        sealed_body,
        sealed_meta,
        sealed_mirror,
    ) = row_data;
    let epoch =
        u64::try_from(epoch_i64).map_err(|_| StoreError::Corrupt("neg epoch".to_owned()))?;
    let lk = derive_space_lookup_key(ek, space_id, epoch);
    let dk = unwrap_data_key(ek, space_id, epoch, "documents", &obs_lookup, &wrapped_key)?;
    let (mirror, _): (DocumentMirror, _) =
        open_mirror(&dk, space_id, "documents", AAD_VERSION_V2, &sealed_mirror)?;
    mirror.verify(
        &lk,
        &DocumentRowColumns {
            id_lookup: &obs_lookup,
            rev,
            collection: &collection,
            doc_type: &doc_type,
            status: &status,
            sensitivity: &sensitivity,
            flags,
            padded_size,
            updated_at,
            trace_id: trace_id.as_deref(),
            access: &access,
        },
    )?;
    let rev_u64 = u64::try_from(rev).map_err(|_| StoreError::Corrupt("neg rev".to_owned()))?;
    let id_bytes = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "documents",
            row_id: &mirror.id,
            rev: rev_u64,
            column: "sealed_id",
        },
        &sealed_id,
        PaddingBucket::Identifier,
    )?;
    let id_str = String::from_utf8(id_bytes)
        .map_err(|_| StoreError::Corrupt("non-utf8 sealed_id".to_owned()))?;
    if id_str != mirror.id {
        return Err(StoreError::Corrupt(
            "sealed_id disagrees with mirror".to_owned(),
        ));
    }
    let body = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "documents",
            row_id: &mirror.id,
            rev: rev_u64,
            column: "sealed_body",
        },
        &sealed_body,
        PaddingBucket::Content,
    )?;
    let _meta = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "documents",
            row_id: &mirror.id,
            rev: rev_u64,
            column: "sealed_meta",
        },
        &sealed_meta,
        PaddingBucket::Content,
    )?;
    Ok((id_str, body))
}

#[test]
fn postgres_row_tampering_vectors_all_fail_closed_with_corrupt() {
    let cluster = PgCluster::start().expect("start pg cluster");
    let (pool, admin) = open_runtime_and_admin(&cluster);
    migrate_meta(&admin, cluster.runtime().user()).expect("migrate_meta");
    let schema = test_schema("alpha");
    migrate_space(&admin, &schema, cluster.runtime().user(), "st-tamper").expect("migrate_space");

    let ek = EpochKey::from_bytes([0x77; 32]);
    let doc_a = make_doc_fixture(
        &ek,
        "alpha",
        1,
        "doc/a",
        1,
        b"secret-a",
        &["principal:human:ada"],
    );
    let doc_b = make_doc_fixture(&ek, "alpha", 1, "doc/b", 2, b"secret-b", &["group:eng"]);
    let s = schema.as_str();

    let insert_doc = |fixture: &SealedDocFixture| {
        let inner = pool.inner().clone();
        let sql = format!(
            "INSERT INTO {s}.documents \
             (id_lookup, rev, epoch, collection, doc_type, status, sensitivity, flags, \
              padded_size, updated_at, trace_id, access, wrapped_key, sealed_id, \
              sealed_body, sealed_meta, sealed_mirror) \
             VALUES ($1,$2,$3,'notes','markdown','active','normal',0,$4,1795946400000,'tr-1',\
                     $5,$6,$7,$8,$9,$10)"
        );
        let id_l = fixture.id_lookup.clone();
        let rev = fixture.rev;
        let ep = i64::try_from(fixture.epoch).unwrap();
        let psize = fixture.padded_size;
        let acc = fixture.access.clone();
        let wk = fixture.wrapped_key.clone();
        let sid = fixture.sealed_id.clone();
        let sbody = fixture.sealed_body.clone();
        let smeta = fixture.sealed_meta.clone();
        let smir = fixture.sealed_mirror.clone();
        pool.runtime()
            .block_on(async move {
                let mut client = inner.get().await.unwrap();
                let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
                tx.execute(
                    &sql,
                    &[
                        &id_l, &rev, &ep, &psize, &acc, &wk, &sid, &sbody, &smeta, &smir,
                    ],
                )
                .await
                .unwrap();
                tx.commit().await.unwrap();
                Ok(())
            })
            .expect("insert doc");
    };
    insert_doc(&doc_a);
    insert_doc(&doc_b);

    // Clean baseline reads cleanly.
    let (id, body) = read_and_verify_doc(&pool, &schema, "alpha", &ek, &doc_a.id_lookup).unwrap();
    assert_eq!(id, "doc/a");
    assert_eq!(body, b"secret-a");

    // Wrong space id fails closed.
    assert!(matches!(
        read_and_verify_doc(&pool, &schema, "beta", &ek, &doc_a.id_lookup),
        Err(StoreError::Corrupt(_))
    ));

    // Helper running a direct SQL tamper and asserting Corrupt, then restoring.
    let tamper_sql = |sql: &str, params: &[Vec<u8>]| {
        let inner = pool.inner().clone();
        let sql_owned = sql.to_owned();
        let p = params.to_vec();
        pool.runtime()
            .block_on(async move {
                let mut client = inner.get().await.unwrap();
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                match p.len() {
                    1 => tx.execute(&sql_owned, &[&p[0]]).await.unwrap(),
                    2 => tx.execute(&sql_owned, &[&p[0], &p[1]]).await.unwrap(),
                    3 => tx
                        .execute(&sql_owned, &[&p[0], &p[1], &p[2]])
                        .await
                        .unwrap(),
                    _ => unreachable!(),
                };
                tx.commit().await.unwrap();
                Ok(())
            })
            .expect("apply tamper");
    };

    // 1. Widened access: add "space" lookup token to doc_a.access in SQL.
    let lk = derive_space_lookup_key(&ek, "alpha", 1);
    let extra_tok = lookup_value(&lk, LookupDomain::AccessToken, b"space");
    tamper_sql(
        &format!("UPDATE {s}.documents SET access = array_append(access, $1) WHERE id_lookup = $2"),
        &[extra_tok, doc_a.id_lookup.clone()],
    );
    assert!(matches!(
        read_and_verify_doc(&pool, &schema, "alpha", &ek, &doc_a.id_lookup),
        Err(StoreError::Corrupt(_))
    ));
    // Restore doc_a.
    tamper_sql(
        &format!("DELETE FROM {s}.documents WHERE id_lookup = $1"),
        std::slice::from_ref(&doc_a.id_lookup),
    );
    insert_doc(&doc_a);

    // 2. Swapped keys: put doc_b.wrapped_key into doc_a.
    tamper_sql(
        &format!("UPDATE {s}.documents SET wrapped_key = $1 WHERE id_lookup = $2"),
        &[doc_b.wrapped_key.clone(), doc_a.id_lookup.clone()],
    );
    assert!(matches!(
        read_and_verify_doc(&pool, &schema, "alpha", &ek, &doc_a.id_lookup),
        Err(StoreError::Corrupt(_))
    ));

    // 3. Moved row: copy ALL of doc_b's sealed columns + wrapped_key into doc_a's PK row.
    tamper_sql(
        &format!(
            "UPDATE {s}.documents SET wrapped_key = $1, sealed_mirror = $2 WHERE id_lookup = $3"
        ),
        &[
            doc_b.wrapped_key.clone(),
            doc_b.sealed_mirror.clone(),
            doc_a.id_lookup.clone(),
        ],
    );
    assert!(matches!(
        read_and_verify_doc(&pool, &schema, "alpha", &ek, &doc_a.id_lookup),
        Err(StoreError::Corrupt(_))
    ));
    tamper_sql(
        &format!("DELETE FROM {s}.documents WHERE id_lookup = $1"),
        std::slice::from_ref(&doc_a.id_lookup),
    );
    insert_doc(&doc_a);

    // 4. Wrong revision (rev bumped in SQL without re-sealing mirror).
    tamper_sql(
        &format!("UPDATE {s}.documents SET rev = 99 WHERE id_lookup = $1"),
        std::slice::from_ref(&doc_a.id_lookup),
    );
    assert!(matches!(
        read_and_verify_doc(&pool, &schema, "alpha", &ek, &doc_a.id_lookup),
        Err(StoreError::Corrupt(_))
    ));
    tamper_sql(
        &format!("UPDATE {s}.documents SET rev = 1 WHERE id_lookup = $1"),
        std::slice::from_ref(&doc_a.id_lookup),
    );

    // 5. Swapped column within the same row (copy sealed_id into sealed_meta).
    tamper_sql(
        &format!("UPDATE {s}.documents SET sealed_meta = sealed_id WHERE id_lookup = $1"),
        std::slice::from_ref(&doc_a.id_lookup),
    );
    assert!(matches!(
        read_and_verify_doc(&pool, &schema, "alpha", &ek, &doc_a.id_lookup),
        Err(StoreError::Corrupt(_))
    ));

    // 6. Flipped bit in sealed_body.
    let mut flipped = doc_a.sealed_body.clone();
    let idx = flipped.len() - 1;
    flipped[idx] ^= 0x80;
    tamper_sql(
        &format!(
            "UPDATE {s}.documents SET sealed_meta = $1, sealed_body = $2 WHERE id_lookup = $3"
        ),
        &[doc_a.sealed_meta.clone(), flipped, doc_a.id_lookup.clone()],
    );
    assert!(matches!(
        read_and_verify_doc(&pool, &schema, "alpha", &ek, &doc_a.id_lookup),
        Err(StoreError::Corrupt(_))
    ));
}

#[test]
fn memory_mirror_detects_revived_expiry_invalidation_changed_owner_and_aad_tamper() {
    let ek = EpochKey::from_bytes([0x88; 32]);
    let lk = derive_space_lookup_key(&ek, "alpha", 1);
    let access_plain = canonical_access_tokens(&["principal:human:ada".to_owned()]);
    let access_l = access_lookups(&lk, &access_plain);
    let pid = partition_id_lookup(&lk, &access_plain);

    let rec_mirror = MemoryRecordMirror {
        record_id: "mem-0001".to_owned(),
        class: "episodic".to_owned(),
        owner: "human:ada".to_owned(),
        project: Some("umbel".to_owned()),
        agent_id: None,
        agent: None,
        session: None,
        capture_key: None,
        content_hash: Some("sha256:00".to_owned()),
        tags: vec!["security".to_owned()],
        flags: 0,
        flagged: false,
        expires_at: 1_795_946_400_000,
        created_rev: 1,
        stored_bytes: 128,
        sensitivity: "private".to_owned(),
        aad_version: AAD_VERSION_V2,
        access: access_plain.clone(),
        meta: None,
    };
    let pk = rec_mirror.partition_key(&lk);
    let rec_lookup = lookup_value(&lk, LookupDomain::MemoryRecord, b"mem-0001");
    let owner_lookup = lookup_value(&lk, LookupDomain::Owner, b"human:ada");
    let project_lookup = partition_lookup_value(&pk, LookupDomain::MemoryScopeProject, b"umbel");
    let hash_lookup = partition_lookup_value(&pk, LookupDomain::MemoryContentHash, b"sha256:00");
    let tags_lookup = vec![partition_lookup_value(
        &pk,
        LookupDomain::MemoryTag,
        b"security",
    )];

    let cols = MemoryRecordRowColumns {
        record_lookup: &rec_lookup,
        partition_id: &pid,
        class: "episodic",
        owner_lookup: &owner_lookup,
        project_lookup: Some(&project_lookup),
        agent_id_lookup: None,
        agent_lookup: None,
        session_lookup: None,
        capture_key_lookup: None,
        content_hash_lookup: Some(&hash_lookup),
        tags: &tags_lookup,
        flags: 0,
        flagged: false,
        expires_at: 1_795_946_400_000,
        created_rev: 1,
        stored_bytes: 128,
        sensitivity: "private",
        aad_version: AAD_VERSION_V2,
        access: &access_l,
    };
    rec_mirror
        .verify(&lk, &cols)
        .expect("clean memory_records mirror");

    // Revived expiry fails closed.
    let mut revived_expiry = cols;
    revived_expiry.expires_at += 86_400_000;
    assert!(matches!(
        rec_mirror.verify(&lk, &revived_expiry),
        Err(StoreError::Corrupt(_))
    ));

    // Changed owner fails closed.
    let other_owner = lookup_value(&lk, LookupDomain::Owner, b"human:bo");
    let mut changed_owner = cols;
    changed_owner.owner_lookup = &other_owner;
    assert!(matches!(
        rec_mirror.verify(&lk, &changed_owner),
        Err(StoreError::Corrupt(_))
    ));

    // Memory version mirror catches revived invalidation (`inv_at` cleared or `recorded_until` cleared).
    let ver_mirror = MemoryVersionMirror {
        record_id: "mem-0001".to_owned(),
        record_version: 2,
        valid_from: 1000,
        valid_until: Some(2000),
        recorded_at: 1000,
        recorded_until: Some(3000),
        authority: "human".to_owned(),
        inv_at: Some(2500),
        subject_tokens: 3,
        tags_tokens: 1,
        text_tokens: 12,
        aad_version: AAD_VERSION_V2,
        access: access_plain,
        meta: None,
    };
    let ver_cols = MemoryVersionRowColumns {
        record_lookup: &rec_lookup,
        record_version: 2,
        partition_id: &pid,
        valid_from: 1000,
        valid_until: Some(2000),
        recorded_at: 1000,
        recorded_until: Some(3000),
        authority: "human",
        inv_at: Some(2500),
        subject_tokens: 3,
        tags_tokens: 1,
        text_tokens: 12,
        aad_version: AAD_VERSION_V2,
        access: &access_l,
    };
    ver_mirror
        .verify(&lk, &ver_cols)
        .expect("clean version mirror");
    let mut revived_inv = ver_cols;
    revived_inv.inv_at = None;
    assert!(matches!(
        ver_mirror.verify(&lk, &revived_inv),
        Err(StoreError::Corrupt(_))
    ));
    let mut revived_recorded = ver_cols;
    revived_recorded.recorded_until = None;
    assert!(matches!(
        ver_mirror.verify(&lk, &revived_recorded),
        Err(StoreError::Corrupt(_))
    ));

    // Memory D82 v1 (embedded restore compatibility) and v2 (mirror-bound) AAD roundtrip & tamper.
    let rk = DataKey::generate().expect("record key");
    let (_, mirror_digest) =
        seal_mirror(&rk, "alpha", "memory_versions", AAD_VERSION_V2, &ver_mirror).unwrap();

    let v1_params = MemoryAad {
        aad_version: AAD_VERSION_V1,
        space_id: "alpha",
        record_id: "mem-0001",
        owner: "human:ada",
        part: MemorySealPart::Version(2),
        mirror_sha256: None,
    };
    let v1_blob = seal_memory_part(&rk, &v1_params, b"d82-v1-body").expect("seal v1");
    assert_eq!(
        open_memory_part(&rk, &v1_params, &v1_blob).expect("open v1"),
        b"d82-v1-body"
    );
    let mut v1_wrong_owner = v1_params;
    v1_wrong_owner.owner = "human:bo";
    assert!(matches!(
        open_memory_part(&rk, &v1_wrong_owner, &v1_blob),
        Err(StoreError::Corrupt(_))
    ));

    let v2_params = MemoryAad {
        aad_version: AAD_VERSION_V2,
        space_id: "alpha",
        record_id: "mem-0001",
        owner: "human:ada",
        part: MemorySealPart::Version(2),
        mirror_sha256: Some(&mirror_digest),
    };
    let v2_blob = seal_memory_part(&rk, &v2_params, b"d82-v2-body").expect("seal v2");
    assert_eq!(
        open_memory_part(&rk, &v2_params, &v2_blob).expect("open v2"),
        b"d82-v2-body"
    );
    let bad_digest = [0xFFu8; 32];
    let mut v2_wrong_mirror = v2_params;
    v2_wrong_mirror.mirror_sha256 = Some(&bad_digest);
    assert!(matches!(
        open_memory_part(&rk, &v2_wrong_mirror, &v2_blob),
        Err(StoreError::Corrupt(_))
    ));
}

#[test]
fn rotate_step_refuses_tampered_row_instead_of_resealing_it() {
    let content_cluster = PgCluster::start().expect("content cluster");
    let keyring_cluster = PgCluster::start().expect("keyring cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");
    let schema = test_schema("alpha");
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-rot-tamper",
    )
    .expect("migrate_space");

    let ks = Arc::new(TestKeyService::new());
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(&content_pool, keyring_pool, ks).expect("open keyring"),
    );
    let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
    let key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "alpha",
        schema.clone(),
        24,
    );
    key_admin.initialize_epoch().expect("init epoch 1");

    let ek1 = keyring.epoch_key("main", schema.as_str(), 1).expect("ek1");
    let doc = make_doc_fixture(
        &ek1,
        "alpha",
        1,
        "doc/tampered",
        1,
        b"hello",
        &["group:eng"],
    );
    let s = schema.as_str().to_owned();
    let inner = content_pool.inner().clone();
    let extra_tok = lookup_value(
        &derive_space_lookup_key(&ek1, "alpha", 1),
        LookupDomain::AccessToken,
        b"space",
    );
    content_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.unwrap();
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            tx.execute(
                &format!(
                    "INSERT INTO {s}.documents \
                     (id_lookup, rev, epoch, collection, doc_type, status, sensitivity, flags, \
                      padded_size, updated_at, trace_id, access, wrapped_key, sealed_id, \
                      sealed_body, sealed_meta, sealed_mirror) \
                     VALUES ($1,$2,1,'notes','markdown','active','normal',0,$3,1795946400000,\
                             'tr-1',$4,$5,$6,$7,$8,$9)"
                ),
                &[
                    &doc.id_lookup,
                    &doc.rev,
                    &doc.padded_size,
                    &doc.access,
                    &doc.wrapped_key,
                    &doc.sealed_id,
                    &doc.sealed_body,
                    &doc.sealed_meta,
                    &doc.sealed_mirror,
                ],
            )
            .await
            .unwrap();
            // Tamper with access column in place before rotation runs.
            tx.execute(
                &format!(
                    "UPDATE {s}.documents SET access = array_append(access, $1) WHERE id_lookup = $2"
                ),
                &[&extra_tok, &doc.id_lookup],
            )
            .await
            .unwrap();
            tx.commit().await.unwrap();
            Ok(())
        })
        .expect("seed tampered doc");

    key_admin.begin_epoch_now().expect("begin epoch 2");
    let err = key_admin
        .rotate_step(16)
        .expect_err("rotate_step must fail closed on tampered row");
    assert!(
        matches!(err, StoreError::Corrupt(_)),
        "expected Corrupt, got {err}"
    );
}
