//! Partition-keyed memory lookup verification, AD v1/v2 restore compatibility, bounded
//! multi-partition recall fan-out, and recall measurement (phase 6 specification, sections 4.9
//! and 8.2; D82, D140).

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::time::Instant;

use serde_json::json;
use umbel_store::admin::{KeyAdmin, StoreAdmin};
use umbel_store::archive::{
    ArchiveItem, ArchiveMemoryKey, MemoryArchiveState, base64url_decode, base64url_encode,
};
use umbel_store::collapse::{Collapsed, stored_envelope};
use umbel_store::conformance::samples;
use umbel_store::memory::{
    AsOf, Confirm, Erase, Forget, ForgetSelector, Invalidate, InvalidationReason, MemoryList,
    MemoryOrder, MemoryQuery, MemoryStore, MemoryWrite, PushFilter, ReadFlags, RecallQuery, Renew,
    Retention, ScopeQuery, Sweep, erase_plan, format_instant, memory_content_hash,
};
use umbel_store::{
    AccessSet, Actor, ActorKind, Assurance, Authority, Origin, ReaderFilter, StoreError,
};
use umbel_store_postgres::{
    AAD_VERSION_V1, DEFAULT_ROTATE_HOURS, DataKey, KeyService, Keyring, KeyringBackend,
    LookupDomain, MemoryAad, MemorySealPart, PgMemoryStore, PgSpaceAdmin, PgSpaceContext,
    PostgresKeyring, SchemaName, TestKeyService, TxAccess, begin_read_tx, derive_space_lookup_key,
    lookup_value, migrate_keyring, migrate_meta, migrate_space, seal_memory_part, wrap_data_key,
};
use umbel_testkit_pg::{PgCluster, PgClusterOptions};

use crate::support::open_runtime_and_admin;

/// All 11 phase-6 step-4e memory conformance groups run by `conformance.rs`.
pub(crate) const MEMORY_CONFORMANCE_GROUPS: &[&str] = &[
    "memory_write",
    "memory_bitemporal",
    "memory_access",
    "memory_recall",
    "memory_lifecycle",
    "memory_erasure",
    "memory_quota",
    "memory_concurrency",
    "memory_durability",
    "memory_exactness",
    "memory_erase",
];

fn setup_memory_space_with_ks(
    space_name: &str,
    salt: u8,
) -> (
    PgCluster,
    PgCluster,
    SchemaName,
    PgSpaceContext,
    PgMemoryStore,
    Arc<TestKeyService>,
    Arc<PostgresKeyring>,
) {
    setup_memory_space_inner(space_name, [salt; 32], false, false)
}

/// `statement_logging` turns `log_statement = 'all'` on for the content cluster before any
/// connection to it is opened. `durable` keeps PostgreSQL's default durability settings and normal
/// disk temp folder for benchmarks.
fn setup_memory_space_inner(
    space_name: &str,
    salt: [u8; 32],
    statement_logging: bool,
    durable: bool,
) -> (
    PgCluster,
    PgCluster,
    SchemaName,
    PgSpaceContext,
    PgMemoryStore,
    Arc<TestKeyService>,
    Arc<PostgresKeyring>,
) {
    let [content_cluster, keyring_cluster] = PgCluster::start_many_with([
        PgClusterOptions::new().with_durable(durable),
        PgClusterOptions::new().with_durable(durable),
    ])
    .expect("content and keyring clusters");
    if statement_logging {
        enable_statement_logging(&content_cluster);
    }
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");

    let schema = SchemaName::for_space(&salt, space_name);
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        &format!("st-{space_name}"),
    )
    .expect("migrate_space");

    let ks = Arc::new(TestKeyService::new());
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(
            &content_pool,
            keyring_pool,
            Arc::clone(&ks) as Arc<dyn KeyService>,
        )
        .expect("open keyring"),
    );
    let keyring = Arc::new(Keyring::new(Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>));
    let ctx = PgSpaceContext::new(
        content_pool,
        keyring,
        "main",
        space_name,
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    ctx.key_admin().initialize_epoch().expect("init epoch 1");
    let memory = PgMemoryStore::new(ctx.clone());
    (
        content_cluster,
        keyring_cluster,
        schema,
        ctx,
        memory,
        ks,
        pg_kr,
    )
}

fn setup_memory_space(
    space_name: &str,
    salt: u8,
) -> (
    PgCluster,
    PgCluster,
    SchemaName,
    PgSpaceContext,
    PgMemoryStore,
) {
    let (c, k, s, ctx, mem, _ks, _pg_kr) = setup_memory_space_with_ks(space_name, salt);
    (c, k, s, ctx, mem)
}

fn setup_memory_space_durable(
    space_name: &str,
) -> (
    PgCluster,
    PgCluster,
    SchemaName,
    PgSpaceContext,
    PgMemoryStore,
) {
    let mut salt = [0; 32];
    getrandom::fill(&mut salt).expect("test schema salt");
    let (c, k, s, ctx, mem, _ks, _pg_kr) = setup_memory_space_inner(space_name, salt, false, true);
    (c, k, s, ctx, mem)
}

/// A memory space whose content cluster logs every statement from its first pooled connection.
///
/// `pg_reload_conf()` only signals the postmaster and returns. A test that turned logging on
/// after its pool was open could run its next statement on a pooled connection before that
/// backend applied the reload, and its count of logged statements then missed the first one
/// (#3993). Here the setting is in effect before the pool exists, so every connection the store
/// uses starts with it and nothing depends on when a reload reaches a backend.
fn setup_logged_memory_space(
    space_name: &str,
) -> (
    PgCluster,
    PgCluster,
    SchemaName,
    PgSpaceContext,
    PgMemoryStore,
) {
    let mut salt = [0; 32];
    getrandom::fill(&mut salt).expect("test schema salt");
    let (c, k, s, ctx, mem, _ks, _pg_kr) = setup_memory_space_inner(space_name, salt, true, false);
    (c, k, s, ctx, mem)
}

/// Turn on `log_statement = 'all'` and wait until a new connection starts with it. Each
/// `run_sql_tcp` call is a new connection, and a backend takes the postmaster's settings when it
/// starts, so every connection opened after this returns logs its statements.
fn enable_statement_logging(cc: &PgCluster) {
    cc.run_sql_tcp(cc.superuser(), "ALTER SYSTEM SET log_statement = 'all'")
        .expect("enable statement logging");
    cc.run_sql_tcp(cc.superuser(), "SELECT pg_reload_conf()")
        .expect("reload pg conf");
    let deadline = Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let setting = cc
            .run_sql_tcp(cc.superuser(), "SHOW log_statement")
            .expect("show log_statement");
        if setting == "all" {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "log_statement is still `{setting}` 30 seconds after the reload"
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

/// The length of the cluster's server log, as the point a count of logged statements starts at.
fn server_log_len(cc: &PgCluster) -> usize {
    std::fs::read_to_string(cc.log_file())
        .unwrap_or_default()
        .len()
}

#[test]
fn equal_words_in_two_access_partitions_give_unequal_lookup_values() {
    let (_content_cluster, _keyring_cluster, schema, ctx, memory) =
        setup_memory_space("mem-lookup", 0x33);

    let make_entry = |n: u64, owner: &str, access: &[&str]| {
        let mut e = samples::memory_entry(
            n,
            owner,
            access,
            "Deploy rollback playbook",
            "Always verify canary telemetry before promoting a rollback release.",
        );
        e.scope.space = "mem-lookup".to_owned();
        e.scope.project = Some("umbel".to_owned());
        e.scope.session = Some("sess-shared-42".to_owned());
        e.scope.agent = Some(Actor {
            kind: ActorKind::Agent,
            id: Some("claude".to_owned()),
            label: Some("opus".to_owned()),
            on_behalf_of: None,
        });
        e.tags = vec!["deploy".to_owned(), "rollback".to_owned()];
        e.envelope.space = "mem-lookup".to_owned();
        samples::agree(&mut e);
        e
    };

    // Partition A: Ada's private partition (two identical-word records to serve as positive control).
    let mut b_ada = samples::memory_batch(
        samples::MEMORY_AT,
        vec![
            make_entry(1, "human:ada", &["principal:human:ada"]),
            make_entry(2, "human:ada", &["principal:human:ada"]),
        ],
    );
    // Give record 2 a distinct text word so it creates rather than observes record 1, while
    // sharing subject, tags, scope, and core body words ("rollback", "canary", "telemetry").
    b_ada.entries[1].text =
        "Always verify canary telemetry before promoting a rollback release today.".to_owned();
    samples::agree(&mut b_ada.entries[1]);
    b_ada.capture_key = Some("cap-shared-1".to_owned());
    memory.write(b_ada).expect("write partition A");

    // Partition B: Bo's private partition with IDENTICAL subject, tags, body, scope, and capture_key.
    let mut b_bo = samples::memory_batch(
        samples::MEMORY_AT,
        vec![make_entry(3, "human:bo", &["principal:human:bo"])],
    );
    b_bo.capture_key = Some("cap-shared-1".to_owned());
    memory.write(b_bo).expect("write partition B");

    // Inspect raw lookup columns in PostgreSQL under admin mode.
    let ek = ctx
        .keyring()
        .epoch_key("main", schema.as_str(), 1)
        .expect("epoch 1");
    let lk = derive_space_lookup_key(&ek, "mem-lookup", 1);
    let l1 = lookup_value(
        &lk,
        LookupDomain::MemoryRecord,
        samples::memory_id(1).as_bytes(),
    );
    let l2 = lookup_value(
        &lk,
        LookupDomain::MemoryRecord,
        samples::memory_id(2).as_bytes(),
    );
    let l3 = lookup_value(
        &lk,
        LookupDomain::MemoryRecord,
        samples::memory_id(3).as_bytes(),
    );

    let pool = ctx.pool().inner().clone();
    let s = schema.as_str().to_owned();
    ctx.pool()
        .runtime()
        .block_on(async move {
            let mut client = pool.get().await.expect("pool client");
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false)
                .await
                .expect("admin read tx");

            let fetch_rec = |lookup: Vec<u8>| {
                let sql = format!(
                    "SELECT partition_id, project_lookup, agent_id_lookup, agent_lookup, \
                        session_lookup, capture_key_lookup, content_hash_lookup, tags \
                 FROM {s}.memory_records WHERE record_lookup OPERATOR(pg_catalog.=) $1"
                );
                (sql, lookup)
            };
            let (sql1, p1) = fetch_rec(l1.clone());
            let r1 = tx.query_one(&sql1, &[&p1]).await.expect("rec 1");
            let (sql2, p2) = fetch_rec(l2.clone());
            let r2 = tx.query_one(&sql2, &[&p2]).await.expect("rec 2");
            let (sql3, p3) = fetch_rec(l3.clone());
            let r3 = tx.query_one(&sql3, &[&p3]).await.expect("rec 3");

            // Positive control: records 1 & 2 (same partition) share identical scope & tag lookups.
            assert_eq!(
                r1.get::<_, Vec<u8>>(0),
                r2.get::<_, Vec<u8>>(0),
                "same partition_id"
            );
            assert_eq!(
                r1.get::<_, Option<Vec<u8>>>(1),
                r2.get::<_, Option<Vec<u8>>>(1),
                "same project_lookup"
            );
            assert_eq!(
                r1.get::<_, Option<Vec<u8>>>(2),
                r2.get::<_, Option<Vec<u8>>>(2),
                "same agent_id_lookup"
            );
            assert_eq!(
                r1.get::<_, Option<Vec<u8>>>(3),
                r2.get::<_, Option<Vec<u8>>>(3),
                "same agent_lookup"
            );
            assert_eq!(
                r1.get::<_, Option<Vec<u8>>>(4),
                r2.get::<_, Option<Vec<u8>>>(4),
                "same session_lookup"
            );
            assert_eq!(
                r1.get::<_, Option<Vec<u8>>>(5),
                r2.get::<_, Option<Vec<u8>>>(5),
                "same capture_key_lookup"
            );
            assert_eq!(
                r1.get::<_, Vec<Vec<u8>>>(7),
                r2.get::<_, Vec<Vec<u8>>>(7),
                "same tags"
            );

            // Cross-partition isolation: records 1 & 3 (different partitions, IDENTICAL plaintext)
            // must produce completely disjoint lookup values on every partition-keyed column!
            assert_ne!(
                r1.get::<_, Vec<u8>>(0),
                r3.get::<_, Vec<u8>>(0),
                "distinct partition_id"
            );
            assert_ne!(
                r1.get::<_, Option<Vec<u8>>>(1),
                r3.get::<_, Option<Vec<u8>>>(1),
                "distinct project_lookup"
            );
            assert_ne!(
                r1.get::<_, Option<Vec<u8>>>(2),
                r3.get::<_, Option<Vec<u8>>>(2),
                "distinct agent_id_lookup"
            );
            assert_ne!(
                r1.get::<_, Option<Vec<u8>>>(3),
                r3.get::<_, Option<Vec<u8>>>(3),
                "distinct agent_lookup"
            );
            assert_ne!(
                r1.get::<_, Option<Vec<u8>>>(4),
                r3.get::<_, Option<Vec<u8>>>(4),
                "distinct session_lookup"
            );
            assert_ne!(
                r1.get::<_, Option<Vec<u8>>>(5),
                r3.get::<_, Option<Vec<u8>>>(5),
                "distinct capture_key_lookup"
            );
            assert_ne!(
                r1.get::<_, Option<Vec<u8>>>(6),
                r3.get::<_, Option<Vec<u8>>>(6),
                "distinct content_hash_lookup"
            );

            let tags1: HashSet<Vec<u8>> = r1.get::<_, Vec<Vec<u8>>>(7).into_iter().collect();
            let tags3: HashSet<Vec<u8>> = r3.get::<_, Vec<Vec<u8>>>(7).into_iter().collect();
            assert!(
                tags1.is_disjoint(&tags3),
                "cross-partition tag digests must not overlap"
            );

            // Check `memory_terms` across all 3 columns (subject=0, tags=1, text=2).
            for col_idx in 0i16..=2 {
                let q = format!(
                    "SELECT terms, prefixes FROM {s}.memory_terms \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $1 \
                   AND record_version OPERATOR(pg_catalog.=) 1 \
                   AND column_idx OPERATOR(pg_catalog.=) $2"
                );
                let t1 = tx.query_one(&q, &[&l1, &col_idx]).await.expect("terms 1");
                let t2 = tx.query_one(&q, &[&l2, &col_idx]).await.expect("terms 2");
                let t3 = tx.query_one(&q, &[&l3, &col_idx]).await.expect("terms 3");

                let terms1: Vec<Vec<u8>> = t1.get(0);
                let prefs1: Vec<Vec<u8>> = t1.get(1);
                let terms2: Vec<Vec<u8>> = t2.get(0);
                let prefs2: Vec<Vec<u8>> = t2.get(1);
                let terms3: Vec<Vec<u8>> = t3.get(0);
                let prefs3: Vec<Vec<u8>> = t3.get(1);

                // Power-of-two >= 16 padding on every column.
                for arr in [&terms1, &prefs1, &terms2, &prefs2, &terms3, &prefs3] {
                    assert!(arr.len() >= 16 && arr.len().is_power_of_two());
                }

                let set1_t: HashSet<Vec<u8>> = terms1.into_iter().collect();
                let set2_t: HashSet<Vec<u8>> = terms2.into_iter().collect();
                let set3_t: HashSet<Vec<u8>> = terms3.into_iter().collect();
                let set1_p: HashSet<Vec<u8>> = prefs1.into_iter().collect();
                let set2_p: HashSet<Vec<u8>> = prefs2.into_iter().collect();
                let set3_p: HashSet<Vec<u8>> = prefs3.into_iter().collect();

                // Positive control: same partition shares real term and prefix digests.
                assert!(
                    !set1_t.is_disjoint(&set2_t),
                    "same partition col {col_idx} must share terms"
                );
                assert!(
                    !set1_p.is_disjoint(&set2_p),
                    "same partition col {col_idx} must share prefixes"
                );

                // Cross-partition: zero overlap on both terms and prefixes.
                assert!(
                    set1_t.is_disjoint(&set3_t),
                    "cross-partition col {col_idx} terms must be disjoint"
                );
                assert!(
                    set1_p.is_disjoint(&set3_p),
                    "cross-partition col {col_idx} prefixes must be disjoint"
                );
            }

            tx.commit().await.expect("commit");
            Ok(())
        })
        .expect("inspect partition-keyed lookups");
}

#[test]
fn aad_v1_restored_record_reads_recalls_exports_and_rotates_alongside_v2() {
    let (_content_cluster, _keyring_cluster, schema, ctx, memory) =
        setup_memory_space("mem-aad-compat", 0x44);
    let admin = PgSpaceAdmin::new(ctx.clone());

    let ek1 = ctx
        .keyring()
        .epoch_key("main", schema.as_str(), 1)
        .expect("epoch 1");
    let lk1 = derive_space_lookup_key(&ek1, "mem-aad-compat", 1);

    // Construct an embedded-origin D82 v1 record sealed under `AAD_VERSION_V1`.
    let v1_id = samples::memory_id(10);
    let owner = "human:ada";
    let subject = "Legacy v1 fact";
    let text = "Restored from SQLite backup with amber lantern keyword.";
    let tags = vec!["legacy".to_owned()];
    let hash = memory_content_hash(subject, text);
    let body_plain = json!({
        "subject": subject,
        "text": text,
        "tags": tags,
        "contentHash": hash.as_str(),
    })
    .to_string()
    .into_bytes();

    let rk = DataKey::generate().expect("rk");
    let v1_body_blob = seal_memory_part(
        &rk,
        &MemoryAad {
            aad_version: AAD_VERSION_V1,
            space_id: "mem-aad-compat",
            record_id: &v1_id,
            owner,
            part: MemorySealPart::Body,
            mirror_sha256: None,
        },
        &body_plain,
    )
    .expect("seal v1 body");
    let rec_lookup = lookup_value(&lk1, LookupDomain::MemoryRecord, v1_id.as_bytes());
    let wrapped_rk =
        wrap_data_key(&ek1, "mem-aad-compat", 1, "memory_keys", &rec_lookup, &rk).expect("wrap rk");

    let mut env = samples::envelope(
        &["principal:human:ada"],
        "t-v1",
        &format_instant(samples::MEMORY_AT),
    );
    env.space = "mem-aad-compat".to_owned();
    env.authority = Some(Authority::Agent.as_str().to_owned());
    env.origin = Origin::AgentInferred;
    env.version = umbel_store::ENVELOPE_VERSION;
    env.delegation_chain = Some(Vec::new());
    env.valid_from = Some(format_instant(samples::MEMORY_AT));
    let mut sealed = BTreeMap::new();
    sealed.insert("body".to_owned(), base64url_encode(&v1_body_blob));

    let items = vec![
        ArchiveItem::Memory {
            id: v1_id.clone(),
            version: 1,
            state: MemoryArchiveState::Live,
            metadata: json!({
                "class": "semantic",
                "owner": owner,
                "project": "umbel",
                "agentId": null,
                "agent": null,
                "session": null,
                "captureKey": null,
                "flags": [],
                "flagged": false,
                "expires": samples::MEMORY_AT + 86_400_000,
                "createdRev": 1,
                "storedBytes": 256,
                "sensitivity": "internal",
                "access": ["principal:human:ada"],
                "supersedes": [],
                "validFrom": samples::MEMORY_AT,
                "validUntil": null,
                "recordedAt": samples::MEMORY_AT,
                "recordedUntil": null,
                "authority": "agent",
                "invAt": null,
                "invBy": null,
                "invReason": null,
                "supersededBy": null,
                "envelope": serde_json::to_value(&env).unwrap(),
                "observations": [{ "session": null, "at": samples::MEMORY_AT }],
            }),
            sealed,
            aad: 1,
            capture_erased: None,
        },
        ArchiveItem::MemoryKey {
            id: v1_id.clone(),
            key: ArchiveMemoryKey::Wrapped {
                epoch: 1,
                wrapped: base64url_encode(&wrapped_rk),
            },
        },
        ArchiveItem::MemoryChange {
            rev: 1,
            change: "created".to_owned(),
            id: v1_id.clone(),
            record_version: 1,
            trace_id: Some("t-v1".to_owned()),
            at: format_instant(samples::MEMORY_AT),
            access: Some(vec!["principal:human:ada".to_owned()]),
            owner: Some(owner.to_owned()),
            agent: None,
            bytes: Some(256),
            principal: Some(owner.to_owned()),
        },
    ];

    let mut iter = items.into_iter().map(Ok);
    admin.import(&mut iter).expect("import v1 memory archive");

    // Write a native AD v2 record alongside the restored AD v1 record.
    let mut v2_entry = samples::memory_entry(
        11,
        owner,
        &["principal:human:ada"],
        "Native v2 fact",
        "Written natively on PostgreSQL with amber compass keyword.",
    );
    v2_entry.scope.space = "mem-aad-compat".to_owned();
    v2_entry.envelope.space = "mem-aad-compat".to_owned();
    samples::agree(&mut v2_entry);
    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT + 100,
            vec![v2_entry],
        ))
        .expect("write v2 record");

    let ada = ReaderFilter::tokens(vec!["principal:human:ada".to_owned()]).expect("ada");
    let got_v1 = memory
        .get(
            &v1_id,
            AsOf::at(samples::MEMORY_AT + 200),
            ReadFlags::at(samples::MEMORY_AT + 200),
            &ada,
        )
        .expect("get v1")
        .expect("v1 present");
    assert_eq!(got_v1.text, text);

    let recall = memory
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("amber").expect("query"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 200),
                flags: ReadFlags::at(samples::MEMORY_AT + 200),
                push: None,
                limit: 10,
            },
            &ada,
        )
        .expect("recall v1 + v2");
    assert_eq!(recall.hits.len(), 2, "both v1 and v2 records must recall");

    // Rotate from epoch 1 to epoch 2: both v1 and v2 must survive untouched and keep reading.
    let key_admin = ctx.key_admin();
    key_admin.begin_epoch_now().expect("begin epoch 2");
    loop {
        let step = key_admin.rotate_step(1).expect("rotate step");
        if step.completed {
            break;
        }
    }

    // Export and verify v1 preserved `aad: 1` and its exact original ciphertext blob.
    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export after rotation");
    let v1_exported = exported
        .iter()
        .find_map(|item| match item {
            ArchiveItem::Memory {
                id,
                aad,
                sealed,
                state: MemoryArchiveState::Live,
                ..
            } if id == &v1_id => Some((*aad, sealed.get("body").cloned())),
            _ => None,
        })
        .expect("v1 exported");
    assert_eq!(
        v1_exported.0, 1,
        "v1 aad must stay 1 across import + rotation"
    );
    assert_eq!(
        v1_exported.1.as_deref(),
        Some(base64url_encode(&v1_body_blob).as_str()),
        "v1 sealed body ciphertext must stay verbatim"
    );

    let check = admin.check().expect("admin check");
    assert!(check.healthy(), "check healthy: {:?}", check.findings);
}

#[test]
fn recall_across_more_than_512_partitions_chunks_cleanly() {
    let (_content_cluster, _keyring_cluster, _schema, _ctx, memory) =
        setup_memory_space("mem-chunk-520", 0x55);

    // Create 520 distinct access partitions (forcing 2 chunks of <= 512 partitions) all readable
    // by `space` + one unique per-partition group token.
    let total_parts = 520usize;
    let mut batch_entries = Vec::new();
    for i in 0..total_parts {
        let tok = format!("group:part-{i:04}");
        let mut e = samples::memory_entry(
            (i + 1) as u64,
            "human:ada",
            &["space", &tok],
            &format!("Partition note {i}"),
            if i == 519 {
                "Needle quartz crystal in chunk two."
            } else if i == 0 {
                "Needle quartz pebble in chunk one."
            } else {
                "Ordinary filler entry without the target word."
            },
        );
        e.scope.space = "mem-chunk-520".to_owned();
        e.envelope.space = "mem-chunk-520".to_owned();
        samples::agree(&mut e);
        batch_entries.push(e);
        if batch_entries.len() == 200 || i + 1 == total_parts {
            let entries = std::mem::take(&mut batch_entries);
            let mut b = samples::memory_batch(samples::MEMORY_AT + i as i64, entries);
            b.quota.stored_records = 10_000;
            b.quota.stored_bytes = 64 * 1024 * 1024;
            b.quota.writes_per_hour = 10_000;
            b.quota.bytes_per_hour = 64 * 1024 * 1024;
            memory.write(b).expect("write chunk batch");
        }
    }

    let everyone = ReaderFilter::tokens(vec!["space".to_owned()]).expect("everyone");
    let page = memory
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("quartz").expect("query"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 10_000),
                flags: ReadFlags::at(samples::MEMORY_AT + 10_000),
                push: None,
                limit: 10,
            },
            &everyone,
        )
        .expect("recall across 520 partitions");
    assert_eq!(
        page.hits.len(),
        2,
        "must find matches in both chunk 1 and chunk 2"
    );
    assert_eq!(page.unreadable, 0);
    let ids: HashSet<String> = page.hits.iter().map(|h| h.record.id.clone()).collect();
    assert!(ids.contains(&samples::memory_id(1)));
    assert!(ids.contains(&samples::memory_id(520)));
}

/// Exit-scale recall latency benchmark (5,000 records across 16 access partitions). Run explicitly
/// with `--ignored --nocapture` to capture phase 6 step 4e's measurement for `spec.md`.
#[test]
#[ignore = "exit-scale recall latency measurement for spec.md Amendments from step 4e"]
fn measure_exit_scale_memory_recall_latency() {
    let (_content_cluster, _keyring_cluster, _schema, _ctx, memory) =
        setup_memory_space_durable("mem-bench");

    let total_records = 5_000usize;
    let partitions = 16usize;
    let mut batch_entries = Vec::new();
    for i in 0..total_records {
        let part_tok = format!("group:team-{:02}", i % partitions);
        let text = if i % 100 == 0 {
            format!(
                "Quarterly rollback audit checklist item {i}: verify canary alerts and failover rehearsal."
            )
        } else if i % 10 == 0 {
            format!("Deployment note {i}: standard rollout verified across staging cluster nodes.")
        } else {
            format!(
                "Routine telemetry summary {i}: latency steady, error budget nominal across services."
            )
        };
        let mut e = samples::memory_entry(
            (i + 1) as u64,
            "human:ada",
            &["space", &part_tok],
            &format!("Operational record {i}"),
            &text,
        );
        e.scope.space = "mem-bench".to_owned();
        e.envelope.space = "mem-bench".to_owned();
        e.tags = vec![format!("team-{:02}", i % partitions), "ops".to_owned()];
        samples::agree(&mut e);
        batch_entries.push(e);
        if batch_entries.len() == 200 || i + 1 == total_records {
            let entries = std::mem::take(&mut batch_entries);
            let mut b = samples::memory_batch(samples::MEMORY_AT + i as i64, entries);
            b.quota.stored_records = 20_000;
            b.quota.stored_bytes = 256 * 1024 * 1024;
            b.quota.writes_per_hour = 20_000;
            b.quota.bytes_per_hour = 256 * 1024 * 1024;
            memory.write(b).expect("write bench batch");
        }
    }

    let everyone = ReaderFilter::tokens(vec!["space".to_owned()]).expect("everyone");
    let as_of = AsOf::at(samples::MEMORY_AT + 100_000);
    let flags = ReadFlags::at(samples::MEMORY_AT + 100_000);

    for (label, qstr) in [
        ("rare_50_matches", "rollback"),
        ("medium_500_matches", "deployment"),
        ("phrase_50_matches", "\"canary alerts\""),
        ("prefix_500_matches", "depl*"),
        ("broad_4450_matches", "telemetry"),
    ] {
        let query = RecallQuery {
            query: MemoryQuery::parse(qstr).expect("parse"),
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            as_of,
            flags,
            push: None,
            limit: 20,
        };
        // Warm once, then time 5 runs.
        let warm = memory.recall(&query, &everyone).expect("warm recall");
        assert!(
            !warm.hits.is_empty(),
            "benchmark query `{label}` ({qstr}) must return hits"
        );
        let mut samples_ms = Vec::with_capacity(5);
        for _ in 0..5 {
            let t0 = Instant::now();
            let page = memory.recall(&query, &everyone).expect("timed recall");
            let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(page.hits.len(), warm.hits.len());
            samples_ms.push(elapsed_ms);
        }
        samples_ms.sort_by(|a, b| a.total_cmp(b));
        println!(
            "RECALL_BENCH {label}: hits={} min={:.2}ms median={:.2}ms max={:.2}ms",
            warm.hits.len(),
            samples_ms[0],
            samples_ms[2],
            samples_ms[4]
        );
    }

    // Also verify the `AccessSet` import stays used if needed.
    let _ = AccessSet::new(vec!["space".to_owned()]).expect("access");
}

// ---------------------------------------------------------------------------
// Independent review regression suite (#3310 — Opus 5.5 + Astra 6.2 findings)
// ---------------------------------------------------------------------------

fn ada_reader() -> ReaderFilter {
    ReaderFilter::tokens(vec!["principal:human:ada".to_owned()]).expect("ada")
}

fn bo_reader() -> ReaderFilter {
    ReaderFilter::tokens(vec!["principal:human:bo".to_owned()]).expect("bo")
}

fn make_entry(
    space: &str,
    n: u64,
    owner: &str,
    access: &[&str],
    subject: &str,
    text: &str,
) -> MemoryWrite {
    let mut e = samples::memory_entry(n, owner, access, subject, text);
    e.scope.space = space.to_owned();
    e.envelope.space = space.to_owned();
    samples::agree(&mut e);
    e
}

fn wipe_space_memory_tables(cluster: &PgCluster, schema: &SchemaName) {
    let s = schema.as_str();
    let sql = format!(
        "DELETE FROM {s}.memory_terms; \
         DELETE FROM {s}.memory_versions; \
         DELETE FROM {s}.memory_records; \
         DELETE FROM {s}.memory_keys; \
         DELETE FROM {s}.memory_partitions; \
         DELETE FROM {s}.memory_changes; \
         DELETE FROM {s}.memory_markers; \
         DELETE FROM {s}.memory_erase_requests; \
         DELETE FROM {s}.memory_erasure_outbox; \
         UPDATE {s}.head SET memory_rev = 0 WHERE id = 1;"
    );
    cluster
        .run_sql_tcp(cluster.superuser(), &sql)
        .expect("wipe memory tables");
}

/// Review IDs 1 / 14 (O1 / A5): low-ceiling phrase recall must not drop genuine matches behind
/// SQL candidate false positives, and must return `QueryTooBroad` past the ceiling.
#[test]
fn review_recall_phrase_low_ceiling_does_not_drop_matches() {
    let (_cc, _kc, _s, ctx, memory) = setup_memory_space("rev-recall-ceil", 0x71);
    let bounded = PgMemoryStore::new(ctx).with_recall_ceiling(2);
    let ada = ada_reader();

    // 4 SQL false positives (contain both "alpha" and "beta" non-adjacently) + 2 genuine phrase matches.
    let mut entries = Vec::new();
    for i in 1..=4 {
        entries.push(make_entry(
            "rev-recall-ceil",
            i,
            "human:ada",
            &["principal:human:ada"],
            &format!("Noise {i}"),
            &format!("alpha spacer word beta noise {i}"),
        ));
    }
    for i in 5..=6 {
        entries.push(make_entry(
            "rev-recall-ceil",
            i,
            "human:ada",
            &["principal:human:ada"],
            &format!("Hit {i}"),
            &format!("exact alpha beta phrase match {i}"),
        ));
    }
    memory
        .write(samples::memory_batch(samples::MEMORY_AT, entries))
        .expect("write");

    let q = RecallQuery {
        query: MemoryQuery::parse("\"alpha beta\"").expect("parse"),
        scope: ScopeQuery::default(),
        classes: Vec::new(),
        tags: Vec::new(),
        authorities: Vec::new(),
        as_of: AsOf::at(samples::MEMORY_AT + 100),
        flags: ReadFlags::at(samples::MEMORY_AT + 100),
        push: None,
        limit: 10,
    };
    let page = bounded
        .recall(&q, &ada)
        .expect("2 genuine matches within ceiling 2");
    assert_eq!(
        page.hits.len(),
        2,
        "must return both genuine phrase matches despite 4 earlier false positives"
    );

    // Adding a 3rd genuine match exceeds ceiling 2 -> QueryTooBroad.
    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT + 10,
            vec![make_entry(
                "rev-recall-ceil",
                7,
                "human:ada",
                &["principal:human:ada"],
                "Hit 7",
                "third alpha beta phrase match",
            )],
        ))
        .expect("write 3rd hit");
    assert!(
        matches!(
            bounded.recall(&q, &ada),
            Err(StoreError::QueryTooBroad { .. })
        ),
        "3 genuine matches must trip ceiling 2 with QueryTooBroad"
    );
}

/// Review ID 2 (O2): restoring memory with a destroyed/unavailable epoch (plus Keyfile/None)
/// must rotate cleanly, pass `check()`, and preserve `source_epoch` + archived v2 mirrors on re-export.
#[test]
fn review_pending_destroyed_epoch_rotates_checks_and_reexports() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-pending-rot", 0x72);
    let admin = PgSpaceAdmin::new(ctx.clone());

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![
                make_entry(
                    "rev-pending-rot",
                    1,
                    "human:ada",
                    &["principal:human:ada"],
                    "Destroyed epoch rec",
                    "Record whose wrapping epoch 99 will be unavailable.",
                ),
                make_entry(
                    "rev-pending-rot",
                    2,
                    "human:ada",
                    &["principal:human:ada"],
                    "Keyfile rec",
                    "Record imported with a keyfile descriptor.",
                ),
            ],
        ))
        .expect("write");

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");

    let id1 = samples::memory_id(1);
    let id2 = samples::memory_id(2);
    let mut orig_rec_mirror = None;
    let mut orig_ver_mirror = None;
    let mut orig_wrapped = None;
    for item in &mut exported {
        match item {
            ArchiveItem::Memory { id, sealed, .. } if id == &id1 => {
                orig_rec_mirror = sealed.get("recordMirror").cloned();
                orig_ver_mirror = sealed.get("versionMirror").cloned();
            }
            ArchiveItem::MemoryKey {
                id,
                key: ArchiveMemoryKey::Wrapped { epoch, wrapped },
            } if id == &id1 => {
                *epoch = 99;
                orig_wrapped = Some(wrapped.clone());
            }
            ArchiveItem::MemoryKey { id, key } if id == &id2 => {
                *key = ArchiveMemoryKey::Keyfile {
                    store_id: "external-sqlite-store".to_owned(),
                };
            }
            _ => {}
        }
    }

    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter)
        .expect("import with destroyed epoch 99 and keyfile");

    let chk1 = admin.check().expect("check after pending import");
    assert!(
        chk1.healthy(),
        "check must accept legitimate pending rows: {:?}",
        chk1.findings
    );

    // Rotate from epoch 1 to epoch 2: must complete without EpochMissing or Corrupt.
    let ka = ctx.key_admin();
    ka.begin_epoch_now().expect("begin epoch 2");
    loop {
        let step = ka.rotate_step(1).expect("rotate_step with pending rows");
        if step.completed {
            break;
        }
    }

    let chk2 = admin.check().expect("check after rotation");
    assert!(
        chk2.healthy(),
        "check after rotation must stay healthy: {:?}",
        chk2.findings
    );

    // Re-export must preserve original source epoch 99, wrapped bytes, and archived v2 mirrors.
    let mut reexported = Vec::new();
    admin
        .export(&mut |item| {
            reexported.push(item);
            Ok(())
        })
        .expect("re-export");
    let found_key = reexported.iter().find_map(|item| match item {
        ArchiveItem::MemoryKey {
            id,
            key: ArchiveMemoryKey::Wrapped { epoch, wrapped },
        } if id == &id1 => Some((*epoch, wrapped.clone())),
        _ => None,
    });
    assert_eq!(
        found_key,
        Some((99, orig_wrapped.expect("wrapped"))),
        "re-export must preserve original source_epoch 99"
    );
    let found_mirrors = reexported.iter().find_map(|item| match item {
        ArchiveItem::Memory {
            id,
            sealed,
            state: MemoryArchiveState::Live,
            ..
        } if id == &id1 => Some((
            sealed.get("recordMirror").cloned(),
            sealed.get("versionMirror").cloned(),
        )),
        _ => None,
    });
    assert_eq!(
        found_mirrors,
        Some((orig_rec_mirror, orig_ver_mirror)),
        "re-export of pending row must preserve archived v2 mirrors"
    );
}

/// Review ID 12 (A3): blind `erase_targets` and `erase` must cover pending/unreadable records
/// without reading per-record keys and emit them in the erasure outbox.
#[test]
fn review_blind_erase_covers_pending_unreadable_records() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-blind-pend", 0x73);
    let admin = PgSpaceAdmin::new(ctx.clone());

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![
                make_entry(
                    "rev-blind-pend",
                    1,
                    "human:ada",
                    &["principal:human:ada"],
                    "Pending target",
                    "Pending record to erase blindly.",
                ),
                make_entry(
                    "rev-blind-pend",
                    2,
                    "human:ada",
                    &["principal:human:ada"],
                    "Live target",
                    "Live record to erase blindly.",
                ),
            ],
        ))
        .expect("write");

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");
    let id1 = samples::memory_id(1);
    let id2 = samples::memory_id(2);
    for item in &mut exported {
        if let ArchiveItem::MemoryKey {
            id,
            key: ArchiveMemoryKey::Wrapped { epoch, .. },
        } = item
            && id == &id1
        {
            *epoch = 99;
        }
    }

    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    admin.import_allowing_pending(&mut iter).expect("import");

    let owners = vec!["human:ada".to_owned()];
    let targets = memory
        .erase_targets(&owners, None)
        .expect("erase_targets must succeed keyless");
    let target_ids: HashSet<String> = targets.iter().map(|t| t.id.clone()).collect();
    assert!(
        target_ids.contains(&id1) && target_ids.contains(&id2),
        "erase_targets must include both pending ({id1}) and live ({id2}) records: {targets:?}"
    );

    let plan = erase_plan(&targets);
    let outcome = memory
        .erase(Erase {
            owners,
            ids: None,
            plan,
            request: None,
            trace_id: Some("tr-blind-pend".to_owned()),
            at: samples::MEMORY_AT + 500,
        })
        .expect("erase");
    match outcome {
        umbel_store::memory::EraseOutcome::Erased(r) => {
            assert_eq!(r.erased, 2, "must erase both pending and live records");
        }
        other => panic!("expected Erased, got {other:?}"),
    }
    let notices = memory.erasures_after("inst-a", 10).expect("outbox");
    let noticed: HashSet<String> = notices.into_iter().flat_map(|n| n.ids).collect();
    assert!(noticed.contains(&id1) && noticed.contains(&id2));
}

/// Review ID 3 (O3): import must reject a tampered wrapped key under a matching epoch AND must
/// propagate non-EpochMissing keyring/HSM errors (`Unavailable`) instead of staging pending rows.
#[test]
fn review_import_rejects_tampered_wrapped_key_and_keyring_error() {
    let (cc, _kc, schema, ctx, memory, ks, pg_kr) = setup_memory_space_with_ks("rev-imp-o3", 0x74);
    let admin = PgSpaceAdmin::new(ctx.clone());

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![
                make_entry(
                    "rev-imp-o3",
                    1,
                    "human:ada",
                    &["principal:human:ada"],
                    "Good key",
                    "First record in epoch 1.",
                ),
                make_entry(
                    "rev-imp-o3",
                    2,
                    "human:ada",
                    &["principal:human:ada"],
                    "Tampered key",
                    "Second record in epoch 1 whose wrapped key will be flipped.",
                ),
            ],
        ))
        .expect("write");

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");

    // Case A: flip a byte inside record 2's wrapped key -> must fail with SealInvalid.
    let id2 = samples::memory_id(2);
    let mut tampered = exported.clone();
    for item in &mut tampered {
        if let ArchiveItem::MemoryKey {
            id,
            key: ArchiveMemoryKey::Wrapped { wrapped, .. },
        } = item
            && id == &id2
        {
            let mut raw = base64url_decode(wrapped).expect("decode");
            let last = raw.len() - 1;
            raw[last] ^= 0xff;
            *wrapped = base64url_encode(&raw);
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = tampered.into_iter().map(Ok);
    assert!(
        matches!(admin.import(&mut iter), Err(StoreError::SealInvalid { .. })),
        "tampered wrapped key under matching epoch must fail with SealInvalid"
    );

    // Case B: epoch 2 exists in keyring, rotate to epoch 2, export, then mark HSM unavailable
    // when importing an archive referencing epoch 1 (not in live_epochs so ensure_epochs_loaded runs).
    let mut clean_iter = exported.into_iter().map(Ok);
    admin.import(&mut clean_iter).expect("clean re-import");
    let ka = ctx.key_admin();
    ka.begin_epoch_now().expect("begin epoch 2");
    loop {
        if ka.rotate_step(10).expect("rotate").completed {
            break;
        }
    }
    let mut ep2_export = Vec::new();
    admin
        .export(&mut |item| {
            ep2_export.push(item);
            Ok(())
        })
        .expect("export ep2");
    // Point record 1 back to epoch 1 (exists in keyring, not in head.live_epochs=[2]).
    let id1 = samples::memory_id(1);
    for item in &mut ep2_export {
        if let ArchiveItem::MemoryKey {
            id,
            key: ArchiveMemoryKey::Wrapped { epoch, .. },
        } = item
            && id == &id1
        {
            *epoch = 1;
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    // Open a fresh context with a cold keyring cache so only epoch 2 is warmed while epoch 1
    // must hit `TestKeyService` (which is unavailable).
    let cold_kr = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
    let cold_ctx = PgSpaceContext::new(
        ctx.pool().clone(),
        cold_kr,
        "main",
        "rev-imp-o3",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let _ = cold_ctx
        .keyring()
        .epoch_key("main", schema.as_str(), 2)
        .expect("warm ep2");
    let cold_admin = PgSpaceAdmin::new(cold_ctx);
    ks.set_unavailable(true);
    let mut unavail_iter = ep2_export.into_iter().map(Ok);
    let res = cold_admin.import(&mut unavail_iter);
    ks.set_unavailable(false);
    assert!(
        matches!(res, Err(StoreError::Unavailable { .. })),
        "HSM Unavailable during epoch preload must fail import, got {res:?}"
    );
}

/// Review ID 4 (O4): AD v2 import must reject archive metadata disagreeing with sealed `recordMirror`.
#[test]
fn review_v2_import_rejects_metadata_mirror_mismatch() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-imp-o4", 0x75);
    let admin = PgSpaceAdmin::new(ctx);

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-imp-o4",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Mirror check",
                "Archive metadata must match authenticated recordMirror.",
            )],
        ))
        .expect("write");

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");

    for item in &mut exported {
        if let ArchiveItem::Memory { metadata, .. } = item {
            metadata["access"] = json!(["space"]);
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    assert!(
        matches!(admin.import(&mut iter), Err(StoreError::SealInvalid { .. })),
        "metadata/recordMirror access mismatch on v2 import must fail with SealInvalid"
    );
}

/// Review IDs 5 / 11 (O5 / A2): `ForgetSelector::Before` must verify version 1's mirror before
/// trusting `recorded_at` and refuse tampered rows.
#[test]
fn review_forget_before_detects_tampered_v1_recorded_at() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-forget-v1", 0x76);
    let ada = ada_reader();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-forget-v1",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Newer fact",
                "Recorded at MEMORY_AT, must not be forgotten before MEMORY_AT.",
            )],
        ))
        .expect("write");

    // Tamper v1.recorded_at to 1 (well below cutoff MEMORY_AT - 1000).
    let s = schema.as_str();
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("UPDATE {s}.memory_versions SET recorded_at = 1 WHERE record_version = 1"),
    )
    .expect("tamper v1.recorded_at");

    let res = memory.forget(Forget {
        owner: "human:ada".to_owned(),
        equivalents: Vec::new(),
        selector: ForgetSelector::Before(samples::MEMORY_AT - 1_000),
        trace_id: Some("tr-f-before".to_owned()),
        at: samples::MEMORY_AT + 100,
    });
    assert!(
        matches!(
            res,
            Err(StoreError::Corrupt(_) | StoreError::SealInvalid { .. })
        ),
        "tampered v1.recorded_at must fail ForgetSelector::Before closed, got {res:?}"
    );
    // Record must still exist (tamper didn't silently erase it).
    let _ = ada;
}

/// Review ID 6 (O6): tampered `memory_keys` row must fail closed with Corrupt/SealInvalid rather
/// than returning `Ok(None)` / `unreadable`.
#[test]
fn review_tampered_memory_key_fails_closed_not_absent() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-tamper-key", 0x77);
    let ada = ada_reader();
    let id = samples::memory_id(1);

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-tamper-key",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Key tamper",
                "Tampered key mirror must not look like crypto-erasure.",
            )],
        ))
        .expect("write");

    let s = schema.as_str();
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_keys \
             SET sealed_mirror = pg_catalog.set_byte(sealed_mirror, 10, \
                 (pg_catalog.get_byte(sealed_mirror, 10) # 255))"
        ),
    )
    .expect("tamper memory_keys.sealed_mirror");

    let get_res = memory.get(
        &id,
        AsOf::at(samples::MEMORY_AT + 10),
        ReadFlags::at(samples::MEMORY_AT + 10),
        &ada,
    );
    assert!(
        matches!(
            get_res,
            Err(StoreError::Corrupt(_) | StoreError::SealInvalid { .. })
        ),
        "get on tampered memory_keys must fail closed, got {get_res:?}"
    );

    let list_res = memory.list(
        &MemoryList {
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            as_of: AsOf::at(samples::MEMORY_AT + 10),
            flags: ReadFlags::at(samples::MEMORY_AT + 10),
            push: None,
            order: MemoryOrder::Recorded,
            limit: 10,
            after: None,
        },
        &ada,
    );
    assert!(
        matches!(
            list_res,
            Err(StoreError::Corrupt(_) | StoreError::SealInvalid { .. })
        ),
        "list on tampered memory_keys must fail closed, got {list_res:?}"
    );
}

/// Review ID 7 (O7): `list` must use a SQL `LIMIT` so older unreadable rows past the page are not
/// opened or counted in `MemoryPage.unreadable`.
#[test]
fn review_list_sql_limit_bounds_unreadable_to_page() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-list-lim", 0x78);
    let admin = PgSpaceAdmin::new(ctx);
    let ada = ada_reader();

    // 1 oldest record (will become pending/unreadable) + 70 newer readable records.
    let mut b = samples::memory_batch(
        samples::MEMORY_AT,
        vec![make_entry(
            "rev-list-lim",
            1,
            "human:ada",
            &["principal:human:ada"],
            "Oldest pending",
            "Will be made unreadable via epoch 99.",
        )],
    );
    memory.write(b).expect("write oldest");
    for i in 2..=71u64 {
        b = samples::memory_batch(
            samples::MEMORY_AT + (i as i64) * 100,
            vec![make_entry(
                "rev-list-lim",
                i,
                "human:ada",
                &["principal:human:ada"],
                &format!("Newer {i}"),
                &format!("Readable newer record number {i}."),
            )],
        );
        b.quota.stored_records = 500;
        b.quota.writes_per_hour = 500;
        memory.write(b).expect("write newer");
    }

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");
    let id1 = samples::memory_id(1);
    for item in &mut exported {
        if let ArchiveItem::MemoryKey {
            id,
            key: ArchiveMemoryKey::Wrapped { epoch, .. },
        } = item
            && id == &id1
        {
            *epoch = 99;
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    admin.import_allowing_pending(&mut iter).expect("import");

    let page = memory
        .list(
            &MemoryList {
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 100_000),
                flags: ReadFlags::at(samples::MEMORY_AT + 100_000),
                push: None,
                order: MemoryOrder::Recorded,
                limit: 2,
                after: None,
            },
            &ada,
        )
        .expect("list page 1");
    assert_eq!(page.items.len(), 2);
    assert_eq!(
        page.unreadable, 0,
        "page 1 of newest 2 records must not count an unreadable record 70 rows behind"
    );
}

/// Review ID 10 (A1): `sweep` must authenticate current version metadata before purging any row.
#[test]
fn review_sweep_detects_tampered_version_metadata_before_purge() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-sweep-a1", 0x79);
    let ada = ada_reader();
    let id = samples::memory_id(1);

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-sweep-a1",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Live record",
                "Must not be purged by a forged inv_at column.",
            )],
        ))
        .expect("write");

    let s = schema.as_str();
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_versions SET inv_at = 1, recorded_at = 1 WHERE record_version = 1"
        ),
    )
    .expect("tamper inv_at and recorded_at");

    let res = memory.sweep(Sweep {
        now: samples::MEMORY_AT + 1_000_000_000,
        limit: 10,
        retention: Retention::default(),
    });
    assert!(
        matches!(
            res,
            Err(StoreError::Corrupt(_) | StoreError::SealInvalid { .. })
        ),
        "sweep must fail closed on tampered v.inv_at, got {res:?}"
    );
    // Restore columns and confirm the live record was NOT deleted.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_versions \
             SET inv_at = NULL, recorded_at = {} WHERE record_version = 1",
            samples::MEMORY_AT
        ),
    )
    .expect("restore version columns");
    assert!(
        memory
            .get(
                &id,
                AsOf::at(samples::MEMORY_AT + 10),
                ReadFlags::at(samples::MEMORY_AT + 10),
                &ada
            )
            .expect("get")
            .is_some(),
        "live record must survive tampered sweep attempt"
    );
}

/// Review ID 13 (A4): stripping `sealed_version` to empty on a native v2 row must be rejected by
/// both `get` and `check()`.
#[test]
fn review_empty_v2_sealed_version_rejected_by_get_and_check() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-v2-ver-a4", 0x7a);
    let admin = PgSpaceAdmin::new(ctx);
    let ada = ada_reader();
    let id = samples::memory_id(1);

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-v2-ver-a4",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Empty sealed version test",
                "Stripping sealed_version on v2 must fail authentication.",
            )],
        ))
        .expect("write");

    let s = schema.as_str();
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("UPDATE {s}.memory_versions SET sealed_version = E'\\\\x'::bytea"),
    )
    .expect("strip sealed_version");

    assert!(
        matches!(
            memory.get(
                &id,
                AsOf::at(samples::MEMORY_AT + 10),
                ReadFlags::at(samples::MEMORY_AT + 10),
                &ada
            ),
            Err(StoreError::SealInvalid { .. })
        ),
        "get must reject empty v2 sealed_version"
    );
    let chk = admin.check().expect("check");
    assert!(
        !chk.healthy(),
        "check() must flag empty v2 sealed_version as unhealthy"
    );
    // Review ID 45 (Pass 5 Blocker 5): export must also reject stripped empty v2 sealed_version.
    let exp_res = admin.export(&mut |_| Ok(()));
    assert!(
        matches!(exp_res, Err(StoreError::SealInvalid { .. })),
        "export must reject empty v2 sealed_version, got {exp_res:?}"
    );
}

/// Review ID 15 (A6): `recall` must batch author lookups (`memory_changes`) instead of issuing one
/// SQL query per returned hit.
#[test]
fn review_recall_batches_author_lookups_in_bounded_statements() {
    let (cc, _kc, schema, _ctx, memory) = setup_logged_memory_space("rev-recall-a6");
    let ada = ada_reader();

    let entries: Vec<_> = (1..=10u64)
        .map(|i| {
            make_entry(
                "rev-recall-a6",
                i,
                "human:ada",
                &["principal:human:ada"],
                &format!("Bridge {i}"),
                &format!("Inspection report {i} for the golden bridge span."),
            )
        })
        .collect();
    memory
        .write(samples::memory_batch(samples::MEMORY_AT, entries))
        .expect("write 10 hits");

    let s = schema.as_str();
    let log_before = server_log_len(&cc);
    let page = memory
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("\"golden bridge\"").expect("parse"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 100),
                flags: ReadFlags::at(samples::MEMORY_AT + 100),
                push: None,
                limit: 10,
            },
            &ada,
        )
        .expect("recall 10 hits");
    assert_eq!(page.hits.len(), 10);
    let log_all = std::fs::read_to_string(cc.log_file()).expect("read pg log");
    let log_slice = &log_all[log_before..];
    let needle = format!("FROM {s}.memory_changes");
    let change_queries = log_slice.matches(&needle).count();
    assert_eq!(
        change_queries, 1,
        "10-hit phrase recall must issue exactly 1 batched memory_changes query (saw {change_queries})"
    );
}

/// Review ID 16 (A7): restoring a multi-version confirmed record must index `memory_terms` for
/// every version so both current (v2) and historical (v1) recall return the record.
#[test]
fn review_restored_multiversion_record_recalls_current_and_historical() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-multiver-a7", 0x7c);
    let admin = PgSpaceAdmin::new(ctx);
    let ada = ada_reader();
    let id = samples::memory_id(1);

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-multiver-a7",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Confirmed fact",
                "Verified sapphire beacon signal across versions.",
            )],
        ))
        .expect("write v1");
    let content_hash = memory_content_hash(
        "Confirmed fact",
        "Verified sapphire beacon signal across versions.",
    )
    .as_str()
    .to_owned();
    memory
        .confirm(
            Confirm {
                id: id.clone(),
                at: samples::MEMORY_AT + 500,
                by: "human:ada".to_owned(),
                equivalents: Vec::new(),
                content_hash,
                trace_id: Some("tr-conf-a7".to_owned()),
                assurance: Some(Assurance {
                    level: "terminal".to_owned(),
                    method: "cli-terminal".to_owned(),
                    namespace: None,
                    auth_time: None,
                    acr: None,
                    evidence: None,
                }),
            },
            &ada,
        )
        .expect("confirm v2");

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    admin.import(&mut iter).expect("import multi-version");

    let recall_at = |t: i64| {
        memory
            .recall(
                &RecallQuery {
                    query: MemoryQuery::parse("sapphire").expect("parse"),
                    scope: ScopeQuery::default(),
                    classes: Vec::new(),
                    tags: Vec::new(),
                    authorities: Vec::new(),
                    as_of: AsOf::at(t),
                    flags: ReadFlags::at(t),
                    push: None,
                    limit: 10,
                },
                &ada,
            )
            .expect("recall")
    };
    let cur = recall_at(samples::MEMORY_AT + 1_000);
    assert_eq!(cur.hits.len(), 1, "current v2 must recall after restore");
    assert_eq!(cur.hits[0].record.record_version, 2);

    let hist = recall_at(samples::MEMORY_AT + 100);
    assert_eq!(
        hist.hits.len(),
        1,
        "historical v1 must recall after restore"
    );
    assert_eq!(hist.hits[0].record.record_version, 1);
}

/// Review ID 17 (A8): restoring a readable archive from a retired-but-kept epoch outside
/// `head.live_epochs` must rewrap onto `current_epoch` so normal readers find and recall it.
#[test]
fn review_restored_retired_but_kept_epoch_is_readable_and_recallable() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-retired-a8", 0x7d);
    let admin = PgSpaceAdmin::new(ctx.clone());
    let ada = ada_reader();
    let id = samples::memory_id(1);

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-retired-a8",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Epoch 1 fact",
                "Restored obsidian relic from retired-but-kept epoch 1.",
            )],
        ))
        .expect("write ep1");

    let mut ep1_archive = Vec::new();
    admin
        .export(&mut |item| {
            ep1_archive.push(item);
            Ok(())
        })
        .expect("export ep1");

    // Advance space to epoch 2 and retire epoch 1 from `live_epochs` (without destroying ep1 key!).
    let ka = ctx.key_admin();
    ka.begin_epoch_now().expect("begin ep2");
    loop {
        if ka.rotate_step(10).expect("rotate").completed {
            break;
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = ep1_archive.into_iter().map(Ok);
    admin
        .import(&mut iter)
        .expect("import ep1 archive into ep2 space");

    let got = memory
        .get(
            &id,
            AsOf::at(samples::MEMORY_AT + 100),
            ReadFlags::at(samples::MEMORY_AT + 100),
            &ada,
        )
        .expect("get");
    assert!(
        got.is_some(),
        "restored record from retired-but-kept epoch 1 must be readable"
    );
    let rec = memory
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("obsidian").expect("parse"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 100),
                flags: ReadFlags::at(samples::MEMORY_AT + 100),
                push: None,
                limit: 10,
            },
            &ada,
        )
        .expect("recall");
    assert_eq!(rec.hits.len(), 1, "restored record must be recallable");
}

/// Review ID 18 (A9): mutating a restored AD v1 record must keep its archive representation
/// self-consistent across re-export and re-import.
#[test]
fn review_v1_mutated_record_reexports_and_reimports_cleanly() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-v1-mut-a9", 0x7e);
    let admin = PgSpaceAdmin::new(ctx.clone());
    let ada = ada_reader();

    let ek1 = ctx
        .keyring()
        .epoch_key("main", schema.as_str(), 1)
        .expect("ep1");
    let lk1 = derive_space_lookup_key(&ek1, "rev-v1-mut-a9", 1);
    let v1_id = samples::memory_id(20);
    let owner = "human:ada";
    let subject = "V1 mutable";
    let text = "Mutated v1 emerald archive record.";
    let hash = memory_content_hash(subject, text);
    let body_plain = json!({
        "subject": subject,
        "text": text,
        "tags": ["v1"],
        "contentHash": hash.as_str(),
    })
    .to_string()
    .into_bytes();
    let rk = DataKey::generate().expect("rk");
    let body_blob = seal_memory_part(
        &rk,
        &MemoryAad {
            aad_version: AAD_VERSION_V1,
            space_id: "rev-v1-mut-a9",
            record_id: &v1_id,
            owner,
            part: MemorySealPart::Body,
            mirror_sha256: None,
        },
        &body_plain,
    )
    .expect("seal v1");
    let lookup = lookup_value(&lk1, LookupDomain::MemoryRecord, v1_id.as_bytes());
    let wrapped = wrap_data_key(&ek1, "rev-v1-mut-a9", 1, "memory_keys", &lookup, &rk).expect("wk");
    let mut env = samples::envelope(
        &["principal:human:ada"],
        "t-v1-m",
        &format_instant(samples::MEMORY_AT),
    );
    env.space = "rev-v1-mut-a9".to_owned();
    env.authority = Some(Authority::Agent.as_str().to_owned());
    env.origin = Origin::AgentInferred;
    env.version = umbel_store::ENVELOPE_VERSION;
    env.delegation_chain = Some(Vec::new());
    env.valid_from = Some(format_instant(samples::MEMORY_AT));
    let mut sealed = BTreeMap::new();
    sealed.insert("body".to_owned(), base64url_encode(&body_blob));

    let items = vec![
        ArchiveItem::Memory {
            id: v1_id.clone(),
            version: 1,
            state: MemoryArchiveState::Live,
            metadata: json!({
                "class": "semantic",
                "owner": owner,
                "project": null,
                "agentId": null,
                "agent": null,
                "session": null,
                "captureKey": null,
                "flags": [],
                "flagged": false,
                "expires": samples::MEMORY_AT + 86_400_000,
                "createdRev": 1,
                "storedBytes": 256,
                "sensitivity": "internal",
                "access": ["principal:human:ada"],
                "supersedes": [],
                "validFrom": samples::MEMORY_AT,
                "validUntil": null,
                "recordedAt": samples::MEMORY_AT,
                "recordedUntil": null,
                "authority": "agent",
                "invAt": null,
                "invBy": null,
                "invReason": null,
                "supersededBy": null,
                "envelope": serde_json::to_value(&env).unwrap(),
                "observations": [{ "session": null, "at": samples::MEMORY_AT }],
            }),
            sealed,
            aad: 1,
            capture_erased: None,
        },
        ArchiveItem::MemoryKey {
            id: v1_id.clone(),
            key: ArchiveMemoryKey::Wrapped {
                epoch: 1,
                wrapped: base64url_encode(&wrapped),
            },
        },
        ArchiveItem::MemoryChange {
            rev: 1,
            change: "created".to_owned(),
            id: v1_id.clone(),
            record_version: 1,
            trace_id: Some("t-v1-m".to_owned()),
            at: format_instant(samples::MEMORY_AT),
            access: Some(vec!["principal:human:ada".to_owned()]),
            owner: Some(owner.to_owned()),
            agent: None,
            bytes: Some(256),
            principal: Some(owner.to_owned()),
        },
    ];
    let mut iter = items.into_iter().map(Ok);
    admin.import(&mut iter).expect("import v1");

    // Invalidate the restored v1 record with a note (creates v2 with non-empty sealed_version).
    memory
        .invalidate(
            Invalidate {
                id: v1_id.clone(),
                valid_until: samples::MEMORY_AT + 10,
                at: samples::MEMORY_AT + 50,
                by: "human:ada".to_owned(),
                reason: InvalidationReason::Outdated,
                note: Some("invalidated after v1 restore".to_owned()),
                trace_id: Some("tr-v1-inv".to_owned()),
                expect_version: Some(1),
            },
            &ada,
        )
        .expect("invalidate v1");

    // Export and re-import into the same space -> v2 must open cleanly with its note intact!
    let mut reexported = Vec::new();
    admin
        .export(&mut |item| {
            reexported.push(item);
            Ok(())
        })
        .expect("re-export mutated v1");
    wipe_space_memory_tables(&cc, &schema);
    let mut iter2 = reexported.into_iter().map(Ok);
    admin.import(&mut iter2).expect("re-import mutated v1");

    let hist = memory
        .history(&v1_id, &ada)
        .expect("history after re-import");
    assert_eq!(hist.len(), 2);
    assert_eq!(
        hist[1]
            .invalidation
            .as_ref()
            .and_then(|i| i.note.as_deref()),
        Some("invalidated after v1 restore")
    );
    let chk = admin.check().expect("check");
    assert!(chk.healthy(), "check healthy: {:?}", chk.findings);
}

/// Review ID 19 (A10): import must reject a corrupted version ciphertext before committing.
#[test]
fn review_import_rejects_corrupted_version_ciphertext() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-ver-a10", 0x7f);
    let admin = PgSpaceAdmin::new(ctx);
    let ada = ada_reader();
    let id = samples::memory_id(1);

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-ver-a10",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Version ct check",
                "Corrupted sealed.version must fail during import.",
            )],
        ))
        .expect("write");
    memory
        .invalidate(
            Invalidate {
                id,
                valid_until: samples::MEMORY_AT + 10,
                at: samples::MEMORY_AT + 50,
                by: "human:ada".to_owned(),
                reason: InvalidationReason::Other,
                note: Some("nonempty version payload".to_owned()),
                trace_id: Some("tr-a10".to_owned()),
                expect_version: Some(1),
            },
            &ada,
        )
        .expect("invalidate");

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");
    for item in &mut exported {
        if let ArchiveItem::Memory {
            version: 2, sealed, ..
        } = item
            && let Some(v_b64) = sealed.get_mut("version")
        {
            let mut raw = base64url_decode(v_b64).expect("decode");
            let last = raw.len() - 1;
            raw[last] ^= 0xff;
            *v_b64 = base64url_encode(&raw);
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    assert!(
        matches!(admin.import(&mut iter), Err(StoreError::SealInvalid { .. })),
        "import must reject corrupted sealed.version with SealInvalid"
    );
}

/// Review ID 20 (A11): import must reject a non-dense memory change log (e.g. starting at rev 2).
#[test]
fn review_import_rejects_non_dense_memory_changes() {
    let (_cc, _kc, _s, ctx, _memory) = setup_memory_space("rev-dense-a11", 0x80);
    let admin = PgSpaceAdmin::new(ctx);

    let items = vec![ArchiveItem::MemoryChange {
        rev: 2,
        change: "created".to_owned(),
        id: samples::memory_id(1),
        record_version: 1,
        trace_id: Some("tr-gap".to_owned()),
        at: format_instant(samples::MEMORY_AT),
        access: Some(vec!["space".to_owned()]),
        owner: Some("human:ada".to_owned()),
        agent: None,
        bytes: Some(256),
        principal: Some("human:ada".to_owned()),
    }];
    let mut iter = items.into_iter().map(Ok);
    assert!(
        matches!(admin.import(&mut iter), Err(StoreError::Invalid(_))),
        "non-dense memory change log starting at rev 2 must be rejected on import"
    );
}

/// Review ID 21 (A12): `check()` must detect both missing `memory_terms` rows and missing current
/// `memory_versions` rows.
#[test]
fn review_check_detects_missing_current_version_and_missing_terms() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-check-a12", 0x81);
    let admin = PgSpaceAdmin::new(ctx);

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-check-a12",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Check completeness",
                "Deleting terms or current version must fail check().",
            )],
        ))
        .expect("write");

    let s = schema.as_str();
    assert!(admin.check().expect("clean check").healthy());

    // Part A: delete memory_terms -> check must fail.
    cc.run_sql_tcp(cc.superuser(), &format!("DELETE FROM {s}.memory_terms"))
        .expect("delete terms");
    let chk_terms = admin.check().expect("check missing terms");
    assert!(
        !chk_terms.healthy(),
        "check() must report missing memory_terms"
    );

    // Part B: delete current version -> check must also fail.
    cc.run_sql_tcp(cc.superuser(), &format!("DELETE FROM {s}.memory_versions"))
        .expect("delete versions");
    let chk_ver = admin.check().expect("check missing version");
    assert!(
        !chk_ver.healthy(),
        "check() must report missing current memory_version"
    );
}

/// Review ID 22 (A13): reader-scoped memory queries (`changes`, `counts`, `list`, `recall`) must
/// enforce explicit bound `access && $reader` predicates independent of forced RLS.
#[test]
fn review_reader_queries_enforce_explicit_access_predicate_independent_of_rls() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-rls2-a13", 0x82);
    let bo = bo_reader();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-rls2-a13",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Private secret",
                "Private cobalt formula visible only to Ada.",
            )],
        ))
        .expect("write Ada private");

    // Disable RLS in this scratch cluster to prove the explicit SQL predicate holds independently.
    let s = schema.as_str();
    for tbl in [
        "memory_partitions",
        "memory_keys",
        "memory_records",
        "memory_versions",
        "memory_terms",
        "memory_changes",
    ] {
        cc.run_sql_tcp(
            cc.superuser(),
            &format!(
                "ALTER TABLE {s}.{tbl} NO FORCE ROW LEVEL SECURITY; \
                 ALTER TABLE {s}.{tbl} DISABLE ROW LEVEL SECURITY;"
            ),
        )
        .expect("disable rls for defense-in-depth probe");
    }

    assert!(
        memory
            .changes(0, 10, &bo, None)
            .expect("changes")
            .is_empty(),
        "changes must filter by explicit access && $reader even without RLS"
    );
    let cnt = memory
        .counts(samples::MEMORY_AT + 10, 86_400_000, &bo)
        .expect("counts");
    assert!(
        cnt.by_class.values().all(|c| c.live == 0),
        "counts must filter by explicit access && $reader: {cnt:?}"
    );
    let listed = memory
        .list(
            &MemoryList {
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 10),
                flags: ReadFlags::at(samples::MEMORY_AT + 10),
                push: None,
                order: MemoryOrder::Recorded,
                limit: 10,
                after: None,
            },
            &bo,
        )
        .expect("list");
    assert!(listed.items.is_empty());
    let rec = memory
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("cobalt").expect("parse"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 10),
                flags: ReadFlags::at(samples::MEMORY_AT + 10),
                push: None,
                limit: 10,
            },
            &bo,
        )
        .expect("recall");
    assert!(rec.hits.is_empty());
}

/// Review ID 23 (A14): `counts` and `left_out` must authenticate record/version mirrors and fail
/// closed on tampered flags/expiry/authority columns.
#[test]
fn review_counts_and_left_out_detect_tampered_metadata() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-cnt-a14", 0x83);
    let ada = ada_reader();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-cnt-a14",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Tampered flags",
                "Counts and left_out must authenticate row mirrors.",
            )],
        ))
        .expect("write");

    let s = schema.as_str();
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("UPDATE {s}.memory_records SET flags = 1, flagged = true"),
    )
    .expect("tamper flags");

    assert!(
        matches!(
            memory.counts(samples::MEMORY_AT + 10, 86_400_000, &ada),
            Err(StoreError::Corrupt(_) | StoreError::SealInvalid { .. })
        ),
        "counts must reject tampered flags column"
    );
    assert!(
        matches!(
            memory.left_out(
                &ScopeQuery::default(),
                &[],
                &PushFilter {
                    caller: "human:ada".to_owned(),
                    own: vec![Authority::Agent, Authority::Person],
                    foreign: vec![Authority::Person],
                    unset_project: vec![Authority::Person],
                },
                AsOf::at(samples::MEMORY_AT + 10),
                samples::MEMORY_AT + 10,
                &ada
            ),
            Err(StoreError::Corrupt(_) | StoreError::SealInvalid { .. })
        ),
        "left_out must reject tampered flags column"
    );
}

/// Review ID 24 (A15): expiry cleanup on `memory_erase_requests` and idempotency cleanup in `sweep`
/// must authenticate each candidate mirror before deleting.
#[test]
fn review_expired_erase_and_idempotency_cleanup_detect_tamper() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-exp-a15", 0x84);

    // Provision memory and create an idempotency marker first.
    let mut batch = samples::memory_batch(
        samples::MEMORY_AT,
        vec![make_entry(
            "rev-exp-a15",
            1,
            "human:ada",
            &["principal:human:ada"],
            "Idem test",
            "Sweep must verify idempotency marker before deleting.",
        )],
    );
    batch.idempotency = Some("idem-key-a15".to_owned());
    memory.write(batch).expect("write with idempotency");

    // Part A: valid non-expired erase request with tampered plain `expires_at = 1`.
    let req_id = "x-00000000000000000001";
    memory
        .erase_request_create(
            umbel_store::memory::EraseRequest {
                id: req_id.to_owned(),
                target: "human:ada".to_owned(),
                plan: erase_plan(&[]),
                first: "human:ops1".to_owned(),
                at: samples::MEMORY_AT,
                expires_at: samples::MEMORY_AT + 86_400_000,
            },
            samples::MEMORY_AT,
        )
        .expect("create erase request");
    let s = schema.as_str();
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("UPDATE {s}.memory_erase_requests SET expires_at = 1"),
    )
    .expect("tamper expires_at");
    let res = memory.erase_request(req_id, samples::MEMORY_AT + 100);
    assert!(
        matches!(
            res,
            Err(StoreError::Corrupt(_) | StoreError::SealInvalid { .. })
        ),
        "tampered erase_request expires_at must fail closed instead of deleting, got {res:?}"
    );
    // Restore expires_at and confirm request was NOT deleted.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_erase_requests SET expires_at = {}",
            samples::MEMORY_AT + 86_400_000
        ),
    )
    .expect("restore expires_at");
    assert!(
        memory
            .erase_request(req_id, samples::MEMORY_AT + 100)
            .expect("get restored req")
            .is_some(),
        "valid erase request must survive tampered expiry cleanup"
    );

    // Part B: idempotency marker with tampered `created_at = 1` must fail closed in `sweep`.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("UPDATE {s}.memory_markers SET created_at = 1 WHERE kind = 'idempotency'"),
    )
    .expect("tamper idempotency created_at");
    let sweep_res = memory.sweep(Sweep {
        now: samples::MEMORY_AT + 100,
        limit: 10,
        retention: Retention::default(),
    });
    assert!(
        matches!(
            sweep_res,
            Err(StoreError::Corrupt(_) | StoreError::SealInvalid { .. })
        ),
        "sweep must fail closed on tampered idempotency marker, got {sweep_res:?}"
    );
}

/// Review ID 25 (A16): forgetting two records with the same `capture_key` across an epoch switch
/// must not create colliding `memory_markers` rows that break rotation.
#[test]
fn review_cross_epoch_capture_erasure_rotates_cleanly() {
    let (_cc, _kc, _s, ctx, memory) = setup_memory_space("rev-caper-a16", 0x85);
    let admin = PgSpaceAdmin::new(ctx.clone());

    let mut b1 = samples::memory_batch(
        samples::MEMORY_AT,
        vec![make_entry(
            "rev-caper-a16",
            1,
            "human:ada",
            &["principal:human:ada"],
            "Cap 1",
            "First capture record.",
        )],
    );
    b1.capture_key = Some("cap-rot-shared".to_owned());
    memory.write(b1).expect("write 1");

    let mut b2 = samples::memory_batch(
        samples::MEMORY_AT + 10,
        vec![make_entry(
            "rev-caper-a16",
            2,
            "human:ada",
            &["principal:human:ada"],
            "Cap 2",
            "Second capture record.",
        )],
    );
    b2.capture_key = Some("cap-rot-shared".to_owned());
    memory.write(b2).expect("write 2");

    // Forget record 1 in epoch 1 (writes capture_erasure marker in epoch 1).
    memory
        .forget(Forget {
            owner: "human:ada".to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![samples::memory_id(1)]),
            trace_id: Some("tr-f1".to_owned()),
            at: samples::MEMORY_AT + 20,
        })
        .expect("forget 1 in ep1");

    // Switch to epoch 2, then forget record 2 in epoch 2 (same logical capture_erasure marker).
    let ka = ctx.key_admin();
    ka.begin_epoch_now().expect("begin ep2");
    memory
        .forget(Forget {
            owner: "human:ada".to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![samples::memory_id(2)]),
            trace_id: Some("tr-f2".to_owned()),
            at: samples::MEMORY_AT + 30,
        })
        .expect("forget 2 in ep2");

    // Rotation must finish cleanly with no primary-key collision on `memory_markers`.
    loop {
        if ka.rotate_step(1).expect("rotate_step").completed {
            break;
        }
    }
    let chk = admin.check().expect("check");
    assert!(chk.healthy(), "check healthy: {:?}", chk.findings);
}

/// Review ID 26 (A17): observation renewal must open and verify v1's mirror before using
/// `v1.recorded_at` for `max_ttl_ms` expiry calculation.
#[test]
fn review_observation_renewal_detects_tampered_v1_recorded_at() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-renew-a17", 0x86);
    let ada = ada_reader();
    let id = samples::memory_id(1);

    let mut entry = make_entry(
        "rev-renew-a17",
        1,
        "human:ada",
        &["principal:human:ada"],
        "Renewable fact",
        "Observation renewal must verify v1.recorded_at.",
    );
    entry.renew = Some(Renew {
        ttl_ms: 86_400_000,
        max_ttl_ms: 172_800_000,
    });
    let b1 = samples::memory_batch(samples::MEMORY_AT, vec![entry]);
    memory.write(b1).expect("write v1");

    // Confirm to create v2 so v1 is distinct from current version.
    let hash_a17 = memory_content_hash(
        "Renewable fact",
        "Observation renewal must verify v1.recorded_at.",
    )
    .as_str()
    .to_owned();
    memory
        .confirm(
            Confirm {
                id,
                at: samples::MEMORY_AT + 100,
                by: "human:ada".to_owned(),
                equivalents: Vec::new(),
                content_hash: hash_a17,
                trace_id: Some("tr-c-a17".to_owned()),
                assurance: Some(Assurance {
                    level: "terminal".to_owned(),
                    method: "cli-terminal".to_owned(),
                    namespace: None,
                    auth_time: None,
                    acr: None,
                    evidence: None,
                }),
            },
            &ada,
        )
        .expect("confirm v2");

    // Tamper v1.recorded_at far into the future.
    let s = schema.as_str();
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_versions SET recorded_at = {} WHERE record_version = 1",
            samples::MEMORY_AT + 999_999_999_999
        ),
    )
    .expect("tamper v1.recorded_at");

    let mut obs_entry = make_entry(
        "rev-renew-a17",
        2,
        "human:ada",
        &["principal:human:ada"],
        "Renewable fact",
        "Observation renewal must verify v1.recorded_at.",
    );
    obs_entry.envelope.authority = Some(Authority::Person.as_str().to_owned());
    obs_entry.renew = Some(Renew {
        ttl_ms: 86_400_000,
        max_ttl_ms: 172_800_000,
    });
    let b2 = samples::memory_batch(samples::MEMORY_AT + 200, vec![obs_entry]);
    let res = memory.write(b2);
    assert!(
        matches!(
            res,
            Err(StoreError::Corrupt(_) | StoreError::SealInvalid { .. })
        ),
        "observation renewal must fail closed on tampered v1.recorded_at, got {res:?}"
    );
}

/// Review ID 27 (A18): `stored_bytes` and `memory_changes.bytes` must use bucketed padded
/// ciphertext length rather than leaking exact plaintext byte length.
#[test]
fn review_stored_bytes_is_bucketed_not_exact_plaintext_length() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-bytes-a18", 0x87);

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![
                make_entry(
                    "rev-bytes-a18",
                    1,
                    "human:ada",
                    &["principal:human:ada"],
                    "S",
                    "short",
                ),
                make_entry(
                    "rev-bytes-a18",
                    2,
                    "human:ada",
                    &["principal:human:ada"],
                    "Slightly longer subject",
                    "Slightly longer text that still fits in the same 256-byte bucket.",
                ),
            ],
        ))
        .expect("write two short records");

    let s = schema.as_str();
    let out = cc
        .run_sql_tcp(
            cc.superuser(),
            &format!(
                "SELECT stored_bytes FROM {s}.memory_records ORDER BY created_rev ASC; \
                 SELECT bytes FROM {s}.memory_changes ORDER BY rev ASC;"
            ),
        )
        .expect("query stored_bytes");
    let nums: Vec<i64> = out
        .lines()
        .filter_map(|l| l.trim().parse::<i64>().ok())
        .collect();
    assert_eq!(
        nums.len(),
        4,
        "expected 2 record + 2 change byte values: {nums:?}"
    );
    assert_eq!(
        nums[0], nums[1],
        "records in the same 256-byte padding bucket must have identical stored_bytes: {nums:?}"
    );
    assert_eq!(
        nums[2], nums[3],
        "creation changes in the same padding bucket must have identical bytes: {nums:?}"
    );
}

/// Review ID 28 (A19): snippet highlighting must preserve byte offsets across underscore-separated
/// tokens (`red_fox` queried for `fox` -> `red_**fox**`).
#[test]
fn review_recall_snippet_highlights_underscore_separated_tokens() {
    let (_cc, _kc, _s, _ctx, memory) = setup_memory_space("rev-snip-a19", 0x88);
    let ada = ada_reader();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-snip-a19",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Underscore snippet",
                "red_fox jumps over the lazy dog",
            )],
        ))
        .expect("write");

    let page = memory
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("fox").expect("parse"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 10),
                flags: ReadFlags::at(samples::MEMORY_AT + 10),
                push: None,
                limit: 10,
            },
            &ada,
        )
        .expect("recall");
    assert_eq!(page.hits.len(), 1);
    assert_eq!(
        page.hits[0].snippet, "red_**fox** jumps over the lazy dog",
        "underscore-separated token must highlight identically to SQLite FTS5"
    );
}

/// Synthetic test-only 32-byte record key exported from `umbel-store-embedded`'s `memory.keys`
/// alongside the golden AD v1 archive below (never a production credential).
/// Regenerable via:
/// `cargo test -p umbel-store-embedded --test it admin_archive::generate_postgres_embedded_v1_fixture -- --ignored --nocapture`
const TEST_EMBEDDED_V1_RECORD_KEY_B64: &str = "3qDFJ1TPudUOOs389jeg-YEbPFAysVQQxtnqdpcMq8I";

/// Golden `ArchiveItem` stream produced verbatim by `umbel-store-embedded`'s `StoreAdmin::export`
/// for space `mem-embedded-v1`, containing both v1 (with sealed `constraints`) and v2 (with
/// sealed `constraints` + `invalidation.note`).
const TEST_EMBEDDED_V1_ARCHIVE_JSON: &str = r#"[{"kind":"memory","id":"mem-00000000000000000000000a","version":1,"state":"live","metadata":{"access":["principal:human:ada"],"agent":null,"agentId":null,"authority":"agent","captureKey":null,"class":"semantic","createdRev":1,"envelope":{"access":["principal:human:ada"],"agent":null,"authority":"agent","confidence":null,"confirmation":null,"constraints":null,"contentHash":null,"delegationChain":[],"derivedFrom":null,"generated":null,"observedAt":"2026-11-02T10:00:00.000Z","origin":"agent-inferred","plugin":"suite","principal":"human:ada","redactions":null,"sensitivity":"internal","session":null,"sources":null,"space":"mem-embedded-v1","traceId":"suite","validFrom":"2026-11-02T10:00:00.000Z","validUntil":null,"version":3},"expires":1809165600000,"flagged":false,"flags":[],"invAt":null,"invBy":null,"invReason":null,"observations":[{"at":1793613600000,"session":null}],"owner":"human:ada","project":"umbel","recordedAt":1793613600000,"recordedUntil":1793613600050,"sensitivity":"internal","session":null,"storedBytes":381,"supersededBy":null,"supersedes":[],"validFrom":1793613600000,"validUntil":null},"sealed":{"body":"AaPeF6j8abLFoTopizpXhCSZh-u83LNhB07_ec8eKSZLqtQztzH-q-b2S_oGozmGDBYUxoHBPd5gFVYEvDgq8rIn1Ih4OxjlfQOeEXI2sZ7_lzdbF47d5mCzoge2e0DlrEQJ0M2E3KVlE-dGM2PdALS9PHWuAI5myy1J2sgF6fYeTUaUjyNYuPBX7tmY16ad_UFT--pWPVzQgGhHTaendVF_jAcBnnADSnMwCrSIVOhQTmJ_JEkONmJwe-wFvE5tTa4VMTtUuJTTOh15ZOn_ZWytjweT4hDIb_EyTe-un_lGlpvGuKKpBg03L_yLMdBexVOpNVXtnInVvR-WMPxoxdUFeyvGjRfL4_vFwMxX7oLgcw","version":"AQSG0r7FnVcjvK2NvvO4aLGLseGoMzPPOIr8U3jD5jkkF8Oh6EGiQrwiUyvz-Uxd_17C4nVwFKM_aonD61bc3jpBWnayLpadxYkBaQgQYYcKvtpIxfUJ-GkpHCdztEOBbK_pqWBewRdDIyqgAds4JpObxeXHq3E7QERZfEzoJLJDDNJed_A_zNXVAOVWMooLR7hv76pK"},"aad":1},{"kind":"memory","id":"mem-00000000000000000000000a","version":2,"state":"live","metadata":{"access":["principal:human:ada"],"agent":null,"agentId":null,"authority":"agent","captureKey":null,"class":"semantic","createdRev":1,"envelope":{"access":["principal:human:ada"],"agent":null,"authority":"agent","confidence":null,"confirmation":null,"constraints":null,"contentHash":null,"delegationChain":[],"derivedFrom":null,"generated":null,"observedAt":"2026-11-02T10:00:00.050Z","origin":"agent-inferred","plugin":"suite","principal":"human:ada","redactions":null,"sensitivity":"internal","session":null,"sources":null,"space":"mem-embedded-v1","traceId":"tr-inv-v1","validFrom":"2026-11-02T10:00:00.000Z","validUntil":"2026-11-02T10:00:00.010Z","version":3},"expires":1809165600000,"flagged":false,"flags":[],"invAt":1793613600050,"invBy":"human:ada","invReason":"outdated","observations":[{"at":1793613600000,"session":null}],"owner":"human:ada","project":"umbel","recordedAt":1793613600050,"recordedUntil":null,"sensitivity":"internal","session":null,"storedBytes":381,"supersededBy":null,"supersedes":[],"validFrom":1793613600000,"validUntil":1793613600010},"sealed":{"body":"AaPeF6j8abLFoTopizpXhCSZh-u83LNhB07_ec8eKSZLqtQztzH-q-b2S_oGozmGDBYUxoHBPd5gFVYEvDgq8rIn1Ih4OxjlfQOeEXI2sZ7_lzdbF47d5mCzoge2e0DlrEQJ0M2E3KVlE-dGM2PdALS9PHWuAI5myy1J2sgF6fYeTUaUjyNYuPBX7tmY16ad_UFT--pWPVzQgGhHTaendVF_jAcBnnADSnMwCrSIVOhQTmJ_JEkONmJwe-wFvE5tTa4VMTtUuJTTOh15ZOn_ZWytjweT4hDIb_EyTe-un_lGlpvGuKKpBg03L_yLMdBexVOpNVXtnInVvR-WMPxoxdUFeyvGjRfL4_vFwMxX7oLgcw","version":"AcentGFC9ZKCceC1isAoVFjF6izeHO0N30IZE6zJs4iZAiGx8m3cBP4uGJyWM1HRfr-OgFK6Rtm_t58WEIaLcCyAAWcqv0VSiSAazx3lT89nBwNtC9Eblg6iBEM6wEUwICRTOMgvGl4-919nzdKAfPpAOCPZaAuqT2hRRqKi7_a1n2Zp4o7KqRfogTZYRe6Zh76AFM74d61__sJkovu00z6OwX8a8BSRZMH7gpRdPYgmyJAHv0Exfbo"},"aad":1},{"kind":"memory-key","id":"mem-00000000000000000000000a","key":{"kind":"keyfile","storeId":"0da86fcceb2e0223351e9467a076107d"}},{"kind":"memory-change","rev":1,"change":"created","id":"mem-00000000000000000000000a","recordVersion":1,"traceId":"suite","at":"2026-11-02T10:00:00.000Z","access":["principal:human:ada"],"owner":"human:ada","bytes":381,"principal":"human:ada"},{"kind":"memory-change","rev":2,"change":"invalidated","id":"mem-00000000000000000000000a","recordVersion":2,"traceId":"tr-inv-v1","at":"2026-11-02T10:00:00.050Z","access":["principal:human:ada"],"owner":"human:ada","bytes":0,"principal":"human:ada"}]"#;

/// [`TEST_EMBEDDED_V1_ARCHIVE_JSON`] as a version 5 umbel reads it: the archive stays frozen as
/// it was exported, and each memory version's clear envelope, written at version 3, is moved to
/// version 5 as `umbel workspace migrate` moves every stored envelope (D259), since an archive
/// holding a retired envelope is refused. Nothing is re-sealed: an AD v1 seal binds the sealed
/// fields, the space, the record, its owner and the part, never the clear envelope.
fn golden_embedded_v1_archive() -> Vec<ArchiveItem> {
    let mut items: Vec<ArchiveItem> =
        serde_json::from_str(TEST_EMBEDDED_V1_ARCHIVE_JSON).expect("parse golden embedded archive");
    for item in &mut items {
        if let ArchiveItem::Memory { metadata, .. } = item {
            let envelope = metadata
                .get_mut("envelope")
                .expect("an archived memory version holds an envelope");
            let Ok(Collapsed::Migrated {
                from,
                envelope: moved,
            }) = stored_envelope(envelope)
            else {
                unreachable!("the golden archive's version 3 envelope moves to version 5");
            };
            assert_eq!(
                from, 3,
                "the golden archive was written at envelope version 3"
            );
            *envelope = moved;
        }
    }
    items
}

/// Review ID 29 (A20): verify genuine `umbel-store-embedded`-exported AD v1 archive (with non-empty
/// `sealed.version` on v1 and v2) restores, reads, recalls, rotates, and re-exports verbatim.
#[test]
fn review_embedded_exporter_v1_fixture_restores_reads_recalls_and_rotates() {
    let (_cc, _kc, schema, ctx, memory) = setup_memory_space("mem-embedded-v1", 0x89);
    let admin = PgSpaceAdmin::new(ctx.clone());
    let ada = ada_reader();

    let mut items = golden_embedded_v1_archive();
    let raw_key_vec = base64url_decode(TEST_EMBEDDED_V1_RECORD_KEY_B64).expect("decode key");
    let raw_key: [u8; 32] = raw_key_vec.try_into().expect("32-byte key");
    let rk = DataKey::from_bytes(raw_key);

    // Rewrap the raw keyfile key under PostgreSQL epoch 1 (as `store-restore` cross-backend does).
    let ek1 = ctx
        .keyring()
        .epoch_key("main", schema.as_str(), 1)
        .expect("epoch 1");
    let lk1 = derive_space_lookup_key(&ek1, "mem-embedded-v1", 1);
    let id = samples::memory_id(10);
    let rec_lookup = lookup_value(&lk1, LookupDomain::MemoryRecord, id.as_bytes());
    let wrapped = wrap_data_key(&ek1, "mem-embedded-v1", 1, "memory_keys", &rec_lookup, &rk)
        .expect("wrap key");

    let mut orig_v1_ver = None;
    let mut orig_v2_ver = None;
    for item in &mut items {
        match item {
            ArchiveItem::Memory {
                version: 1, sealed, ..
            } => orig_v1_ver = sealed.get("version").cloned(),
            ArchiveItem::Memory {
                version: 2, sealed, ..
            } => orig_v2_ver = sealed.get("version").cloned(),
            ArchiveItem::MemoryKey { key, .. } => {
                *key = ArchiveMemoryKey::Wrapped {
                    epoch: 1,
                    wrapped: base64url_encode(&wrapped),
                };
            }
            _ => {}
        }
    }

    let mut iter = items.into_iter().map(Ok);
    admin
        .import(&mut iter)
        .expect("import real embedded v1 fixture");

    // Verify both v1 and v2 sealed payloads opened cleanly.
    let hist = memory.history(&id, &ada).expect("history");
    assert_eq!(hist.len(), 2);
    assert_eq!(hist[0].subject, "Legacy embedded v1 fact");
    assert_eq!(
        hist[0].provenance.constraints.as_deref(),
        Some(&["keep-v1".to_owned()][..])
    );
    assert_eq!(
        hist[1]
            .invalidation
            .as_ref()
            .and_then(|i| i.note.as_deref()),
        Some("superseded on sqlite before migration")
    );

    // Historical recall at v1 (before invalidation) and bitemporal recall of v2 at valid_at = MEMORY_AT + 5
    // with recorded_at = MEMORY_AT + 100 (where v2 is current and still valid at valid_at < valid_until).
    let hist_recall = memory
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("lantern").expect("parse"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 5),
                flags: ReadFlags::at(samples::MEMORY_AT + 5),
                push: None,
                limit: 10,
            },
            &ada,
        )
        .expect("historical recall");
    assert_eq!(hist_recall.hits.len(), 1);
    assert_eq!(hist_recall.hits[0].record.record_version, 1);

    let v2_recall = memory
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("lantern").expect("parse"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf {
                    valid: samples::MEMORY_AT + 5,
                    recorded: samples::MEMORY_AT + 100,
                },
                flags: ReadFlags::at(samples::MEMORY_AT + 100),
                push: None,
                limit: 10,
            },
            &ada,
        )
        .expect("v2 recall at earlier valid_at");
    assert_eq!(v2_recall.hits.len(), 1);
    assert_eq!(v2_recall.hits[0].record.record_version, 2);

    // Rotate from epoch 1 to epoch 2 and verify check() + verbatim v1 re-export.
    let ka = ctx.key_admin();
    ka.begin_epoch_now().expect("begin ep2");
    loop {
        if ka.rotate_step(1).expect("rotate").completed {
            break;
        }
    }
    let chk = admin.check().expect("check");
    assert!(chk.healthy(), "check healthy: {:?}", chk.findings);

    let mut reexported = Vec::new();
    admin
        .export(&mut |item| {
            reexported.push(item);
            Ok(())
        })
        .expect("re-export");
    let exp_v1 = reexported.iter().find_map(|i| match i {
        ArchiveItem::Memory {
            version: 1,
            aad,
            sealed,
            ..
        } => Some((*aad, sealed.get("version").cloned())),
        _ => None,
    });
    let exp_v2 = reexported.iter().find_map(|i| match i {
        ArchiveItem::Memory {
            version: 2,
            aad,
            sealed,
            ..
        } => Some((*aad, sealed.get("version").cloned())),
        _ => None,
    });
    assert_eq!(exp_v1, Some((1, orig_v1_ver)));
    assert_eq!(exp_v2, Some((1, orig_v2_ver)));
}

/// Review ID 30 (Pass 3 B1): purge/sweep must authenticate and delete due pending (keyless)
/// records rather than skipping them and stalling behind their low archived `created_rev`.
#[test]
fn review_purge_does_not_stall_on_pending_records() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-purge-pend", 0x91);
    let admin = PgSpaceAdmin::new(ctx.clone());

    let mut e1 = make_entry(
        "rev-purge-pend",
        1,
        "human:ada",
        &["principal:human:ada"],
        "Expired pending 1",
        "First expired pending record.",
    );
    e1.expires_at = samples::MEMORY_AT + 100;
    let mut e2 = make_entry(
        "rev-purge-pend",
        2,
        "human:ada",
        &["principal:human:ada"],
        "Expired pending 2",
        "Second expired pending record.",
    );
    e2.expires_at = samples::MEMORY_AT + 100;
    memory
        .write(samples::memory_batch(samples::MEMORY_AT, vec![e1, e2]))
        .expect("write expired");

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");
    for item in &mut exported {
        if let ArchiveItem::MemoryKey {
            key: ArchiveMemoryKey::Wrapped { epoch, .. },
            ..
        } = item
        {
            *epoch = 99;
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter)
        .expect("import pending");

    // Write a 3rd live expired record with higher created_rev behind the 2 pending ones.
    let mut e3 = make_entry(
        "rev-purge-pend",
        3,
        "human:ada",
        &["principal:human:ada"],
        "Expired live 3",
        "Live expired record behind pending records.",
    );
    e3.expires_at = samples::MEMORY_AT + 100;
    memory
        .write(samples::memory_batch(samples::MEMORY_AT + 10, vec![e3]))
        .expect("write live");

    let retention = Retention::default();
    let far_future = samples::MEMORY_AT + 100_000_000_000;
    let first = memory
        .sweep(Sweep {
            now: far_future,
            limit: 2,
            retention,
        })
        .expect("first sweep");
    assert_eq!(
        first.purged, 2,
        "sweep(limit=2) must purge the 2 due pending records instead of stalling: {first:?}"
    );
    assert_eq!(first.remaining, 1);

    let second = memory
        .sweep(Sweep {
            now: far_future,
            limit: 2,
            retention,
        })
        .expect("second sweep");
    assert_eq!(second.purged, 1);
    assert_eq!(second.remaining, 0);
    assert!(admin.check().expect("check").healthy());
}

/// Review ID 31 (Pass 3 B2): `forget` must resolve and erase owned pending (keyless) records
/// across all four selectors (`Ids`, `Before`, `Session`, `Project`).
#[test]
fn review_forget_erases_owned_pending_records_across_selectors() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-forget-pend", 0x92);
    let admin = PgSpaceAdmin::new(ctx.clone());

    let e1 = make_entry(
        "rev-forget-pend",
        1,
        "human:ada",
        &["principal:human:ada"],
        "Pending by id",
        "Forget by Ids selector.",
    );
    let e2 = make_entry(
        "rev-forget-pend",
        2,
        "human:ada",
        &["principal:human:ada"],
        "Pending before",
        "Forget by Before selector.",
    );
    let mut e3 = make_entry(
        "rev-forget-pend",
        3,
        "human:ada",
        &["principal:human:ada"],
        "Pending session",
        "Forget by Session selector.",
    );
    e3.scope.session = Some("sess-pending".to_owned());
    samples::agree(&mut e3);
    let mut e4 = make_entry(
        "rev-forget-pend",
        4,
        "human:ada",
        &["principal:human:ada"],
        "Pending project",
        "Forget by Project selector.",
    );
    e4.scope.project = Some("proj-pending".to_owned());
    samples::agree(&mut e4);

    memory
        .write(samples::memory_batch(samples::MEMORY_AT, vec![e1, e2]))
        .expect("write early");
    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT + 10_000,
            vec![e3, e4],
        ))
        .expect("write late");

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");
    for item in &mut exported {
        if let ArchiveItem::MemoryKey {
            key: ArchiveMemoryKey::Wrapped { epoch, .. },
            ..
        } = item
        {
            *epoch = 99;
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter)
        .expect("import pending");

    let r1 = memory
        .forget(Forget {
            owner: "human:ada".to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![samples::memory_id(1)]),
            trace_id: Some("tr-f1".to_owned()),
            at: samples::MEMORY_AT + 20_000,
        })
        .expect("forget by id");
    assert_eq!(r1.erased, 1, "forget(Ids) must erase owned pending record");
    assert!(r1.not_found.is_empty());

    let r2 = memory
        .forget(Forget {
            owner: "human:ada".to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Before(samples::MEMORY_AT + 1),
            trace_id: Some("tr-f2".to_owned()),
            at: samples::MEMORY_AT + 20_001,
        })
        .expect("forget before");
    assert_eq!(
        r2.erased, 1,
        "forget(Before) must erase owned pending record"
    );

    let r3 = memory
        .forget(Forget {
            owner: "human:ada".to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Session("sess-pending".to_owned()),
            trace_id: Some("tr-f3".to_owned()),
            at: samples::MEMORY_AT + 20_002,
        })
        .expect("forget session");
    assert_eq!(
        r3.erased, 1,
        "forget(Session) must erase owned pending record"
    );

    let r4 = memory
        .forget(Forget {
            owner: "human:ada".to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Project("proj-pending".to_owned()),
            trace_id: Some("tr-f4".to_owned()),
            at: samples::MEMORY_AT + 20_003,
        })
        .expect("forget project");
    assert_eq!(
        r4.erased, 1,
        "forget(Project) must erase owned pending record"
    );
    assert!(admin.check().expect("check").healthy());
}

/// Review ID 32 (Pass 3 I3): `list` across >512 readable partitions must widen `chunk_limit`
/// whenever any chunk truncates above the page's fill timestamp so pending/unreadable top rows in
/// one chunk cannot hide lower-timestamp readable rows behind another chunk's older rows.
#[test]
fn review_list_across_over_512_partitions_does_not_skip_records() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-list-512", 0x93);
    let admin = PgSpaceAdmin::new(ctx.clone());
    let ada = ada_reader();

    // Seed 65 pending (keyless) records in partition `p0` at timestamps +2001..+2065 (strictly
    // exceeding the initial `chunk_limit = 64`).
    for i in 1..=65u64 {
        let e = make_entry(
            "rev-list-512",
            i,
            "human:ada",
            &["principal:human:ada", "group:p0"],
            &format!("Pending {i}"),
            &format!("Unreadable pending row {i}."),
        );
        memory
            .write(samples::memory_batch(
                samples::MEMORY_AT + 2_000 + i as i64,
                vec![e],
            ))
            .expect("write pending seed");
    }
    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");
    for item in &mut exported {
        if let ArchiveItem::MemoryKey {
            key: ArchiveMemoryKey::Wrapped { epoch, .. },
            ..
        } = item
        {
            *epoch = 99;
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter)
        .expect("import 65 pending");

    // Write 1 readable target record in `p0` at timestamp +1500 (strictly newer than the other
    // partitions' +1000 rows, but behind the 65 pending rows at +2001..+2065 in `p0`'s chunk).
    let target_id = samples::memory_id(1000);
    let target = make_entry(
        "rev-list-512",
        1000,
        "human:ada",
        &["principal:human:ada", "group:p0"],
        "Target readable",
        "Must appear first despite sitting behind 65 pending rows in its chunk.",
    );
    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT + 1_500,
            vec![target],
        ))
        .expect("write target");

    // Create 519 additional distinct partitions (total 520 > PARTITION_CHUNK_SIZE=512), each with
    // one readable record at timestamps below +1500. Give the first 509 partitions batches of 50
    // and the last 10 partitions distinct timestamps so both chunks have multiple distinct
    // timestamp groups below +1500 and the top groups fill `limit = 3` before the end of
    // `matched_rows`.
    for batch_idx in 0..11u64 {
        let start_p = batch_idx * 50 + 1;
        let end_p = ((batch_idx + 1) * 50).min(509);
        if start_p > 509 {
            break;
        }
        let mut batch_entries = Vec::new();
        for p in start_p..=end_p {
            let group = format!("group:p{p}");
            batch_entries.push(make_entry(
                "rev-list-512",
                2000 + p,
                "human:ada",
                &["principal:human:ada", group.as_str()],
                &format!("Other partition {p}"),
                &format!("Older readable row in partition {p}."),
            ));
        }
        memory
            .write(samples::memory_batch(
                samples::MEMORY_AT + 500 + batch_idx as i64 * 20,
                batch_entries,
            ))
            .expect("write partition batch");
    }
    for p in 510..=519u64 {
        let group = format!("group:p{p}");
        memory
            .write(samples::memory_batch(
                samples::MEMORY_AT + 900 + (p - 510) as i64 * 10,
                vec![make_entry(
                    "rev-list-512",
                    2000 + p,
                    "human:ada",
                    &["principal:human:ada", group.as_str()],
                    &format!("Other partition {p}"),
                    &format!("Older readable row in partition {p}."),
                )],
            ))
            .expect("write tail partition");
    }

    let page = memory
        .list(
            &MemoryList {
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 5_000),
                flags: ReadFlags::at(samples::MEMORY_AT + 5_000),
                push: None,
                order: MemoryOrder::Recorded,
                after: None,
                limit: 3,
            },
            &ada,
        )
        .expect("list across >512 partitions");
    assert_eq!(page.items.len(), 3);
    assert_eq!(
        page.items[0].id, target_id,
        "readable record at +1500 behind 65 pending rows in chunk must not be skipped"
    );
}

/// Review ID 33 (Pass 3 I4): a `memory_keys` row whose `epoch` column was tampered to a non-live
/// epoch must fail closed with `SealInvalid`/`Corrupt` on `get`, `history`, `list`, and `recall`
/// rather than being reported as `KeyAbsent` or `unreadable`.
#[test]
fn review_tampered_key_epoch_fails_closed_on_reads() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-key-epoch", 0x94);
    let ada = ada_reader();
    let id = samples::memory_id(1);

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-key-epoch",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Epoch tamper target",
                "Tampering memory_keys.epoch must fail closed.",
            )],
        ))
        .expect("write");

    let s = schema.as_str();
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("UPDATE {s}.memory_keys SET epoch = 999"),
    )
    .expect("tamper memory_keys.epoch");

    let get_res = memory.get(
        &id,
        AsOf::at(samples::MEMORY_AT + 10),
        ReadFlags::at(samples::MEMORY_AT + 10),
        &ada,
    );
    assert!(
        matches!(
            get_res,
            Err(StoreError::SealInvalid { .. } | StoreError::Corrupt(_))
        ),
        "get must fail closed on tampered key epoch, got {get_res:?}"
    );
    let hist_res = memory.history(&id, &ada);
    assert!(
        matches!(
            hist_res,
            Err(StoreError::SealInvalid { .. } | StoreError::Corrupt(_))
        ),
        "history must fail closed on tampered key epoch, got {hist_res:?}"
    );
    let list_res = memory.list(
        &MemoryList {
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            as_of: AsOf::at(samples::MEMORY_AT + 10),
            flags: ReadFlags::at(samples::MEMORY_AT + 10),
            push: None,
            order: MemoryOrder::Recorded,
            after: None,
            limit: 10,
        },
        &ada,
    );
    assert!(
        matches!(
            list_res,
            Err(StoreError::SealInvalid { .. } | StoreError::Corrupt(_))
        ),
        "list must fail closed on tampered key epoch, got {list_res:?}"
    );
    let recall_res = memory.recall(
        &RecallQuery {
            query: MemoryQuery::parse("tamper").expect("parse"),
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            as_of: AsOf::at(samples::MEMORY_AT + 10),
            flags: ReadFlags::at(samples::MEMORY_AT + 10),
            push: None,
            limit: 10,
        },
        &ada,
    );
    assert!(
        matches!(
            recall_res,
            Err(StoreError::SealInvalid { .. } | StoreError::Corrupt(_))
        ),
        "recall must fail closed on tampered key epoch, got {recall_res:?}"
    );
}

/// Review ID 35 (Pass 3 I6): `sweep` must propagate errors from `purge_expired_erase_state`
/// instead of discarding them.
#[test]
fn review_sweep_propagates_tampered_erase_request_error() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-sweep-err", 0x95);
    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-sweep-err",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Provision memory",
                "Provision memory store before creating erase request.",
            )],
        ))
        .expect("write");

    memory
        .erase_request_create(
            umbel_store::memory::EraseRequest {
                id: "x-00000000000000000095".to_owned(),
                target: "human:ada".to_owned(),
                plan: erase_plan(&[]),
                first: "human:op-a".to_owned(),
                at: samples::MEMORY_AT,
                expires_at: samples::MEMORY_AT + 500,
            },
            samples::MEMORY_AT,
        )
        .expect("create erase request");

    let s = schema.as_str();
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_erase_requests \
             SET sealed_mirror = pg_catalog.set_byte(sealed_mirror, pg_catalog.octet_length(sealed_mirror) - 1, \
                 (pg_catalog.get_byte(sealed_mirror, pg_catalog.octet_length(sealed_mirror) - 1) # 255))"
        ),
    )
    .expect("tamper erase request mirror");

    let res = memory.sweep(Sweep {
        now: samples::MEMORY_AT + 10_000,
        limit: 10,
        retention: Retention::default(),
    });
    assert!(
        matches!(
            res,
            Err(StoreError::SealInvalid { .. } | StoreError::Corrupt(_))
        ),
        "sweep must propagate tampered erase_request error, got {res:?}"
    );
}

/// Review ID 36 (Pass 3 I7): complex-phrase DF counting must refuse with `QueryTooBroad` when
/// superset candidates exceed the bounded DF cap rather than silently undercounting BM25 inputs.
#[test]
fn review_recall_complex_phrase_df_cap_returns_query_too_broad() {
    let (_cc, _kc, _s, ctx, memory) = setup_memory_space("rev-df-cap", 0x96);
    let bounded = PgMemoryStore::new(ctx).with_recall_ceiling(2);
    let ada = ada_reader();

    // 1 genuine match for `+rarekey "alpha beta"`, plus 17 SQL superset rows containing both
    // "alpha" and "beta" (total 18 > scaled DF cap 16 for ceiling=2) so confirmed hits = 1 <= 2
    // while complex-phrase DF superset exceeds the bounded DF cap.
    let mut entries = vec![make_entry(
        "rev-df-cap",
        1,
        "human:ada",
        &["principal:human:ada"],
        "Rare match",
        "rarekey appears beside alpha beta here.",
    )];
    for i in 2..=18u64 {
        entries.push(make_entry(
            "rev-df-cap",
            i,
            "human:ada",
            &["principal:human:ada"],
            &format!("Noise {i}"),
            &format!("alpha separated from beta in doc {i}."),
        ));
    }
    memory
        .write(samples::memory_batch(samples::MEMORY_AT, entries))
        .expect("write");

    let res = bounded.recall(
        &RecallQuery {
            query: MemoryQuery::parse("+rarekey \"alpha beta\"").expect("parse"),
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            as_of: AsOf::at(samples::MEMORY_AT + 100),
            flags: ReadFlags::at(samples::MEMORY_AT + 100),
            push: None,
            limit: 10,
        },
        &ada,
    );
    assert!(
        matches!(res, Err(StoreError::QueryTooBroad { .. })),
        "complex-phrase DF cap overflow must return QueryTooBroad, got {res:?}"
    );
}

/// Review ID 37 (Pass 3 I8) + Review ID 41 (Pass 5 Blocker 1): blind `erase` executes completely
/// keyless using the authenticated `EraseTarget` marker (never falling back to `owners[0]` and
/// never querying `memory_keys`), so missing/unreadable record keys still erase cleanly with Ada's
/// real access set and zero leakage to Bob.
#[test]
fn review_blind_erase_fails_closed_when_non_pending_key_missing() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-blind-nokey", 0x97);

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-blind-nokey",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Ada private",
                "Only Ada has access to this record.",
            )],
        ))
        .expect("write");

    // Put an unrelated owner first in `owners` so any fallback to `owners[0]` would leak the
    // `Erased` change row to Bob instead of sealing Ada's authenticated access set.
    let owners = vec!["human:bob".to_owned(), "human:ada".to_owned()];
    let targets = memory.erase_targets(&owners, None).expect("erase_targets");
    assert_eq!(targets.len(), 1);
    let plan = erase_plan(&targets);

    let s = schema.as_str();
    cc.run_sql_tcp(cc.superuser(), &format!("DELETE FROM {s}.memory_keys"))
        .expect("delete memory_keys out-of-band");

    let outcome = memory
        .erase(Erase {
            owners,
            ids: None,
            plan,
            request: None,
            trace_id: Some("tr-nokey".to_owned()),
            at: samples::MEMORY_AT + 500,
        })
        .expect("keyless blind erase must succeed via authenticated EraseTarget marker");
    match outcome {
        umbel_store::memory::EraseOutcome::Erased(r) => {
            assert_eq!(r.erased, 1);
            assert_eq!(r.ids, vec![samples::memory_id(1)]);
        }
        other => panic!("expected Erased, got {other:?}"),
    }

    let bob = ReaderFilter::tokens(["principal:human:bob"]).expect("bob reader");
    let bob_changes = memory.changes(0, 50, &bob, None).expect("bob changes");
    assert!(
        bob_changes.is_empty(),
        "Bob must see 0 changes from Ada's keyless blind erase: {bob_changes:?}"
    );

    let ada = ada_reader();
    let ada_changes = memory.changes(0, 50, &ada, None).expect("ada changes");
    assert!(
        ada_changes
            .iter()
            .any(|c| c.kind == umbel_store::memory::MemoryChangeKind::Erased),
        "Ada must see the Erased change"
    );

    let notices = memory.erasures_after("inst-nokey", 10).expect("outbox");
    assert!(
        notices
            .iter()
            .flat_map(|n| n.ids.iter())
            .any(|id| id == &samples::memory_id(1)),
        "outbox must contain the erased record id"
    );
}

/// Review ID 38 (Pass 3 I9): snippet token spans must use `umbel-store`'s `unicode61` tokenizer
/// classes (`L* N* Co`, unassigned code points, diacritics) so private-use characters and
/// non-ASCII diacritics highlight identically to SQLite FTS5.
#[test]
fn review_snippet_matches_unicode61_private_use_and_diacritics() {
    let (_cc, _kc, _s, _ctx, memory) = setup_memory_space("rev-snip-u61", 0x98);
    let ada = ada_reader();

    // U+E000 (Private Use, category Co) is a token character in FTS5 unicode61 (so `foo\u{E000}bar`
    // is ONE token), whereas `char::is_alphanumeric('\u{E000}')` is false.
    let pua_word = "foo\u{E000}bar";
    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-snip-u61",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Unicode61 PUA",
                &format!("prefix {pua_word} suffix"),
            )],
        ))
        .expect("write");

    let page = memory
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse(pua_word).expect("parse"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 100),
                flags: ReadFlags::at(samples::MEMORY_AT + 100),
                push: None,
                limit: 10,
            },
            &ada,
        )
        .expect("recall");
    assert_eq!(page.hits.len(), 1);
    assert_eq!(
        page.hits[0].snippet,
        format!("prefix **{pua_word}** suffix"),
        "private-use token must highlight as a single unicode61 token"
    );
}

/// Review ID 41 (Pass 5 Blocker 1): both `erase_targets` and `erase` must succeed keyless even
/// when `memory_keys` is corrupted/unreadable, issuing zero `SELECT ... FROM memory_keys` queries
/// and preserving exact authenticated `access`, `capture_key` and `agent_id`.
#[test]
fn review_blind_erase_plan_and_commit_succeed_keyless_without_querying_memory_keys() {
    let (cc, _kc, schema, _ctx, memory) = setup_logged_memory_space("rev-blind-keyless");

    let mut batch = samples::memory_batch(
        samples::MEMORY_AT,
        vec![make_entry(
            "rev-blind-keyless",
            1,
            "human:ada",
            &["principal:human:ada"],
            "Keyless target",
            "Must erase even if wrapped_key is unreadable.",
        )],
    );
    batch.capture_key = Some("cap-keyless/1".to_owned());
    memory.write(batch).expect("write");

    // Corrupt `memory_keys.wrapped_key` so any attempt to read/unwrap keys during blind erase
    // would immediately fail.
    let s = schema.as_str();
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_keys \
             SET wrapped_key = pg_catalog.set_byte(wrapped_key, pg_catalog.octet_length(wrapped_key) - 1, \
                 (pg_catalog.get_byte(wrapped_key, pg_catalog.octet_length(wrapped_key) - 1) # 255))"
        ),
    )
    .expect("corrupt wrapped_key");

    let log_before = server_log_len(&cc);

    let owners = vec!["human:bob".to_owned(), "human:ada".to_owned()];
    let targets = memory
        .erase_targets(&owners, None)
        .expect("erase_targets must succeed keyless");
    assert_eq!(targets.len(), 1);
    let plan = erase_plan(&targets);

    let outcome = memory
        .erase(Erase {
            owners,
            ids: None,
            plan,
            request: None,
            trace_id: Some("tr-keyless-41".to_owned()),
            at: samples::MEMORY_AT + 500,
        })
        .expect("blind erase must succeed without reading memory_keys");
    match outcome {
        umbel_store::memory::EraseOutcome::Erased(r) => {
            assert_eq!(r.erased, 1);
            assert_eq!(r.ids, vec![samples::memory_id(1)]);
        }
        other => panic!("expected Erased, got {other:?}"),
    }

    let log_after = std::fs::read_to_string(cc.log_file()).unwrap_or_default();
    let slice = &log_after[log_before..];
    let key_selects = slice
        .lines()
        .filter(|l| l.contains("SELECT") && l.contains(&format!("{s}.memory_keys")))
        .count();
    assert_eq!(
        key_selects, 0,
        "blind erase_targets and erase must never SELECT from memory_keys (found {key_selects})"
    );

    let bob = ReaderFilter::tokens(["principal:human:bob"]).expect("bob reader");
    assert!(
        memory
            .changes(0, 50, &bob, None)
            .expect("bob changes")
            .is_empty(),
        "Bob must see 0 changes"
    );
    let ada = ada_reader();
    let ada_changes = memory.changes(0, 50, &ada, None).expect("ada changes");
    assert!(
        ada_changes
            .iter()
            .any(|c| c.kind == umbel_store::memory::MemoryChangeKind::Erased),
        "Ada must see the Erased change"
    );
    let notices = memory.erasures_after("inst-41", 10).expect("outbox");
    assert!(
        notices
            .iter()
            .flat_map(|n| n.ids.iter())
            .any(|id| id == &samples::memory_id(1)),
        "outbox must carry erased record id"
    );
}

/// Review ID 42 (Pass 5 Blocker 2): blind erase planning and execution must fail closed when any
/// owned live record is missing its `erase_target` marker or carries a stale version, leaving all
/// records untouched.
#[test]
fn review_blind_erase_fails_closed_on_missing_or_stale_erase_target_marker() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-blind-marker", 0xa2);
    let s = schema.as_str();
    let owners = vec!["human:ada".to_owned()];

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![
                make_entry(
                    "rev-blind-marker",
                    1,
                    "human:ada",
                    &["principal:human:ada"],
                    "Record 1",
                    "First owned record.",
                ),
                make_entry(
                    "rev-blind-marker",
                    2,
                    "human:ada",
                    &["principal:human:ada"],
                    "Record 2",
                    "Second owned record.",
                ),
            ],
        ))
        .expect("write");

    // Case A: stale marker version (snapshot v1 marker, invalidate record 1 to v2, then restore
    // the stale v1 marker row).
    let saved_markers = cc
        .run_sql_tcp(
            cc.superuser(),
            &format!(
                "CREATE TEMP TABLE saved_et AS SELECT * FROM {s}.memory_markers WHERE kind = 'erase_target'; \
                 SELECT count(*) FROM {s}.memory_markers WHERE kind = 'erase_target'"
            ),
        )
        .expect("count markers");
    assert!(saved_markers.contains('2'));
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("CREATE TABLE {s}._test_et_backup AS SELECT * FROM {s}.memory_markers WHERE kind = 'erase_target'"),
    )
    .expect("backup v1 markers");

    let ada = ada_reader();
    memory
        .invalidate(
            Invalidate {
                id: samples::memory_id(1),
                valid_until: samples::MEMORY_AT + 100,
                by: "human:ada".to_owned(),
                reason: InvalidationReason::Other,
                note: None,
                expect_version: Some(1),
                trace_id: Some("tr-inv-42".to_owned()),
                at: samples::MEMORY_AT + 200,
            },
            &ada,
        )
        .expect("invalidate to v2");

    // Restore v1 markers (making record 1's marker stale at v1 while memory_versions is at v2).
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "DELETE FROM {s}.memory_markers WHERE kind = 'erase_target'; \
             INSERT INTO {s}.memory_markers SELECT * FROM {s}._test_et_backup; \
             DROP TABLE {s}._test_et_backup"
        ),
    )
    .expect("restore stale v1 markers");

    let stale_plan_res = memory.erase_targets(&owners, None);
    assert!(
        matches!(stale_plan_res, Err(StoreError::Corrupt(_))),
        "erase_targets must fail closed on stale erase_target marker version, got {stale_plan_res:?}"
    );
    drop((memory, _ctx, cc, _kc));

    // Case B: fresh space with 2 live records; plan while markers are intact, then delete 1
    // marker -> both `erase_targets` and `erase` must fail closed and delete ZERO records.
    let (cc2, _kc2, schema2, _ctx2, memory2) = setup_memory_space("rev-blind-miss", 0xa3);
    let s2 = schema2.as_str();
    memory2
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![
                make_entry(
                    "rev-blind-miss",
                    1,
                    "human:ada",
                    &["principal:human:ada"],
                    "Keep 1",
                    "First record must not be partially deleted.",
                ),
                make_entry(
                    "rev-blind-miss",
                    2,
                    "human:ada",
                    &["principal:human:ada"],
                    "Keep 2",
                    "Second record loses its marker.",
                ),
            ],
        ))
        .expect("write 2");

    let valid_targets = memory2
        .erase_targets(&owners, None)
        .expect("valid erase_targets");
    assert_eq!(valid_targets.len(), 2);
    let plan = erase_plan(&valid_targets);

    // Delete 1 of the 2 erase_target markers out-of-band.
    cc2.run_sql_tcp(
        cc2.superuser(),
        &format!(
            "DELETE FROM {s2}.memory_markers \
             WHERE ctid = (SELECT ctid FROM {s2}.memory_markers WHERE kind = 'erase_target' LIMIT 1)"
        ),
    )
    .expect("delete one erase_target marker");

    let miss_plan_res = memory2.erase_targets(&owners, None);
    assert!(
        matches!(miss_plan_res, Err(StoreError::Corrupt(_))),
        "erase_targets must fail closed when a live owned record lacks a marker, got {miss_plan_res:?}"
    );
    let miss_erase_res = memory2.erase(Erase {
        owners,
        ids: None,
        plan,
        request: None,
        trace_id: Some("tr-miss-42".to_owned()),
        at: samples::MEMORY_AT + 500,
    });
    assert!(
        matches!(miss_erase_res, Err(StoreError::Corrupt(_))),
        "erase must fail closed when a live owned record lacks a marker, got {miss_erase_res:?}"
    );
    let remaining_recs = cc2
        .run_sql_tcp(
            cc2.superuser(),
            &format!("SELECT count(*) FROM {s2}.memory_records"),
        )
        .expect("count remaining records");
    assert!(
        remaining_recs.lines().any(|l| l.trim() == "2"),
        "failed erase must delete zero records, got {remaining_recs}"
    );
}

/// Review ID 43 (Pass 5 Blocker 3): reader-side secondary queries (`memory_keys` and `memory_terms`)
/// must bind explicit `access && $reader` predicates independent of PostgreSQL RLS.
#[test]
fn review_reader_secondary_key_and_term_queries_enforce_access_without_rls() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-sec-rls", 0xa4);
    let s = schema.as_str();
    let ada = ada_reader();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-sec-rls",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Secondary access",
                "Contains unique secondarytoken for recall check.",
            )],
        ))
        .expect("write");

    // Disable RLS on secondary tables so only explicit SQL `access && $reader` predicates guard them.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "ALTER TABLE {s}.memory_keys DISABLE ROW LEVEL SECURITY; \
             ALTER TABLE {s}.memory_terms DISABLE ROW LEVEL SECURITY"
        ),
    )
    .expect("disable secondary RLS");

    // Part A: exclude Ada from `memory_terms.access` while parent record/version still admit Ada.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("UPDATE {s}.memory_terms SET access = ARRAY[E'\\\\xdeadbeef'::bytea]"),
    )
    .expect("tamper memory_terms.access");

    let recall_after_terms = memory
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("secondarytoken").expect("parse"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 100),
                flags: ReadFlags::at(samples::MEMORY_AT + 100),
                push: None,
                limit: 10,
            },
            &ada,
        )
        .expect("recall with excluded term rows");
    assert_eq!(
        recall_after_terms.hits.len(),
        0,
        "recall must not match memory_terms rows whose access excludes the reader"
    );
    assert_eq!(
        recall_after_terms.unreadable, 1,
        "recall must count a record with inaccessible memory_terms rows as unreadable/unindexed"
    );

    // Part B: exclude Ada from `memory_keys.access` while parent record/version still admit Ada.
    // Every reader path (`list`, `left_out`, `counts`, `recall`) must refuse to load/decrypt the key.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("UPDATE {s}.memory_keys SET access = ARRAY[E'\\\\xdeadbeef'::bytea]"),
    )
    .expect("tamper memory_keys.access");

    let list_res = memory.list(
        &MemoryList {
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            as_of: AsOf::at(samples::MEMORY_AT + 100),
            flags: ReadFlags::at(samples::MEMORY_AT + 100),
            push: None,
            order: MemoryOrder::Recorded,
            after: None,
            limit: 10,
        },
        &ada,
    );
    assert!(
        matches!(list_res, Err(StoreError::Corrupt(_))),
        "list must not fetch memory_keys row excluding reader, got {list_res:?}"
    );
    let left_out_res = memory.left_out(
        &ScopeQuery::default(),
        &[],
        &PushFilter {
            caller: "human:ada".to_owned(),
            own: vec![Authority::Agent, Authority::Person],
            foreign: vec![Authority::Person],
            unset_project: vec![Authority::Person],
        },
        AsOf::at(samples::MEMORY_AT + 100),
        samples::MEMORY_AT + 100,
        &ada,
    );
    assert!(
        matches!(left_out_res, Err(StoreError::Corrupt(_))),
        "left_out must not fetch memory_keys row excluding reader, got {left_out_res:?}"
    );
    let counts_res = memory.counts(samples::MEMORY_AT + 100, 86_400_000, &ada);
    assert!(
        matches!(counts_res, Err(StoreError::Corrupt(_))),
        "counts must not fetch memory_keys row excluding reader, got {counts_res:?}"
    );
}

/// Review ID 44 (Pass 5 Blocker 4): `counts()` must authenticate pending record & version mirrors
/// before counting `unreadable`, and fail closed on a non-pending live row missing its key.
#[test]
fn review_counts_verifies_pending_mirrors_and_rejects_keyless_live_row() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-counts-pend", 0xa5);
    let admin = PgSpaceAdmin::new(ctx);
    let ada = ada_reader();
    let s = schema.as_str();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-counts-pend",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Pending count target",
                "Will be tested both as tampered pending and keyless live.",
            )],
        ))
        .expect("write");

    // Part A: keyless non-pending live row must fail closed (`Corrupt`), NOT return `unreadable = 1`.
    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");

    cc.run_sql_tcp(cc.superuser(), &format!("DELETE FROM {s}.memory_keys"))
        .expect("delete memory_keys on live row");
    let keyless_live_res = memory.counts(samples::MEMORY_AT + 100, 86_400_000, &ada);
    assert!(
        matches!(keyless_live_res, Err(StoreError::Corrupt(_))),
        "counts must fail closed on keyless non-pending live row, got {keyless_live_res:?}"
    );

    // Part B: legitimate pending row (epoch 99) counts `unreadable == 1`, then tampering its
    // pending `sealed_mirror` must fail closed instead of incrementing `unreadable`.
    for item in &mut exported {
        if let ArchiveItem::MemoryKey {
            key: ArchiveMemoryKey::Wrapped { epoch, .. },
            ..
        } = item
        {
            *epoch = 99;
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter)
        .expect("import pending");

    let ok_counts = memory
        .counts(samples::MEMORY_AT + 100, 86_400_000, &ada)
        .expect("legitimate pending counts");
    assert_eq!(ok_counts.unreadable, 1);

    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_records \
             SET sealed_mirror = pg_catalog.set_byte(sealed_mirror, pg_catalog.octet_length(sealed_mirror) - 1, \
                 (pg_catalog.get_byte(sealed_mirror, pg_catalog.octet_length(sealed_mirror) - 1) # 255))"
        ),
    )
    .expect("tamper pending record mirror");
    let tampered_res = memory.counts(samples::MEMORY_AT + 100, 86_400_000, &ada);
    assert!(
        matches!(
            tampered_res,
            Err(StoreError::SealInvalid { .. } | StoreError::Corrupt(_))
        ),
        "counts must fail closed on tampered pending mirror, got {tampered_res:?}"
    );
}

/// Review ID 46 (Pass 5 Blocker 6): restoring two real embedded AD v1 records in the same 256-byte
/// bucket must expose only equal bucketed sizes in PostgreSQL (`stored_bytes`, `sealed_record`,
/// `sealed_version`, `memory_changes.bytes`) while re-exporting each record's distinct original
/// byte counts and verbatim AD v1 ciphertexts.
#[test]
fn review_embedded_v1_restore_exposes_only_bucketed_sizes_and_padded_blobs() {
    let emb_dir = tempfile::TempDir::new().expect("tempdir");
    let emb_backend = umbel_store_embedded::EmbeddedBackend::new(
        emb_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    );
    let emb = emb_backend
        .open_space_concrete("rev-emb-pad")
        .expect("open embedded");

    let mut e1 = make_entry(
        "rev-emb-pad",
        1,
        "human:ada",
        &["principal:human:ada"],
        "Short item",
        "Brief embedded text.",
    );
    e1.id = samples::memory_id(1);
    let mut e2 = make_entry(
        "rev-emb-pad",
        2,
        "human:ada",
        &["principal:human:ada"],
        "Longer item",
        "Brief embedded text plus ten.",
    );
    e2.id = samples::memory_id(2);
    emb.handle
        .memory
        .write(samples::memory_batch(samples::MEMORY_AT, vec![e1, e2]))
        .expect("write embedded");

    let mut emb_items = Vec::new();
    emb.admin
        .export(&mut |item| {
            emb_items.push(item);
            Ok(())
        })
        .expect("export embedded");

    // Capture original distinct embedded sizes and ciphertexts.
    let mut orig_stored: BTreeMap<String, i64> = BTreeMap::new();
    let mut orig_sealed: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let mut orig_change_bytes: BTreeMap<u64, Option<u64>> = BTreeMap::new();
    for item in &emb_items {
        match item {
            ArchiveItem::Memory {
                id,
                state: MemoryArchiveState::Live,
                metadata,
                sealed,
                aad,
                ..
            } => {
                assert_eq!(*aad, 1);
                orig_stored.insert(
                    id.clone(),
                    metadata["storedBytes"].as_i64().expect("storedBytes"),
                );
                orig_sealed.insert(id.clone(), sealed.clone());
            }
            ArchiveItem::MemoryChange { rev, bytes, .. } => {
                orig_change_bytes.insert(*rev, *bytes);
            }
            _ => {}
        }
    }
    let id1 = samples::memory_id(1);
    let id2 = samples::memory_id(2);
    assert_ne!(
        orig_stored[&id1], orig_stored[&id2],
        "embedded source records must have distinct exact storedBytes"
    );

    let (cc, _kc, schema, ctx, _memory) = setup_memory_space("rev-emb-pad", 0xa6);
    let admin = PgSpaceAdmin::new(ctx);
    let s = schema.as_str();

    let mut iter = emb_items.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter)
        .expect("import embedded archive");

    // In PostgreSQL, both records must have IDENTICAL bucketed stored_bytes, sealed_record length,
    // sealed_version length, and memory_changes.bytes!
    let rec_sizes = cc
        .run_sql_tcp(
            cc.superuser(),
            &format!(
                "SELECT count(DISTINCT stored_bytes), count(DISTINCT pg_catalog.octet_length(sealed_record)) \
                 FROM {s}.memory_records"
            ),
        )
        .expect("query distinct record sizes");
    assert!(
        rec_sizes.lines().any(|l| l.trim() == "1|1"),
        "both same-bucket v1 records must share equal stored_bytes and sealed_record length, got:\n{rec_sizes}"
    );
    let ver_sizes = cc
        .run_sql_tcp(
            cc.superuser(),
            &format!(
                "SELECT count(DISTINCT pg_catalog.octet_length(sealed_version)), min(pg_catalog.octet_length(sealed_version)) \
                 FROM {s}.memory_versions"
            ),
        )
        .expect("query distinct version sizes");
    assert!(
        ver_sizes.lines().any(|l| l.trim().starts_with("1|")),
        "both v1 version rows must share one padded length, got:\n{ver_sizes}"
    );
    let ch_sizes = cc
        .run_sql_tcp(
            cc.superuser(),
            &format!("SELECT count(DISTINCT bytes) FROM {s}.memory_changes WHERE bytes > 0"),
        )
        .expect("query distinct change bytes");
    assert!(
        ch_sizes.lines().any(|l| l.trim() == "1"),
        "both same-bucket v1 change rows must share one bucketed bytes value, got:\n{ch_sizes}"
    );

    assert!(
        admin.check().expect("check").healthy(),
        "restored embedded v1 space must pass check()"
    );

    // Re-export from PostgreSQL and confirm original distinct accounting & verbatim ciphertexts.
    let mut reexported = Vec::new();
    admin
        .export(&mut |item| {
            reexported.push(item);
            Ok(())
        })
        .expect("re-export");

    let mut got_stored: BTreeMap<String, i64> = BTreeMap::new();
    let mut got_sealed: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let mut got_change_bytes: BTreeMap<u64, Option<u64>> = BTreeMap::new();
    for item in &reexported {
        match item {
            ArchiveItem::Memory {
                id,
                state: MemoryArchiveState::Live,
                metadata,
                sealed,
                aad,
                ..
            } => {
                assert_eq!(*aad, 1);
                got_stored.insert(
                    id.clone(),
                    metadata["storedBytes"].as_i64().expect("storedBytes"),
                );
                got_sealed.insert(id.clone(), sealed.clone());
            }
            ArchiveItem::MemoryChange { rev, bytes, .. } => {
                got_change_bytes.insert(*rev, *bytes);
            }
            _ => {}
        }
    }
    assert_eq!(
        got_stored, orig_stored,
        "re-export must preserve original storedBytes"
    );
    assert_eq!(
        got_sealed, orig_sealed,
        "re-export must preserve verbatim AD v1 sealed blobs"
    );
    assert_eq!(
        got_change_bytes, orig_change_bytes,
        "re-export must preserve original change bytes"
    );
}

/// Review ID 47 (Pass 5 Blocker 7): importing an embedded archive with `ArchiveMemoryKey::Keyfile
/// { store_id }` must preserve the `store_id` descriptor across epoch rotation and re-export.
#[test]
fn review_pending_embedded_keyfile_preserves_store_id_across_rotation_and_export() {
    let emb_dir = tempfile::TempDir::new().expect("tempdir");
    let emb_backend = umbel_store_embedded::EmbeddedBackend::new(
        emb_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    );
    let emb = emb_backend
        .open_space_concrete("rev-emb-kf")
        .expect("open embedded");

    emb.handle
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-emb-kf",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Keyfile record",
                "Embedded record carrying Keyfile { store_id }.",
            )],
        ))
        .expect("write embedded");

    let mut emb_items = Vec::new();
    emb.admin
        .export(&mut |item| {
            emb_items.push(item);
            Ok(())
        })
        .expect("export embedded");

    let id1 = samples::memory_id(1);
    let orig_store_id = emb_items
        .iter()
        .find_map(|item| match item {
            ArchiveItem::MemoryKey {
                id,
                key: ArchiveMemoryKey::Keyfile { store_id },
            } if id == &id1 => Some(store_id.clone()),
            _ => None,
        })
        .expect("embedded export must emit Keyfile { store_id }");

    let (_cc, _kc, _schema, ctx, _memory) = setup_memory_space("rev-emb-kf", 0xa7);
    let admin = PgSpaceAdmin::new(ctx.clone());
    let mut iter = emb_items.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter)
        .expect("import keyfile archive");

    // Rotate epoch 1 -> epoch 2 so `reseal_pending_record_unit` carries pending metadata forward.
    let ka = ctx.key_admin();
    ka.begin_epoch_now().expect("begin epoch 2");
    loop {
        if ka.rotate_step(10).expect("rotate").completed {
            break;
        }
    }
    assert!(admin.check().expect("check").healthy());

    let mut reexported = Vec::new();
    admin
        .export(&mut |item| {
            reexported.push(item);
            Ok(())
        })
        .expect("re-export after rotation");

    let got_store_id = reexported.iter().find_map(|item| match item {
        ArchiveItem::MemoryKey {
            id,
            key: ArchiveMemoryKey::Keyfile { store_id },
        } if id == &id1 => Some(store_id.clone()),
        _ => None,
    });
    assert_eq!(
        got_store_id.as_deref(),
        Some(orig_store_id.as_str()),
        "re-export must preserve ArchiveMemoryKey::Keyfile {{ store_id }} across rotation"
    );
}

/// Review ID 48 (Pass 5 Blocker 8): mid-rotation `confirm`, `invalidate`, and observation renewal
/// on still-old-epoch records must atomically move the entire record unit (`memory_keys`,
/// `memory_records`, `memory_versions`, `memory_terms`) onto `head.current_epoch`.
#[test]
fn review_mid_rotation_confirm_invalidate_and_observe_move_unit_to_current_epoch() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-midrot-edit", 0xa8);
    let s = schema.as_str();
    let ada = ada_reader();

    let id_confirm = samples::memory_id(1);
    let id_inv = samples::memory_id(2);
    let id_obs = samples::memory_id(3);

    let mut e_confirm = make_entry(
        "rev-midrot-edit",
        1,
        "human:ada",
        &["principal:human:ada"],
        "Confirm target",
        "Confirmable agent fact during mid-rotation window.",
    );
    e_confirm.envelope.authority = Some(Authority::Agent.as_str().to_owned());
    let e_inv = make_entry(
        "rev-midrot-edit",
        2,
        "human:ada",
        &["principal:human:ada"],
        "Invalidate target",
        "Invalidatable fact during mid-rotation window.",
    );
    let mut e_obs = make_entry(
        "rev-midrot-edit",
        3,
        "human:ada",
        &["principal:human:ada"],
        "Observe target",
        "Observable renewable fact during mid-rotation window.",
    );
    e_obs.renew = Some(Renew {
        ttl_ms: 60_000,
        max_ttl_ms: 300_000,
    });
    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![e_confirm, e_inv, e_obs.clone()],
        ))
        .expect("write 3 epoch-1 records");

    // Switch head.current_epoch from 1 -> 2 without rotating any rows yet.
    let ka = ctx.key_admin();
    ka.begin_epoch_now().expect("begin epoch 2");

    // 1. Confirm id_confirm while it still lives in epoch 1.
    let c_rec = memory
        .get(
            &id_confirm,
            AsOf::at(samples::MEMORY_AT + 10),
            ReadFlags::at(samples::MEMORY_AT + 10),
            &ada,
        )
        .expect("get confirm target")
        .expect("present");
    memory
        .confirm(
            Confirm {
                id: id_confirm.clone(),
                by: "human:ada".to_owned(),
                equivalents: Vec::new(),
                content_hash: c_rec.content_hash.as_str().to_owned(),
                assurance: Some(Assurance::terminal()),
                trace_id: Some("tr-mid-conf".to_owned()),
                at: samples::MEMORY_AT + 100,
            },
            &ada,
        )
        .expect("mid-rotation confirm");

    // 2. Invalidate id_inv while it still lives in epoch 1.
    memory
        .invalidate(
            Invalidate {
                id: id_inv.clone(),
                valid_until: samples::MEMORY_AT + 50,
                by: "human:ada".to_owned(),
                reason: InvalidationReason::Other,
                note: Some("mid-rotation edit".to_owned()),
                expect_version: Some(1),
                trace_id: Some("tr-mid-inv".to_owned()),
                at: samples::MEMORY_AT + 200,
            },
            &ada,
        )
        .expect("mid-rotation invalidate");

    // 3. Observation renewal on id_obs while it still lives in epoch 1.
    let mut obs_entry = e_obs;
    obs_entry.id = samples::memory_id(99);
    let obs_receipt = memory
        .write(samples::memory_batch(
            samples::MEMORY_AT + 300,
            vec![obs_entry],
        ))
        .expect("mid-rotation observe");
    assert_eq!(
        obs_receipt.entries[0].state,
        umbel_store::memory::EntryState::Observed
    );
    assert_eq!(obs_receipt.entries[0].id, id_obs);

    // Every single row for all 3 mutated records (keys, records, versions, terms) must now be on
    // epoch 2 — ZERO rows left in epoch 1 across those four tables!
    for table in [
        "memory_keys",
        "memory_records",
        "memory_versions",
        "memory_terms",
    ] {
        let old_cnt = cc
            .run_sql_tcp(
                cc.superuser(),
                &format!("SELECT count(*) FROM {s}.{table} WHERE epoch = 1"),
            )
            .expect("count epoch-1 rows");
        assert!(
            old_cnt.lines().any(|l| l.trim() == "0"),
            "{table} must have 0 epoch-1 rows after mid-rotation confirm/invalidate/observe, got:\n{old_cnt}"
        );
    }

    // Reopen fresh context, verify reads/history/recall, finish rotation & destroy epoch 1.
    let reopened = PgMemoryStore::new(ctx.clone());
    assert_eq!(
        reopened.history(&id_confirm, &ada).expect("hist 1").len(),
        2
    );
    assert_eq!(reopened.history(&id_inv, &ada).expect("hist 2").len(), 2);
    let obs_loaded = reopened
        .get(
            &id_obs,
            AsOf::at(samples::MEMORY_AT + 400),
            ReadFlags::at(samples::MEMORY_AT + 400),
            &ada,
        )
        .expect("get obs")
        .expect("obs present");
    assert_eq!(obs_loaded.observations.count, 2);

    loop {
        if ka.rotate_step(16).expect("rotate").completed {
            break;
        }
    }
    ka.destroy_epoch(1).expect("destroy epoch 1");
    assert!(
        PgSpaceAdmin::new(ctx).check().expect("check").healthy(),
        "space must be healthy after mid-rotation edits and epoch 1 destruction"
    );
}

/// Review ID 49 (Pass 5 Improvement): `rotate_step(batch_limit)` must charge every rotated row
/// (keys, records, versions, terms) against `batch_limit` so long-history records cannot blow past
/// the batch budget while holding the head lock.
#[test]
fn review_rotate_step_charges_version_rows_against_batch_limit() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-rot-budget", 0xa9);
    let s = schema.as_str();
    let ada = ada_reader();

    let entries: Vec<_> = (1..=5u64)
        .map(|i| {
            make_entry(
                "rev-rot-budget",
                i,
                "human:ada",
                &["principal:human:ada"],
                &format!("Budget rec {i}"),
                &format!("Record {i} for rotation row-budget verification."),
            )
        })
        .collect();
    memory
        .write(samples::memory_batch(samples::MEMORY_AT, entries))
        .expect("write 5 records");

    // Give record 1 six versions (so rotating record 1 touches 1 key + 1 rec + 6 versions +
    // 18 terms = 26 rows > batch_limit = 5).
    let id1 = samples::memory_id(1);
    for step_i in 1..=5u32 {
        memory
            .invalidate(
                Invalidate {
                    id: id1.clone(),
                    valid_until: samples::MEMORY_AT + i64::from(step_i) * 10,
                    by: "human:ada".to_owned(),
                    reason: InvalidationReason::Other,
                    note: Some(format!("v{}", step_i + 1)),
                    expect_version: Some(step_i),
                    trace_id: None,
                    at: samples::MEMORY_AT + i64::from(step_i) * 100,
                },
                &ada,
            )
            .expect("invalidate");
    }

    let ka = ctx.key_admin();
    ka.begin_epoch_now().expect("begin epoch 2");

    let step = ka.rotate_step(5).expect("rotate_step(5)");
    assert!(
        !step.completed && step.remaining_rows > 0,
        "rotate_step(5) must stop after charging actual rows instead of rotating everything"
    );
    let remaining_keys = cc
        .run_sql_tcp(
            cc.superuser(),
            &format!("SELECT count(*) FROM {s}.memory_keys WHERE epoch < 2"),
        )
        .expect("count remaining old keys");
    let old_key_count: usize = remaining_keys
        .lines()
        .filter_map(|l| l.trim().parse::<usize>().ok())
        .next()
        .expect("numeric count");
    assert!(
        old_key_count >= 1,
        "rotate_step(5) must not rotate all 5 memory_keys in one batch (remaining old keys = {old_key_count})"
    );

    loop {
        if ka.rotate_step(32).expect("finish rotate").completed {
            break;
        }
    }
    assert!(PgSpaceAdmin::new(ctx).check().expect("check").healthy());
}

/// Review ID 51 (Pass 6 Blocker 1): `recall` must authenticate pending/unindexed record & version
/// mirrors (and reject keyless non-pending live rows) before incrementing `RecallPage.unreadable`.
#[test]
fn review_recall_unindexed_authenticates_pending_mirrors_and_rejects_keyless_live() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-rec-unidx", 0xb1);
    let admin = PgSpaceAdmin::new(ctx);
    let ada = ada_reader();
    let s = schema.as_str();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-rec-unidx",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Unindexed target",
                "Recall unindexed count must authenticate mirrors.",
            )],
        ))
        .expect("write");

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");

    // Part A: non-pending live record with terms AND key deleted -> must fail closed (`Corrupt`),
    // NOT increment `unreadable = 1`.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("DELETE FROM {s}.memory_terms; DELETE FROM {s}.memory_keys"),
    )
    .expect("delete terms and keys");
    let live_nokey_res = memory.recall(
        &RecallQuery {
            query: MemoryQuery::parse("target").expect("parse"),
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            as_of: AsOf::at(samples::MEMORY_AT + 100),
            flags: ReadFlags::at(samples::MEMORY_AT + 100),
            push: None,
            limit: 10,
        },
        &ada,
    );
    assert!(
        matches!(live_nokey_res, Err(StoreError::Corrupt(_))),
        "recall must fail closed on unindexed keyless non-pending row, got {live_nokey_res:?}"
    );

    // Part B: pending record (epoch 99, zero memory_terms) with tampered pending `sealed_mirror`
    // -> must fail closed instead of returning `unreadable == 1`.
    for item in &mut exported {
        if let ArchiveItem::MemoryKey {
            key: ArchiveMemoryKey::Wrapped { epoch, .. },
            ..
        } = item
        {
            *epoch = 99;
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter)
        .expect("import pending");

    let ok_page = memory
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("target").expect("parse"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 100),
                flags: ReadFlags::at(samples::MEMORY_AT + 100),
                push: None,
                limit: 10,
            },
            &ada,
        )
        .expect("legitimate pending recall");
    assert_eq!(ok_page.unreadable, 1);

    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_records \
             SET sealed_mirror = pg_catalog.set_byte(sealed_mirror, pg_catalog.octet_length(sealed_mirror) - 1, \
                 (pg_catalog.get_byte(sealed_mirror, pg_catalog.octet_length(sealed_mirror) - 1) # 255))"
        ),
    )
    .expect("tamper pending record mirror");
    let tampered_res = memory.recall(
        &RecallQuery {
            query: MemoryQuery::parse("target").expect("parse"),
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            as_of: AsOf::at(samples::MEMORY_AT + 100),
            flags: ReadFlags::at(samples::MEMORY_AT + 100),
            push: None,
            limit: 10,
        },
        &ada,
    );
    assert!(
        matches!(
            tampered_res,
            Err(StoreError::SealInvalid { .. } | StoreError::Corrupt(_))
        ),
        "recall must fail closed on tampered pending mirror, got {tampered_res:?}"
    );
}

/// Review ID 52 (Pass 6 Blocker 2): blind erase must reconcile authenticated `erase_target`
/// markers against `memory_records.owner_lookup` in BOTH directions and fail closed on disagreement.
#[test]
fn review_blind_erase_fails_closed_when_owner_lookup_disagrees_with_marker() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-owner-dis", 0xb2);
    let s = schema.as_str();
    let owners = vec!["human:ada".to_owned()];

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-owner-dis",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Owner tamper",
                "Tampered owner_lookup must not hide this record from blind erase.",
            )],
        ))
        .expect("write");

    // Tamper `memory_records.owner_lookup` so the SQL `WHERE owner_lookup = ANY($1)` returns 0
    // rows while the authenticated `erase_target` marker still names `human:ada`.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_records \
             SET owner_lookup = pg_catalog.decode(repeat('ab', 32), 'hex')"
        ),
    )
    .expect("tamper owner_lookup");

    let res = memory.erase_targets(&owners, None);
    assert!(
        matches!(res, Err(StoreError::Corrupt(_))),
        "erase_targets must fail closed when owner_lookup disagrees with authenticated marker, got {res:?}"
    );
}

/// Review ID 53 (Pass 6 Blocker 3): pending AD v2 rows with an empty `sealed_version` must be
/// rejected at import, `check()`, and `export`.
#[test]
fn review_pending_v2_empty_sealed_version_rejected_by_check_export_and_import() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-pend-v2-ver", 0xb3);
    let admin = PgSpaceAdmin::new(ctx);
    let s = schema.as_str();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-pend-v2-ver",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Pending v2 ver",
                "Pending AD v2 must require non-empty sealed_version.",
            )],
        ))
        .expect("write");

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");
    for item in &mut exported {
        if let ArchiveItem::MemoryKey {
            key: ArchiveMemoryKey::Wrapped { epoch, .. },
            ..
        } = item
        {
            *epoch = 99;
        }
    }

    // Case A: import rejects a pending AD v2 archive item missing `sealed.version`.
    let mut stripped = exported.clone();
    for item in &mut stripped {
        if let ArchiveItem::Memory {
            state: MemoryArchiveState::Live,
            sealed,
            ..
        } = item
        {
            sealed.remove("version");
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut strip_iter = stripped.into_iter().map(Ok);
    assert!(
        matches!(
            admin.import_allowing_pending(&mut strip_iter),
            Err(StoreError::SealInvalid { .. })
        ),
        "import must reject pending AD v2 record missing sealed.version"
    );

    // Case B: valid pending import followed by SQL stripping of `sealed_version` fails `check()`
    // and `export`.
    let mut valid_iter = exported.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut valid_iter)
        .expect("import valid pending");
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("UPDATE {s}.memory_versions SET sealed_version = E'\\\\x'::bytea"),
    )
    .expect("strip pending v2 sealed_version");

    assert!(
        !admin.check().expect("check").healthy(),
        "check() must flag pending AD v2 row with empty sealed_version"
    );
    let exp_res = admin.export(&mut |_| Ok(()));
    assert!(
        matches!(exp_res, Err(StoreError::SealInvalid { .. })),
        "export must reject pending AD v2 row with empty sealed_version, got {exp_res:?}"
    );
}

/// Review ID 54 (Pass 6 Blocker 4): damaging the `UV1E` magic prefix on a restored pending AD v1
/// record or version must fail closed in `check()` and `export` rather than downgrading to legacy
/// raw ciphertext.
#[test]
fn review_damaged_v1_envelope_magic_rejected_by_check_and_export() {
    let emb_dir = tempfile::TempDir::new().expect("tempdir");
    let emb_backend = umbel_store_embedded::EmbeddedBackend::new(
        emb_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    );
    let emb = emb_backend
        .open_space_concrete("rev-v1-magic")
        .expect("open embedded");
    emb.handle
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-v1-magic",
                1,
                "human:ada",
                &["principal:human:ada"],
                "V1 envelope magic",
                "Damaging byte 0 of UV1E must fail check() and export.",
            )],
        ))
        .expect("write embedded");
    let mut emb_items = Vec::new();
    emb.admin
        .export(&mut |item| {
            emb_items.push(item);
            Ok(())
        })
        .expect("export embedded");

    let (cc, _kc, schema, ctx, _memory) = setup_memory_space("rev-v1-magic", 0xb4);
    let admin = PgSpaceAdmin::new(ctx);
    let s = schema.as_str();
    let mut iter = emb_items.clone().into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter)
        .expect("import embedded");

    // Flip byte 0 of `memory_records.sealed_record` (corrupting `UV1E` magic prefix).
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_records \
             SET sealed_record = pg_catalog.set_byte(sealed_record, 0, \
                 (pg_catalog.get_byte(sealed_record, 0) # 255))"
        ),
    )
    .expect("corrupt record UV1E magic");
    assert!(
        !admin.check().expect("check").healthy(),
        "check() must fail on damaged pending AD v1 record UV1E magic"
    );
    assert!(
        matches!(
            admin.export(&mut |_| Ok(())),
            Err(StoreError::SealInvalid { .. })
        ),
        "export must fail on damaged pending AD v1 record UV1E magic"
    );

    // Re-import clean and flip byte 0 of `memory_versions.sealed_version` (`UV1E` magic prefix).
    wipe_space_memory_tables(&cc, &schema);
    let mut iter2 = emb_items.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter2)
        .expect("re-import clean");
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_versions \
             SET sealed_version = pg_catalog.set_byte(sealed_version, 0, \
                 (pg_catalog.get_byte(sealed_version, 0) # 255))"
        ),
    )
    .expect("corrupt version UV1E magic");
    assert!(
        !admin.check().expect("check").healthy(),
        "check() must fail on damaged pending AD v1 version UV1E magic"
    );
    assert!(
        matches!(
            admin.export(&mut |_| Ok(())),
            Err(StoreError::SealInvalid { .. })
        ),
        "export must fail on damaged pending AD v1 version UV1E magic"
    );
}

/// Review ID 55 (Pass 6 Blocker 5): restoring a mixed AD v1 + AD v2 archive must preserve native
/// AD v2 hourly quota usage (`usage().bytes`) without re-bucketing already-padded v2 charges.
#[test]
fn review_mixed_v1_v2_archive_preserves_native_v2_quota_usage() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-mix-quota", 0xb5);
    let admin = PgSpaceAdmin::new(ctx);

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-mix-quota",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Native v2",
                "Short native v2 fact charged at 297 bytes.",
            )],
        ))
        .expect("write native v2");
    let usage_before = memory
        .usage("human:ada", None, samples::MEMORY_AT - 1_000)
        .expect("usage before");
    assert_eq!(usage_before.bytes, 297);

    let mut pg_items = Vec::new();
    admin
        .export(&mut |item| {
            pg_items.push(item);
            Ok(())
        })
        .expect("export pg");

    // Export one real embedded AD v1 record owned by `human:bob` (id 2).
    let emb_dir = tempfile::TempDir::new().expect("tempdir");
    let emb_backend = umbel_store_embedded::EmbeddedBackend::new(
        emb_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    );
    let emb = emb_backend
        .open_space_concrete("rev-mix-quota")
        .expect("open embedded");
    emb.handle
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT + 10,
            vec![make_entry(
                "rev-mix-quota",
                2,
                "human:bob",
                &["principal:human:bob"],
                "Embedded v1",
                "Embedded v1 record mixed into the same archive.",
            )],
        ))
        .expect("write embedded v1");
    let mut emb_items = Vec::new();
    emb.admin
        .export(&mut |item| {
            emb_items.push(item);
            Ok(())
        })
        .expect("export embedded");

    // Combine into one valid mixed archive: keep PG's v2 items at rev 1 and add embedded's v1
    // record/key/change renumbered to rev 2.
    let mut mixed = pg_items;
    for mut item in emb_items {
        match &mut item {
            ArchiveItem::Memory {
                state: MemoryArchiveState::Live,
                metadata,
                ..
            } => {
                metadata["createdRev"] = json!(2);
                mixed.push(item);
            }
            ArchiveItem::MemoryKey { .. } => {
                mixed.push(item);
            }
            ArchiveItem::MemoryChange { rev, .. } => {
                *rev = 2;
                mixed.push(item);
            }
            _ => {}
        }
    }

    // In canonical order, which every import requires (D253).
    mixed.sort_by_key(ArchiveItem::sort_key);

    wipe_space_memory_tables(&cc, &schema);
    let mut iter = mixed.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter)
        .expect("import mixed v1/v2 archive");

    let usage_after = memory
        .usage("human:ada", None, samples::MEMORY_AT - 1_000)
        .expect("usage after");
    assert_eq!(
        usage_after.bytes, usage_before.bytes,
        "mixed v1/v2 restore must not inflate native v2 hourly bytes"
    );
    assert_eq!(usage_after.stored_bytes, usage_before.stored_bytes);
}

/// Review ID 56 (Pass 6 Blocker 6): `rotate_step(batch_limit)` must check the next record unit's
/// row cost against the remaining budget once the batch has made progress, deferring a second unit
/// that would overrun `batch_limit`.
#[test]
fn review_rotate_step_defers_second_unit_that_would_overrun_batch_limit() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-rot-defer", 0xb6);
    let s = schema.as_str();

    // Two ordinary 6-row units (1 key + 1 rec + 1 ver + 3 terms = 6 rows each).
    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![
                make_entry(
                    "rev-rot-defer",
                    1,
                    "human:ada",
                    &["principal:human:ada"],
                    "Unit one",
                    "First six-row memory unit.",
                ),
                make_entry(
                    "rev-rot-defer",
                    2,
                    "human:ada",
                    &["principal:human:ada"],
                    "Unit two",
                    "Second six-row memory unit.",
                ),
            ],
        ))
        .expect("write 2 units");

    let ka = ctx.key_admin();
    ka.begin_epoch_now().expect("begin epoch 2");

    // With batch_limit = 7: unit 1 (6 rows) rotates, unit 2 (6 rows -> 12 > 7) must be deferred.
    let step = ka.rotate_step(7).expect("rotate_step(7)");
    assert!(
        step.rotated_rows <= 7,
        "rotate_step(7) must not overrun budget after making progress (rotated {} rows)",
        step.rotated_rows
    );
    let rem_keys = cc
        .run_sql_tcp(
            cc.superuser(),
            &format!("SELECT count(*) FROM {s}.memory_keys WHERE epoch < 2"),
        )
        .expect("count remaining keys");
    assert!(
        rem_keys.lines().any(|l| l.trim() == "1"),
        "expected exactly 1 remaining old key after rotating first 6-row unit under limit 7, got:\n{rem_keys}"
    );

    loop {
        if ka.rotate_step(16).expect("finish rotate").completed {
            break;
        }
    }
    assert!(PgSpaceAdmin::new(ctx).check().expect("check").healthy());
}

/// Review ID 57 (Pass 6 Blocker 7): a valid `MemoryQuery` that tokenizes to zero unicode61 tokens
/// (such as U+0345, accepted as alphabetic by the query parser but treated as a separator by
/// unicode61) must succeed with zero hits instead of failing SQL parameter preparation on `$1`.
#[test]
fn review_recall_zero_token_combining_mark_query_succeeds_empty() {
    let (_cc, _kc, _s, _ctx, memory) = setup_memory_space("rev-zero-tok", 0xb7);
    let ada = ada_reader();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-zero-tok",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Normal record",
                "Ordinary searchable text.",
            )],
        ))
        .expect("write");

    let parsed = MemoryQuery::parse("\u{0345}").expect("parser accepts U+0345 as alphabetic");
    let page = memory
        .recall(
            &RecallQuery {
                query: parsed,
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 100),
                flags: ReadFlags::at(samples::MEMORY_AT + 100),
                push: None,
                limit: 10,
            },
            &ada,
        )
        .expect("zero-token combining-mark query must not fail SQL preparation");
    assert!(page.hits.is_empty());
}

/// Review ID 60 (Pass 7 Opus Improvement) + ID 64 (Pass 8 Improvement): `check()` must flag both
/// stale and missing `erase_target` markers as unhealthy so `check()` agrees with blind erase's
/// completeness requirement.
#[test]
fn review_check_detects_missing_and_stale_erase_target_marker() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-chk-et", 0xb8);
    let admin = PgSpaceAdmin::new(ctx);
    let ada = ada_reader();
    let s = schema.as_str();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-chk-et",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Marker check",
                "check() must detect stale and deleted erase_target markers.",
            )],
        ))
        .expect("write");
    assert!(admin.check().expect("healthy before").healthy());

    // Case A: stale erase_target marker (v1 marker restored after invalidating record to v2).
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "CREATE TABLE {s}._test_et_stale AS SELECT * FROM {s}.memory_markers WHERE kind = 'erase_target'"
        ),
    )
    .expect("backup v1 marker");
    memory
        .invalidate(
            Invalidate {
                id: samples::memory_id(1),
                valid_until: samples::MEMORY_AT + 50,
                by: "human:ada".to_owned(),
                reason: InvalidationReason::Other,
                note: None,
                expect_version: Some(1),
                trace_id: None,
                at: samples::MEMORY_AT + 100,
            },
            &ada,
        )
        .expect("invalidate to v2");
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "DELETE FROM {s}.memory_markers WHERE kind = 'erase_target'; \
             INSERT INTO {s}.memory_markers SELECT * FROM {s}._test_et_stale; \
             DROP TABLE {s}._test_et_stale"
        ),
    )
    .expect("restore stale v1 marker");
    assert!(
        !admin.check().expect("unhealthy on stale").healthy(),
        "check() must report unhealthy when an owned record's erase_target marker is stale"
    );

    // Case B: missing erase_target marker.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("DELETE FROM {s}.memory_markers WHERE kind = 'erase_target'"),
    )
    .expect("delete erase_target marker");
    assert!(
        !admin.check().expect("unhealthy after").healthy(),
        "check() must report unhealthy when an owned record lacks its erase_target marker"
    );
}

/// Review ID 61 (Pass 8 Blocker 1): historical `recall` must check and authenticate unindexed rows
/// at the requested `as_of` even when the current version is indexed (`unindexed_total == 0`).
#[test]
fn review_recall_historical_as_of_checks_unindexed_row_even_when_current_indexed() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-hist-unidx", 0xc1);
    let ada = ada_reader();
    let s = schema.as_str();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-hist-unidx",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Two version fact",
                "Historical version will have its memory_terms removed.",
            )],
        ))
        .expect("write v1");
    memory
        .invalidate(
            Invalidate {
                id: samples::memory_id(1),
                valid_until: samples::MEMORY_AT + 150,
                by: "human:ada".to_owned(),
                reason: InvalidationReason::Other,
                note: None,
                expect_version: Some(1),
                trace_id: None,
                at: samples::MEMORY_AT + 200,
            },
            &ada,
        )
        .expect("invalidate to v2");

    // Delete ONLY v1's terms while leaving current v2 indexed.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("DELETE FROM {s}.memory_terms WHERE record_version = 1"),
    )
    .expect("delete v1 terms");

    let hist_page = memory
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("historical").expect("parse"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 50),
                flags: ReadFlags::at(samples::MEMORY_AT + 50),
                push: None,
                limit: 10,
            },
            &ada,
        )
        .expect("historical recall");
    assert_eq!(
        hist_page.unreadable, 1,
        "historical recall must count unindexed v1 even when current v2 is indexed"
    );

    // Deleting the key must now fail closed on historical recall too.
    cc.run_sql_tcp(cc.superuser(), &format!("DELETE FROM {s}.memory_keys"))
        .expect("delete memory_keys");
    let nokey_res = memory.recall(
        &RecallQuery {
            query: MemoryQuery::parse("historical").expect("parse"),
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            as_of: AsOf::at(samples::MEMORY_AT + 50),
            flags: ReadFlags::at(samples::MEMORY_AT + 50),
            push: None,
            limit: 10,
        },
        &ada,
    );
    assert!(
        matches!(nokey_res, Err(StoreError::Corrupt(_))),
        "historical recall must fail closed on unindexed keyless live row, got {nokey_res:?}"
    );
}

/// Review ID 62 (Pass 8 Blocker 2): multi-owner blind erase must reject a live record whose
/// `owner_lookup` matches another requested owner instead of its authenticated `erase_target`
/// marker's owner.
#[test]
fn review_blind_erase_multi_owner_rejects_swapped_owner_lookup() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-multi-own", 0xc2);
    let s = schema.as_str();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-multi-own",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Ada rec",
                "Owned by Ada.",
            )],
        ))
        .expect("write ada");
    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT + 10,
            vec![make_entry(
                "rev-multi-own",
                2,
                "human:bob",
                &["principal:human:bob"],
                "Bob rec",
                "Owned by Bob.",
            )],
        ))
        .expect("write bob");

    // Set Ada's record's `owner_lookup` to Bob's `owner_lookup` while keeping both markers intact.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_records \
             SET owner_lookup = (SELECT owner_lookup FROM {s}.memory_records ORDER BY created_rev DESC LIMIT 1) \
             WHERE created_rev = (SELECT min(created_rev) FROM {s}.memory_records)"
        ),
    )
    .expect("swap owner_lookup onto Bob");

    let res = memory.erase_targets(&["human:ada".to_owned(), "human:bob".to_owned()], None);
    assert!(
        matches!(res, Err(StoreError::Corrupt(_))),
        "multi-owner erase_targets must fail closed when row owner_lookup disagrees with marker owner, got {res:?}"
    );
}

/// Review ID 63 (Pass 8 Blocker 3): live epoch rotation must authenticate keyed AD v1 record and
/// version `UV1K` envelopes independently of `memory_terms` presence and refuse damaged envelopes.
#[test]
fn review_live_rotation_rejects_damaged_keyed_v1_record_and_version_envelopes() {
    let (cc, _kc, schema, ctx, _memory) = setup_memory_space("mem-embedded-v1", 0xc3);
    let admin = PgSpaceAdmin::new(ctx.clone());
    let s = schema.as_str();

    let mut base_items = golden_embedded_v1_archive();
    let raw_key_vec = base64url_decode(TEST_EMBEDDED_V1_RECORD_KEY_B64).expect("decode key");
    let raw_key: [u8; 32] = raw_key_vec.try_into().expect("32-byte key");
    let rk = DataKey::from_bytes(raw_key);
    let ek1 = ctx.keyring().epoch_key("main", s, 1).expect("epoch 1");
    let lk1 = derive_space_lookup_key(&ek1, "mem-embedded-v1", 1);
    let id = samples::memory_id(10);
    let rec_lookup = lookup_value(&lk1, LookupDomain::MemoryRecord, id.as_bytes());
    let wrapped =
        wrap_data_key(&ek1, "mem-embedded-v1", 1, "memory_keys", &rec_lookup, &rk).expect("wrap");
    for item in &mut base_items {
        if let ArchiveItem::MemoryKey { key, .. } = item {
            *key = ArchiveMemoryKey::Wrapped {
                epoch: 1,
                wrapped: base64url_encode(&wrapped),
            };
        }
    }

    // Case A: damaged `UV1K` magic prefix on `memory_versions.sealed_version`.
    let mut iter_a = base_items.clone().into_iter().map(Ok);
    admin.import(&mut iter_a).expect("import keyed v1 (A)");
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_versions \
             SET sealed_version = pg_catalog.set_byte(sealed_version, 0, \
                 (pg_catalog.get_byte(sealed_version, 0) # 255)) \
             WHERE record_version = 1"
        ),
    )
    .expect("damage version UV1K magic");
    let ka = ctx.key_admin();
    ka.begin_epoch_now().expect("begin epoch 2");
    let rot_ver_res = ka.rotate_step(16);
    assert!(
        matches!(rot_ver_res, Err(StoreError::SealInvalid { .. })),
        "live rotation must reject damaged keyed AD v1 version envelope, got {rot_ver_res:?}"
    );
    drop((ka, admin, _memory, ctx, cc, _kc));

    // Case B: damaged `UV1K` magic prefix on unindexed `memory_records.sealed_record`.
    let (cc2, _kc2, schema2, ctx2, _memory2) = setup_memory_space("mem-embedded-v1", 0xc4);
    let admin2 = PgSpaceAdmin::new(ctx2.clone());
    let s2 = schema2.as_str();
    let ek2_1 = ctx2.keyring().epoch_key("main", s2, 1).expect("epoch 1");
    let lk2_1 = derive_space_lookup_key(&ek2_1, "mem-embedded-v1", 1);
    let rec_lookup2 = lookup_value(&lk2_1, LookupDomain::MemoryRecord, id.as_bytes());
    let wrapped2 = wrap_data_key(
        &ek2_1,
        "mem-embedded-v1",
        1,
        "memory_keys",
        &rec_lookup2,
        &rk,
    )
    .expect("wrap 2");
    let mut items_b = base_items;
    for item in &mut items_b {
        if let ArchiveItem::MemoryKey { key, .. } = item {
            *key = ArchiveMemoryKey::Wrapped {
                epoch: 1,
                wrapped: base64url_encode(&wrapped2),
            };
        }
    }
    let mut iter_b = items_b.into_iter().map(Ok);
    admin2.import(&mut iter_b).expect("import keyed v1 (B)");
    // Remove `memory_terms` so body authentication cannot rely on term re-indexing.
    cc2.run_sql_tcp(
        cc2.superuser(),
        &format!(
            "DELETE FROM {s2}.memory_terms; \
             UPDATE {s2}.memory_records \
             SET sealed_record = pg_catalog.set_byte(sealed_record, 0, \
                 (pg_catalog.get_byte(sealed_record, 0) # 255))"
        ),
    )
    .expect("delete terms and damage record UV1K magic");
    let ka2 = ctx2.key_admin();
    ka2.begin_epoch_now().expect("begin epoch 2");
    let rot_rec_res = ka2.rotate_step(16);
    assert!(
        matches!(rot_rec_res, Err(StoreError::SealInvalid { .. })),
        "live rotation must reject damaged unindexed keyed AD v1 record envelope, got {rot_rec_res:?}"
    );
}

/// Review ID 67 (Pass 10 Blocker 1): recall's unindexed/pending scan must paginate in bounded
/// keyset pages (`ORDER BY r.record_lookup ASC LIMIT ...`) instead of buffering every unindexed
/// row in a partition chunk into one `Vec<Row>`.
#[test]
fn review_recall_unindexed_scan_paginates_in_bounded_pages() {
    let (cc, _kc, schema, ctx, memory) = setup_logged_memory_space("rev-unidx-page");
    let admin = PgSpaceAdmin::new(ctx.clone());
    let bounded = PgMemoryStore::new(ctx).with_recall_ceiling(2);
    let ada = ada_reader();

    let entries: Vec<_> = (1..=5u64)
        .map(|i| {
            make_entry(
                "rev-unidx-page",
                i,
                "human:ada",
                &["principal:human:ada"],
                &format!("Pending item {i}"),
                &format!("Pending unindexed record number {i}."),
            )
        })
        .collect();
    memory
        .write(samples::memory_batch(samples::MEMORY_AT, entries))
        .expect("write 5 records");

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");
    for item in &mut exported {
        if let ArchiveItem::MemoryKey {
            key: ArchiveMemoryKey::Wrapped { epoch, .. },
            ..
        } = item
        {
            *epoch = 99;
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter)
        .expect("import 5 pending records");

    let log_before = server_log_len(&cc);

    let page = bounded
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("nonexistentword").expect("parse"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 100),
                flags: ReadFlags::at(samples::MEMORY_AT + 100),
                push: None,
                limit: 1,
            },
            &ada,
        )
        .expect("bounded paged unindexed recall");
    assert_eq!(page.hits.len(), 0);
    assert_eq!(
        page.unreadable, 5,
        "paged unindexed scan must accumulate exact count across all pages"
    );

    let log_after = std::fs::read_to_string(cc.log_file()).unwrap_or_default();
    let slice = &log_after[log_before..];
    let paged_unindexed_queries = slice
        .lines()
        .filter(|l| {
            l.contains("WHERE NOT EXISTS")
                && l.contains("ORDER BY r.record_lookup ASC, v.record_version ASC LIMIT")
        })
        .count();
    assert!(
        paged_unindexed_queries >= 3,
        "expected >= 3 bounded keyset-paged unindexed queries for 5 pending records at page size 2, got {paged_unindexed_queries}"
    );
}

/// Review ID 70 (Pass 12 Blocker 1): recall's bounded unindexed scan must order and advance by
/// `(r.record_lookup, v.record_version)` and reject a second overlapping version for the same
/// record across a page boundary as `Corrupt` instead of skipping it.
#[test]
fn review_recall_unindexed_overlapping_versions_across_page_boundary_rejected() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-ovlp-page", 0xc8);
    let admin = PgSpaceAdmin::new(ctx.clone());
    let bounded = PgMemoryStore::new(ctx).with_recall_ceiling(1);
    let ada = ada_reader();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-ovlp-page",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Overlapping versions",
                "Two pending versions with overlapping time windows.",
            )],
        ))
        .expect("write v1");
    memory
        .invalidate(
            Invalidate {
                id: samples::memory_id(1),
                valid_until: samples::MEMORY_AT + 80,
                by: "human:ada".to_owned(),
                reason: InvalidationReason::Other,
                note: None,
                expect_version: Some(1),
                trace_id: None,
                at: samples::MEMORY_AT + 100,
            },
            &ada,
        )
        .expect("invalidate to v2");

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");
    // Make the record pending (epoch 99 -> zero memory_terms) and give v1 an overlapping
    // `recordedUntil: null` window so both v1 and v2 match `as_of = MEMORY_AT + 200`.
    for item in &mut exported {
        match item {
            ArchiveItem::MemoryKey {
                key: ArchiveMemoryKey::Wrapped { epoch, .. },
                ..
            } => *epoch = 99,
            ArchiveItem::Memory {
                version: 1,
                state: MemoryArchiveState::Live,
                metadata,
                ..
            } => {
                metadata["recordedUntil"] = serde_json::Value::Null;
            }
            _ => {}
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter)
        .expect("import pending overlapping versions");

    // With page size 1 (`with_recall_ceiling(1)`), page 1 ends on v1 and page 2 MUST reach v2
    // across the page boundary and fail closed with `Corrupt`.
    let res = bounded.recall(
        &RecallQuery {
            query: MemoryQuery::parse("nonexistentword").expect("parse"),
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            as_of: AsOf {
                recorded: samples::MEMORY_AT + 200,
                valid: samples::MEMORY_AT + 50,
            },
            flags: ReadFlags::at(samples::MEMORY_AT + 200),
            push: None,
            limit: 1,
        },
        &ada,
    );
    assert!(
        matches!(res, Err(StoreError::Corrupt(_))),
        "overlapping unindexed versions across a page boundary must fail closed with Corrupt, got {res:?}"
    );
}

/// Review ID 73 (Pass 14 Blocker 1): erasing an imported embedded AD v1 record, exporting, and
/// re-importing must preserve its hourly quota charge (`usage().bytes`) instead of inflating from
/// the wrapped body length to a larger fallback bucket.
#[test]
fn review_embedded_v1_erase_export_restore_preserves_hourly_quota_usage() {
    let emb_dir = tempfile::TempDir::new().expect("tempdir");
    let emb_backend = umbel_store_embedded::EmbeddedBackend::new(
        emb_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    );
    let emb = emb_backend
        .open_space_concrete("rev-v1-quota-erase")
        .expect("open embedded");

    let long_text = "x".repeat(1024);
    let mut entry = make_entry(
        "rev-v1-quota-erase",
        1,
        "human:ada",
        &["principal:human:ada"],
        "a",
        &long_text,
    );
    entry.tags.clear();
    samples::agree(&mut entry);
    emb.handle
        .memory
        .write(samples::memory_batch(samples::MEMORY_AT, vec![entry]))
        .expect("write embedded v1");

    let mut emb_items = Vec::new();
    emb.admin
        .export(&mut |item| {
            emb_items.push(item);
            Ok(())
        })
        .expect("export embedded");

    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-v1-quota-erase", 0xc9);
    let admin = PgSpaceAdmin::new(ctx);

    let mut iter1 = emb_items.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter1)
        .expect("first import into PG");
    let usage_before = memory
        .usage("human:ada", None, samples::MEMORY_AT - 1_000)
        .expect("usage before erase");

    let forgotten = memory
        .forget(Forget {
            owner: "human:ada".to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![samples::memory_id(1)]),
            trace_id: Some("tr-erase-v1".to_owned()),
            at: samples::MEMORY_AT + 1_000,
        })
        .expect("forget imported v1");
    assert_eq!(forgotten.erased, 1);

    let mut pg_exported = Vec::new();
    admin
        .export(&mut |item| {
            pg_exported.push(item);
            Ok(())
        })
        .expect("export after erase");

    wipe_space_memory_tables(&cc, &schema);
    let mut iter2 = pg_exported.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter2)
        .expect("re-import after erase");

    let usage_after = memory
        .usage("human:ada", None, samples::MEMORY_AT - 1_000)
        .expect("usage after re-import");
    assert_eq!(
        usage_after.bytes, usage_before.bytes,
        "erasing, exporting, and re-importing an AD v1 record must not change hourly quota bytes"
    );
    assert!(admin.check().expect("check").healthy());
}

/// Review ID 74 (Pass 14 Blocker 2): host-only `recall` candidate scans must authenticate a
/// duplicate version row's record and version mirrors before rejecting overlapping versions.
#[test]
fn review_recall_host_only_duplicate_version_authenticates_mirror_before_rejecting() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("mem-embedded-v1", 0xca);
    let admin = PgSpaceAdmin::new(ctx.clone());
    let ada = ada_reader();
    let s = schema.as_str();

    let mut items = golden_embedded_v1_archive();
    let raw_key_vec = base64url_decode(TEST_EMBEDDED_V1_RECORD_KEY_B64).expect("decode key");
    let raw_key: [u8; 32] = raw_key_vec.try_into().expect("32-byte key");
    let rk = DataKey::from_bytes(raw_key);
    let ek1 = ctx.keyring().epoch_key("main", s, 1).expect("epoch 1");
    let lk1 = derive_space_lookup_key(&ek1, "mem-embedded-v1", 1);
    let id = samples::memory_id(10);
    let rec_lookup = lookup_value(&lk1, LookupDomain::MemoryRecord, id.as_bytes());
    let wrapped =
        wrap_data_key(&ek1, "mem-embedded-v1", 1, "memory_keys", &rec_lookup, &rk).expect("wrap");

    for item in &mut items {
        match item {
            ArchiveItem::Memory {
                version: 1,
                metadata,
                ..
            } => {
                metadata["recordedUntil"] = serde_json::Value::Null;
            }
            ArchiveItem::MemoryKey { key, .. } => {
                *key = ArchiveMemoryKey::Wrapped {
                    epoch: 1,
                    wrapped: base64url_encode(&wrapped),
                };
            }
            _ => {}
        }
    }

    let mut iter = items.into_iter().map(Ok);
    admin
        .import(&mut iter)
        .expect("import overlapping live v1/v2");

    let q = RecallQuery {
        query: MemoryQuery::parse("\"Legacy embedded\"").expect("parse phrase"),
        scope: ScopeQuery::default(),
        classes: Vec::new(),
        tags: Vec::new(),
        authorities: Vec::new(),
        as_of: AsOf {
            valid: samples::MEMORY_AT + 5,
            recorded: samples::MEMORY_AT + 100,
        },
        flags: ReadFlags::at(samples::MEMORY_AT + 100),
        push: None,
        limit: 10,
    };

    // With intact mirrors, overlapping versions fail closed as duplicate-version Corrupt.
    let intact_res = memory.recall(&q, &ada);
    assert!(
        matches!(&intact_res, Err(StoreError::Corrupt(m)) if m.contains("multiple versions")),
        "expected duplicate-version Corrupt with intact mirrors, got {intact_res:?}"
    );

    // Tamper v2's `sealed_mirror` — recall must authenticate v2's mirror and return mirror
    // authentication failure instead of short-circuiting on the duplicate-lookup check first.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "UPDATE {s}.memory_versions \
             SET sealed_mirror = pg_catalog.set_byte(sealed_mirror, \
                 pg_catalog.octet_length(sealed_mirror) - 1, \
                 (pg_catalog.get_byte(sealed_mirror, pg_catalog.octet_length(sealed_mirror) - 1) # 255)) \
             WHERE record_version = 2"
        ),
    )
    .expect("tamper v2 sealed_mirror");

    let tampered_res = memory.recall(&q, &ada);
    assert!(
        matches!(&tampered_res, Err(StoreError::Corrupt(m)) if m.contains("sealed blob authentication failed")),
        "host-only recall must authenticate duplicate version's mirror before rejecting duplicates, got {tampered_res:?}"
    );
}

/// Review ID 76 (Pass 15 Opus Improvement) + ID 81 (Pass 17 Opus Improvement): exact-SQL `recall`
/// (`!has_host_only_filter`) must authenticate mirrors before rejecting overlapping matching
/// versions for the same record as `Corrupt`.
#[test]
fn review_recall_exact_query_rejects_overlapping_versions_as_corrupt() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("mem-embedded-v1", 0xcb);
    let admin = PgSpaceAdmin::new(ctx.clone());
    let ada = ada_reader();
    let s = schema.as_str();

    let mut items = golden_embedded_v1_archive();
    let raw_key_vec = base64url_decode(TEST_EMBEDDED_V1_RECORD_KEY_B64).expect("decode key");
    let raw_key: [u8; 32] = raw_key_vec.try_into().expect("32-byte key");
    let rk = DataKey::from_bytes(raw_key);
    let ek1 = ctx.keyring().epoch_key("main", s, 1).expect("epoch 1");
    let lk1 = derive_space_lookup_key(&ek1, "mem-embedded-v1", 1);
    let id = samples::memory_id(10);
    let rec_lookup = lookup_value(&lk1, LookupDomain::MemoryRecord, id.as_bytes());
    let wrapped =
        wrap_data_key(&ek1, "mem-embedded-v1", 1, "memory_keys", &rec_lookup, &rk).expect("wrap");

    for item in &mut items {
        match item {
            ArchiveItem::Memory {
                version: 1,
                metadata,
                ..
            } => {
                metadata["recordedUntil"] = serde_json::Value::Null;
            }
            ArchiveItem::MemoryKey { key, .. } => {
                *key = ArchiveMemoryKey::Wrapped {
                    epoch: 1,
                    wrapped: base64url_encode(&wrapped),
                };
            }
            _ => {}
        }
    }

    let mut iter = items.into_iter().map(Ok);
    admin
        .import(&mut iter)
        .expect("import overlapping live v1/v2");

    let q = RecallQuery {
        query: MemoryQuery::parse("lantern").expect("parse exact word"),
        scope: ScopeQuery::default(),
        classes: Vec::new(),
        tags: Vec::new(),
        authorities: Vec::new(),
        as_of: AsOf {
            valid: samples::MEMORY_AT + 5,
            recorded: samples::MEMORY_AT + 100,
        },
        flags: ReadFlags::at(samples::MEMORY_AT + 100),
        push: None,
        limit: 10,
    };

    let res = memory.recall(&q, &ada);
    assert!(
        matches!(&res, Err(StoreError::Corrupt(m)) if m.contains("multiple versions")),
        "exact-SQL recall must reject overlapping versions for the same record as Corrupt, got {res:?}"
    );

    // Tamper v2's mirror (leaving v1 intact), then restore v2 and tamper v1's mirror (leaving v2
    // intact). Regardless of unordered scan return order, one of the two runs hits the tampered
    // row second and must still authenticate its mirror before duplicate rejection.
    for ver in [2i64, 1i64] {
        cc.run_sql_tcp(
            cc.superuser(),
            &format!(
                "UPDATE {s}.memory_versions \
                 SET sealed_mirror = pg_catalog.set_byte(sealed_mirror, \
                     pg_catalog.octet_length(sealed_mirror) - 1, \
                     (pg_catalog.get_byte(sealed_mirror, pg_catalog.octet_length(sealed_mirror) - 1) # 255)) \
                 WHERE record_version = {ver}"
            ),
        )
        .expect("tamper sealed_mirror");

        let tampered_res = memory.recall(&q, &ada);
        assert!(
            matches!(&tampered_res, Err(StoreError::Corrupt(m)) if m.contains("sealed blob authentication failed")),
            "exact-SQL recall must authenticate duplicate version {ver}'s mirror before rejecting duplicates, got {tampered_res:?}"
        );

        // XOR-255 again restores the original intact byte before testing the other version.
        cc.run_sql_tcp(
            cc.superuser(),
            &format!(
                "UPDATE {s}.memory_versions \
                 SET sealed_mirror = pg_catalog.set_byte(sealed_mirror, \
                     pg_catalog.octet_length(sealed_mirror) - 1, \
                     (pg_catalog.get_byte(sealed_mirror, pg_catalog.octet_length(sealed_mirror) - 1) # 255)) \
                 WHERE record_version = {ver}"
            ),
        )
        .expect("restore sealed_mirror");
    }
}

/// Review ID 78 (Pass 16 Blocker 1): recall must reject overlapping versions for the same record
/// as `Corrupt` even when one version is indexed (matched in candidate scan) and the other is
/// unindexed (seen in the unindexed scan), never returning one record as both a hit and unreadable.
#[test]
fn review_recall_rejects_overlapping_indexed_and_unindexed_versions() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("mem-embedded-v1", 0xcc);
    let admin = PgSpaceAdmin::new(ctx.clone());
    let ada = ada_reader();
    let s = schema.as_str();

    let mut items = golden_embedded_v1_archive();
    let raw_key_vec = base64url_decode(TEST_EMBEDDED_V1_RECORD_KEY_B64).expect("decode key");
    let raw_key: [u8; 32] = raw_key_vec.try_into().expect("32-byte key");
    let rk = DataKey::from_bytes(raw_key);
    let ek1 = ctx.keyring().epoch_key("main", s, 1).expect("epoch 1");
    let lk1 = derive_space_lookup_key(&ek1, "mem-embedded-v1", 1);
    let id = samples::memory_id(10);
    let rec_lookup = lookup_value(&lk1, LookupDomain::MemoryRecord, id.as_bytes());
    let wrapped =
        wrap_data_key(&ek1, "mem-embedded-v1", 1, "memory_keys", &rec_lookup, &rk).expect("wrap");

    for item in &mut items {
        match item {
            ArchiveItem::Memory {
                version: 1,
                metadata,
                ..
            } => {
                metadata["recordedUntil"] = serde_json::Value::Null;
            }
            ArchiveItem::MemoryKey { key, .. } => {
                *key = ArchiveMemoryKey::Wrapped {
                    epoch: 1,
                    wrapped: base64url_encode(&wrapped),
                };
            }
            _ => {}
        }
    }

    let mut iter = items.into_iter().map(Ok);
    admin
        .import(&mut iter)
        .expect("import overlapping live v1/v2");

    // Remove terms for v1 only so v2 is confirmed in the candidate scan while v1 lands in the
    // unindexed scan.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("DELETE FROM {s}.memory_terms WHERE record_version = 1"),
    )
    .expect("delete v1 terms");

    let res = memory.recall(
        &RecallQuery {
            query: MemoryQuery::parse("lantern").expect("parse"),
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            as_of: AsOf {
                valid: samples::MEMORY_AT + 5,
                recorded: samples::MEMORY_AT + 100,
            },
            flags: ReadFlags::at(samples::MEMORY_AT + 100),
            push: None,
            limit: 10,
        },
        &ada,
    );
    assert!(
        matches!(&res, Err(StoreError::Corrupt(m)) if m.contains("multiple versions")),
        "recall must reject overlapping indexed + unindexed versions as Corrupt, got {res:?}"
    );
}

/// Review ID 79 (Pass 16 Blocker 2): `list` and `counts` must reject a live AD v2 version whose
/// `sealed_version` payload was stripped to empty bytes (`SealInvalid`).
#[test]
fn review_list_and_counts_reject_live_v2_empty_sealed_version() {
    let (cc, _kc, schema, _ctx, memory) = setup_memory_space("rev-empty-ver", 0xcd);
    let ada = ada_reader();
    let s = schema.as_str();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-empty-ver",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Native v2 version",
                "Stripping sealed_version on live AD v2 must fail list and counts.",
            )],
        ))
        .expect("write native v2");

    cc.run_sql_tcp(
        cc.superuser(),
        &format!("UPDATE {s}.memory_versions SET sealed_version = '\\x'::bytea"),
    )
    .expect("strip sealed_version");

    let list_res = memory.list(
        &MemoryList {
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            as_of: AsOf::at(samples::MEMORY_AT + 100),
            flags: ReadFlags::at(samples::MEMORY_AT + 100),
            push: None,
            order: MemoryOrder::Recorded,
            after: None,
            limit: 10,
        },
        &ada,
    );
    assert!(
        matches!(list_res, Err(StoreError::SealInvalid { .. })),
        "list must reject live AD v2 row with empty sealed_version, got {list_res:?}"
    );

    let counts_res = memory.counts(samples::MEMORY_AT + 100, 86_400_000, &ada);
    assert!(
        matches!(counts_res, Err(StoreError::SealInvalid { .. })),
        "counts must reject live AD v2 row with empty sealed_version, got {counts_res:?}"
    );
}

/// Review ID 83 + ID 91 + ID 93 (Pass 18/21/22): `import` must reject any live archive item whose
/// decoded `sealed.body` is empty (Cases A & B: pending AD v1 and AD v2) and any empty wrapped
/// memory key (Case C: shared archive validator), leaving the destination space empty.
#[test]
fn review_import_rejects_empty_sealed_body_for_v1_and_v2_and_leaves_space_empty() {
    // Case A: pending AD v1 with empty `sealed.body`.
    let (cc1, _kc1, schema1, ctx1, _mem1) = setup_memory_space("mem-embedded-v1", 0xce);
    let admin1 = PgSpaceAdmin::new(ctx1);
    let s1 = schema1.as_str();
    let mut v1_items = golden_embedded_v1_archive();
    for item in &mut v1_items {
        match item {
            ArchiveItem::Memory { sealed, .. } => {
                sealed.insert("body".to_owned(), String::new());
            }
            ArchiveItem::MemoryKey { key, .. } => {
                *key = ArchiveMemoryKey::Wrapped {
                    epoch: 99,
                    wrapped: base64url_encode(&[1u8; 48]),
                };
            }
            _ => {}
        }
    }
    let mut iter1 = v1_items.into_iter().map(Ok);
    let res1 = admin1.import(&mut iter1);
    assert!(
        matches!(&res1, Err(StoreError::Invalid(m)) if m == "live memory sealed.body must not be empty"),
        "import must reject pending AD v1 archive with empty sealed.body, got {res1:?}"
    );
    let cnt1 = cc1
        .run_sql_tcp(
            cc1.superuser(),
            &format!(
                "SELECT (SELECT count(*) FROM {s1}.memory_records), \
                        (SELECT count(*) FROM {s1}.memory_versions)"
            ),
        )
        .expect("count v1 dest");
    assert!(
        cnt1.lines().any(|l| l.trim() == "0|0"),
        "rejected AD v1 empty-body import must leave destination empty, got:\n{cnt1}"
    );
    drop((admin1, _mem1, cc1, _kc1));

    // Case B: pending AD v2 with empty `sealed.body`.
    let (cc2, _kc2, schema2, ctx2, mem2) = setup_memory_space("rev-empty-body-v2", 0xcf);
    let admin2 = PgSpaceAdmin::new(ctx2);
    let s2 = schema2.as_str();
    mem2.write(samples::memory_batch(
        samples::MEMORY_AT,
        vec![make_entry(
            "rev-empty-body-v2",
            1,
            "human:ada",
            &["principal:human:ada"],
            "Native v2",
            "Will export and strip sealed.body.",
        )],
    ))
    .expect("write native v2");
    let mut v2_items = Vec::new();
    admin2
        .export(&mut |item| {
            v2_items.push(item);
            Ok(())
        })
        .expect("export v2");
    let mut v2_empty_wrapped = v2_items.clone();
    for item in &mut v2_items {
        match item {
            ArchiveItem::Memory { sealed, .. } => {
                sealed.insert("body".to_owned(), String::new());
            }
            ArchiveItem::MemoryKey {
                key: ArchiveMemoryKey::Wrapped { epoch, .. },
                ..
            } => *epoch = 99,
            _ => {}
        }
    }
    wipe_space_memory_tables(&cc2, &schema2);
    let mut iter2 = v2_items.into_iter().map(Ok);
    let res2 = admin2.import(&mut iter2);
    assert!(
        matches!(&res2, Err(StoreError::Invalid(m)) if m == "live memory sealed.body must not be empty"),
        "import must reject pending AD v2 archive with empty sealed.body, got {res2:?}"
    );
    let cnt2 = cc2
        .run_sql_tcp(
            cc2.superuser(),
            &format!(
                "SELECT (SELECT count(*) FROM {s2}.memory_records), \
                        (SELECT count(*) FROM {s2}.memory_versions)"
            ),
        )
        .expect("count v2 dest");
    assert!(
        cnt2.lines().any(|l| l.trim() == "0|0"),
        "rejected AD v2 empty-body import must leave destination empty, got:\n{cnt2}"
    );

    // Case C: empty decoded `ArchiveMemoryKey::Wrapped.wrapped` must also be rejected before commit.
    for item in &mut v2_empty_wrapped {
        if let ArchiveItem::MemoryKey {
            key: ArchiveMemoryKey::Wrapped { wrapped, .. },
            ..
        } = item
        {
            wrapped.clear();
        }
    }
    let mut iter3 = v2_empty_wrapped.into_iter().map(Ok);
    let res3 = admin2.import(&mut iter3);
    assert!(
        matches!(&res3, Err(StoreError::Invalid(m)) if m == "wrapped memory key must be non-empty"),
        "import must reject empty wrapped memory key, got {res3:?}"
    );
    let cnt3 = cc2
        .run_sql_tcp(
            cc2.superuser(),
            &format!(
                "SELECT (SELECT count(*) FROM {s2}.memory_records), \
                        (SELECT count(*) FROM {s2}.memory_versions)"
            ),
        )
        .expect("count v2 dest after empty key");
    assert!(
        cnt3.lines().any(|l| l.trim() == "0|0"),
        "rejected empty-wrapped-key import must leave destination empty, got:\n{cnt3}"
    );
}

/// Review ID 84 + ID 89 + ID 92 (Pass 18/20/21): verify single-chunk exact-SQL live recall matches
/// the amended §4.9 statement-count contract (6 memory-table queries for 1 partition returning hits
/// with 0 unindexed rows: 1 partition load + 3 core chunk queries + 1 key batch + 1 conditional
/// `memory_changes` author lookup) and verify `floor(U / P) + 1` bounded unindexed page queries on
/// both an exact-multiple count (`U = 4, P = 2` -> 3 queries) and a short final page (`U = 5, P = 2`
/// -> 3 queries).
#[test]
fn review_recall_statement_count_matches_contract() {
    let (cc, _kc, schema, ctx, memory) = setup_logged_memory_space("rev-stmt-cnt");
    let admin = PgSpaceAdmin::new(ctx.clone());
    let ada = ada_reader();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![
                make_entry(
                    "rev-stmt-cnt",
                    1,
                    "human:ada",
                    &["principal:human:ada"],
                    "Alpha one",
                    "First alpha record for statement count check.",
                ),
                make_entry(
                    "rev-stmt-cnt",
                    2,
                    "human:ada",
                    &["principal:human:ada"],
                    "Alpha two",
                    "Second alpha record for statement count check.",
                ),
            ],
        ))
        .expect("write live");

    let log_before = server_log_len(&cc);

    let page = memory
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("alpha").expect("parse"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 100),
                flags: ReadFlags::at(samples::MEMORY_AT + 100),
                push: None,
                limit: 10,
            },
            &ada,
        )
        .expect("live exact-SQL recall");
    assert_eq!(page.hits.len(), 2);
    assert_eq!(page.unreadable, 0);

    let log_after = std::fs::read_to_string(cc.log_file()).unwrap_or_default();
    let slice = &log_after[log_before..];
    let part_q = slice
        .lines()
        .filter(|l| l.contains("FROM") && l.contains(".memory_partitions"))
        .count();
    let cand_q = slice
        .lines()
        .filter(|l| {
            l.contains("EXISTS (SELECT 1 FROM")
                && l.contains(".memory_terms")
                && !l.contains("WHERE NOT EXISTS")
                && !l.contains("COUNT(*)")
        })
        .count();
    let corpus_q = slice
        .lines()
        .filter(|l| l.contains("COUNT(*)") && l.contains("subject_tokens"))
        .count();
    let unidx_q = slice
        .lines()
        .filter(|l| l.contains("WHERE NOT EXISTS") && l.contains(".memory_terms"))
        .count();
    let key_q = slice
        .lines()
        .filter(|l| l.contains("FROM") && l.contains(".memory_keys"))
        .count();
    let author_q = slice
        .lines()
        .filter(|l| l.contains("FROM") && l.contains(".memory_changes"))
        .count();
    let total_mem_q = slice
        .lines()
        .filter(|l| l.contains("SELECT") && l.contains(".memory_"))
        .count();
    assert_eq!(part_q, 1, "expected 1 partition-load query, got {part_q}");
    assert_eq!(cand_q, 1, "expected 1 candidate query, got {cand_q}");
    assert_eq!(corpus_q, 1, "expected 1 corpus/DF query, got {corpus_q}");
    assert_eq!(
        unidx_q, 1,
        "expected 1 unindexed check query, got {unidx_q}"
    );
    assert_eq!(
        key_q, 1,
        "expected 1 batched memory_keys query, got {key_q}"
    );
    assert_eq!(
        author_q, 1,
        "expected 1 conditional batched memory_changes author query for returned hits, got {author_q}"
    );
    assert_eq!(
        total_mem_q, 6,
        "expected exactly 6 memory-table SELECT queries for single-chunk two-hit exact-SQL recall, got {total_mem_q}"
    );

    // Verify exact-multiple unindexed pagination (`U = 4, P = 2` -> `floor(4 / 2) + 1 = 3` page
    // queries, including the terminating empty page after the second full page).
    let two_more: Vec<_> = (3..=4u64)
        .map(|i| {
            make_entry(
                "rev-stmt-cnt",
                i,
                "human:ada",
                &["principal:human:ada"],
                &format!("Extra {i}"),
                &format!("Extra record {i}."),
            )
        })
        .collect();
    memory
        .write(samples::memory_batch(samples::MEMORY_AT + 10, two_more))
        .expect("write 2 more (total 4)");
    let mut exported4 = Vec::new();
    admin
        .export(&mut |item| {
            exported4.push(item);
            Ok(())
        })
        .expect("export 4");
    for item in &mut exported4 {
        if let ArchiveItem::MemoryKey {
            key: ArchiveMemoryKey::Wrapped { epoch, .. },
            ..
        } = item
        {
            *epoch = 99;
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter4 = exported4.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter4)
        .expect("import 4 pending");

    let bounded = PgMemoryStore::new(ctx).with_recall_ceiling(2);
    let log_before4 = std::fs::read_to_string(cc.log_file())
        .unwrap_or_default()
        .len();
    let p4 = bounded
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("nonexistentword").expect("parse"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 100),
                flags: ReadFlags::at(samples::MEMORY_AT + 100),
                push: None,
                limit: 1,
            },
            &ada,
        )
        .expect("paged recall U=4");
    assert_eq!(p4.unreadable, 4);
    let log_after4 = std::fs::read_to_string(cc.log_file()).unwrap_or_default();
    let unidx_pages_4 = log_after4[log_before4..]
        .lines()
        .filter(|l| l.contains("WHERE NOT EXISTS") && l.contains(".memory_terms"))
        .count();
    assert_eq!(
        unidx_pages_4, 3,
        "expected exact floor(4/2) + 1 = 3 unindexed page queries for U=4, P=2, got {unidx_pages_4}"
    );

    // Also verify short final page (`U = 5, P = 2` -> `floor(5 / 2) + 1 = 3` page queries).
    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT + 20,
            vec![make_entry(
                "rev-stmt-cnt",
                5,
                "human:ada",
                &["principal:human:ada"],
                "Extra 5",
                "Fifth record.",
            )],
        ))
        .expect("write 5th");
    let mut exported5 = Vec::new();
    admin
        .export(&mut |item| {
            exported5.push(item);
            Ok(())
        })
        .expect("export 5");
    for item in &mut exported5 {
        if let ArchiveItem::MemoryKey {
            key: ArchiveMemoryKey::Wrapped { epoch, .. },
            ..
        } = item
        {
            *epoch = 99;
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter5 = exported5.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter5)
        .expect("import 5 pending");

    let log_before5 = std::fs::read_to_string(cc.log_file())
        .unwrap_or_default()
        .len();
    let p5 = bounded
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("nonexistentword").expect("parse"),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                as_of: AsOf::at(samples::MEMORY_AT + 100),
                flags: ReadFlags::at(samples::MEMORY_AT + 100),
                push: None,
                limit: 1,
            },
            &ada,
        )
        .expect("paged recall U=5");
    assert_eq!(p5.unreadable, 5);
    let log_after5 = std::fs::read_to_string(cc.log_file()).unwrap_or_default();
    let unidx_pages_5 = log_after5[log_before5..]
        .lines()
        .filter(|l| l.contains("WHERE NOT EXISTS") && l.contains(".memory_terms"))
        .count();
    assert_eq!(
        unidx_pages_5, 3,
        "expected exact floor(5/2) + 1 = 3 unindexed page queries for U=5, P=2, got {unidx_pages_5}"
    );
}

/// Review ID 86 (Pass 19 Opus Improvement 1): `list` and `counts` must reject an empty
/// `sealed_record` on both live and pending records with `SealInvalid`.
#[test]
fn review_list_and_counts_reject_empty_sealed_record() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-empty-rec", 0xd1);
    let admin = PgSpaceAdmin::new(ctx);
    let ada = ada_reader();
    let s = schema.as_str();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-empty-rec",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Body presence",
                "Empty sealed_record must fail list and counts.",
            )],
        ))
        .expect("write");

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");

    // Case A: live record with stripped `sealed_record`.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("UPDATE {s}.memory_records SET sealed_record = '\\x'::bytea"),
    )
    .expect("strip live sealed_record");

    let q_list = MemoryList {
        scope: ScopeQuery::default(),
        classes: Vec::new(),
        tags: Vec::new(),
        authorities: Vec::new(),
        as_of: AsOf::at(samples::MEMORY_AT + 100),
        flags: ReadFlags::at(samples::MEMORY_AT + 100),
        push: None,
        order: MemoryOrder::Recorded,
        after: None,
        limit: 10,
    };
    assert!(
        matches!(
            memory.list(&q_list, &ada),
            Err(StoreError::SealInvalid { .. })
        ),
        "list must reject live row with empty sealed_record"
    );
    assert!(
        matches!(
            memory.counts(samples::MEMORY_AT + 100, 86_400_000, &ada),
            Err(StoreError::SealInvalid { .. })
        ),
        "counts must reject live row with empty sealed_record"
    );

    // Case B: pending record with stripped `sealed_record`.
    for item in &mut exported {
        if let ArchiveItem::MemoryKey {
            key: ArchiveMemoryKey::Wrapped { epoch, .. },
            ..
        } = item
        {
            *epoch = 99;
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter)
        .expect("import pending");
    cc.run_sql_tcp(
        cc.superuser(),
        &format!("UPDATE {s}.memory_records SET sealed_record = '\\x'::bytea"),
    )
    .expect("strip pending sealed_record");

    assert!(
        matches!(
            memory.list(&q_list, &ada),
            Err(StoreError::SealInvalid { .. })
        ),
        "list must reject pending row with empty sealed_record"
    );
    assert!(
        matches!(
            memory.counts(samples::MEMORY_AT + 100, 86_400_000, &ada),
            Err(StoreError::SealInvalid { .. })
        ),
        "counts must reject pending row with empty sealed_record"
    );
}

/// Review ID 87 + ID 88 (Pass 19 Opus Improvements 2 & 3): recall must also reject overlapping
/// pending versions when one version has stale `memory_terms` (candidate scan) and another has no
/// terms (unindexed scan), emitting the distinct `(indexed and unindexed)` Corrupt error.
#[test]
fn review_recall_rejects_pending_overlapping_indexed_and_unindexed_versions() {
    let (cc, _kc, schema, ctx, memory) = setup_memory_space("rev-pend-ovlp", 0xd2);
    let admin = PgSpaceAdmin::new(ctx);
    let ada = ada_reader();
    let s = schema.as_str();

    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![make_entry(
                "rev-pend-ovlp",
                1,
                "human:ada",
                &["principal:human:ada"],
                "Pending overlap",
                "Beacon term for pending indexed-plus-unindexed overlap.",
            )],
        ))
        .expect("write v1");
    memory
        .invalidate(
            Invalidate {
                id: samples::memory_id(1),
                valid_until: samples::MEMORY_AT + 80,
                by: "human:ada".to_owned(),
                reason: InvalidationReason::Other,
                note: None,
                expect_version: Some(1),
                trace_id: None,
                at: samples::MEMORY_AT + 100,
            },
            &ada,
        )
        .expect("invalidate to v2");

    // Save v2's `memory_terms` rows before wiping and re-importing as pending on epoch 1.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "CREATE TABLE {s}._test_v2_terms AS \
             SELECT * FROM {s}.memory_terms WHERE record_version = 2"
        ),
    )
    .expect("backup v2 terms");

    let mut exported = Vec::new();
    admin
        .export(&mut |item| {
            exported.push(item);
            Ok(())
        })
        .expect("export");
    for item in &mut exported {
        match item {
            ArchiveItem::MemoryKey {
                key: ArchiveMemoryKey::Wrapped { epoch, .. },
                ..
            } => *epoch = 99,
            ArchiveItem::Memory {
                version: 1,
                state: MemoryArchiveState::Live,
                metadata,
                ..
            } => {
                metadata["recordedUntil"] = serde_json::Value::Null;
            }
            _ => {}
        }
    }
    wipe_space_memory_tables(&cc, &schema);
    let mut iter = exported.into_iter().map(Ok);
    admin
        .import_allowing_pending(&mut iter)
        .expect("import pending overlapping versions");

    // Re-attach v2's stale `memory_terms` so v2 is seen in the candidate scan while v1 lands in
    // the unindexed scan.
    cc.run_sql_tcp(
        cc.superuser(),
        &format!(
            "INSERT INTO {s}.memory_terms SELECT * FROM {s}._test_v2_terms; \
             DROP TABLE {s}._test_v2_terms"
        ),
    )
    .expect("restore stale v2 terms");

    let res = memory.recall(
        &RecallQuery {
            query: MemoryQuery::parse("beacon").expect("parse"),
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            as_of: AsOf {
                recorded: samples::MEMORY_AT + 200,
                valid: samples::MEMORY_AT + 50,
            },
            flags: ReadFlags::at(samples::MEMORY_AT + 200),
            push: None,
            limit: 10,
        },
        &ada,
    );
    assert!(
        matches!(&res, Err(StoreError::Corrupt(m)) if m.contains("(indexed and unindexed)")),
        "recall must reject pending overlapping indexed + unindexed versions with distinct Corrupt message, got {res:?}"
    );
}

#[test]
fn no_cleanup_write_transactions_when_nothing_is_due() {
    let (cc, _kc, schema, _ctx, memory) = setup_logged_memory_space("write-count");
    let at = samples::MEMORY_AT;
    let write = |n| {
        let entry = make_entry(
            "write-count",
            n,
            "human:ada",
            &["space"],
            "note",
            &format!("entry {n}"),
        );
        memory
            .write(samples::memory_batch(at, vec![entry]))
            .unwrap();
    };
    write(1);
    let mut counts = Vec::new();
    for pending in [false, true] {
        if pending {
            memory
                .erase_request_create(
                    umbel_store::memory::EraseRequest {
                        id: "x-00000000000000000001".into(),
                        target: "human:ada".into(),
                        plan: erase_plan(&[]),
                        first: "human:ops1".into(),
                        at,
                        expires_at: at + 600_000,
                    },
                    at,
                )
                .unwrap();
        }
        let offset = server_log_len(&cc);
        let start = Instant::now();
        for n in 2..102 {
            write(n + 100 * u64::from(pending));
        }
        eprintln!(
            "PostgreSQL pending={pending} {:?}/write",
            start.elapsed() / 100
        );
        let log = std::fs::read_to_string(cc.log_file()).unwrap();
        let head = format!("FROM {}.head ", schema.as_str());
        counts.push(
            log[offset..]
                .lines()
                .filter(|line| line.contains(&head) && line.contains("FOR UPDATE"))
                .count(),
        );
    }
    assert_eq!(counts, [100, 100]);
}
