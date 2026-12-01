//! PostgreSQL record-lane integration tests (#3655, schema v2):
//! - atomic epoch rotation across all 8 epoch-bearing record-lane tables (`doc_standing`,
//!   `record_lane`, `record_terms`, `record_keys`, `record_vectors`, `record_evidence`,
//!   `record_decisions`, `record_charges`), mid-rotation read/write equivalence, and `EpochInUse`
//!   enforcement;
//! - fail-closed tamper detection on reads, matching, and `PgSpaceAdmin::check()`;
//! - archive export/import round-trip preserving digests, standing, decisions, evidence, vectors,
//!   and `doc_own`, plus malformed standing-item refusal;
//! - multi-chunk `reindex_records` generation fencing against concurrent undeclared `put_record`.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::json;
use umbel_store::admin::{CheckSeverity, KeyAdmin, StoreAdmin};
use umbel_store::archive::ArchiveItem;
use umbel_store::conformance::samples;
use umbel_store::lane::{
    Decision, Evidence, FindOrder, KeyFilter, LaneLimits, LaneState, LaneWrite, MatchVectors,
    OwnCollection, OwnMark, Pointer, RecordDecision, RecordDecl, RecordFind, RecordMatch, Standing,
    StandingView, TextQuery, match_digest,
};
use umbel_store::{Assurance, DocumentStore, Expect, ModelId, ReaderFilter, StoreError};
use umbel_store_postgres::{
    DEFAULT_ROTATE_HOURS, Keyring, KeyringBackend, PgAdminConnection, PgDocumentStore,
    PgSpaceAdmin, PgSpaceContext, PostgresKeyring, SchemaName, TestKeyService, migrate_keyring,
    migrate_meta, migrate_space,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, test_schema};

struct LaneHarness {
    content_cluster: PgCluster,
    _keyring_cluster: PgCluster,
    content_admin: PgAdminConnection,
    content_pool: umbel_store_postgres::PgPool,
    keyring: Arc<Keyring>,
    runtime_user: String,
    schema: SchemaName,
    ctx: PgSpaceContext,
    docs: PgDocumentStore,
    admin: PgSpaceAdmin,
}

impl LaneHarness {
    fn new(space_id: &str) -> Self {
        let content_cluster = PgCluster::start().expect("content cluster");
        let keyring_cluster = PgCluster::start().expect("keyring cluster");
        let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
        let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

        migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
        migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");

        let schema = test_schema(space_id);
        migrate_space(
            &content_admin,
            &schema,
            content_cluster.runtime().user(),
            &format!("st-{space_id}"),
        )
        .expect("migrate_space");

        let ks = Arc::new(TestKeyService::new());
        let pg_kr = Arc::new(
            PostgresKeyring::open_verified(&content_pool, keyring_pool, ks).expect("open keyring"),
        );
        let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
        let ctx = PgSpaceContext::new(
            content_pool.clone(),
            Arc::clone(&keyring),
            "main",
            space_id,
            schema.clone(),
            DEFAULT_ROTATE_HOURS,
        );
        ctx.key_admin().initialize_epoch().expect("init epoch 1");
        let docs = PgDocumentStore::new(ctx.clone());
        let admin = PgSpaceAdmin::new(ctx.clone());
        let runtime_user = content_cluster.runtime().user().to_owned();
        Self {
            content_cluster,
            _keyring_cluster: keyring_cluster,
            content_admin,
            content_pool,
            keyring,
            runtime_user,
            schema,
            ctx,
            docs,
            admin,
        }
    }

    fn open_second_space(
        &self,
        schema_key: &str,
        space_id: &str,
    ) -> (PgSpaceContext, PgDocumentStore, PgSpaceAdmin) {
        let schema = test_schema(schema_key);
        migrate_space(
            &self.content_admin,
            &schema,
            &self.runtime_user,
            &format!("st-{schema_key}"),
        )
        .expect("migrate second space");
        let ctx = PgSpaceContext::new(
            self.content_pool.clone(),
            Arc::clone(&self.keyring),
            "main",
            space_id,
            schema,
            DEFAULT_ROTATE_HOURS,
        );
        ctx.key_admin().initialize_epoch().expect("init epoch 1");
        let docs = PgDocumentStore::new(ctx.clone());
        let admin = PgSpaceAdmin::new(ctx.clone());
        (ctx, docs, admin)
    }

    fn check_ok(&self) -> bool {
        check_has_no_failures(&self.admin)
    }

    fn exec_superuser(&self, sql: &str) {
        self.content_cluster
            .run_sql_socket(
                self.content_cluster.superuser(),
                self.content_cluster.database(),
                sql,
            )
            .expect("superuser sql");
    }
}

fn check_has_no_failures(admin: &PgSpaceAdmin) -> bool {
    let rep = admin.check().expect("admin check");
    !rep.findings
        .iter()
        .any(|f| f.severity == CheckSeverity::Fail)
}

fn ptr(s: &str) -> Pointer {
    Pointer::parse(s).expect("valid pointer")
}

fn test_model() -> ModelId {
    ModelId::parse("test-embed@0123456789abcdef").expect("model id")
}

fn idea_decl() -> RecordDecl {
    RecordDecl {
        kind: "idea".to_owned(),
        standing: true,
        text: vec![ptr("/title"), ptr("/body")],
        keys: vec![ptr("/status"), ptr("/tags")],
        matched: Some(0),
    }
}

fn standing_view() -> StandingView {
    StandingView {
        own: vec![OwnCollection {
            id: "own".to_owned(),
            speaker: None,
        }],
        command_writable: Vec::new(),
        person: vec!["human:ada".to_owned()],
        admit: vec![Standing::Affirmed, Standing::Attested, Standing::Unverified],
        levels: Vec::new(),
    }
}

fn env_for(space: &str, access: &[&str], principal: &str, at: &str) -> umbel_store::Envelope {
    let mut env = samples::envelope(access, "trace-lane", at);
    env.space = space.to_owned();
    env.principal = Some(principal.to_owned());
    env
}

#[test]
fn lane_rotation_rewraps_all_tables_preserves_reads_and_enforces_epoch_in_use() {
    let h = LaneHarness::new("lane-rot");
    let decl = idea_decl();
    let view = standing_view();
    let model = test_model();
    let reader =
        ReaderFilter::tokens(vec!["space".to_owned(), "group:eng".to_owned()]).expect("reader");
    let env_ada = env_for(
        "lane-rot",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );

    // Held doc + own-marked doc.
    let mut d1 = samples::document("own/brief", &["space"], "brief body", "tr-1");
    d1.space = "lane-rot".to_owned();
    d1.envelope = env_ada.clone();
    let d1_meta = h.docs.put_document_held(d1, Expect::Absent).expect("d1");

    let mut d2 = samples::document("notes/spec", &["group:eng"], "spec body", "tr-2");
    d2.space = "lane-rot".to_owned();
    d2.envelope = env_for(
        "lane-rot",
        &["group:eng"],
        "human:ada",
        "2026-11-30T10:00:01.000Z",
    );
    let d2_meta = h.docs.put_document(d2, Expect::Absent).expect("d2");
    h.docs
        .mark_document_own(
            OwnMark {
                doc: "notes/spec".to_owned(),
                doc_hash: d2_meta.content_hash.clone(),
                speaker: Some("human:ada".to_owned()),
                by: "human:ada".to_owned(),
                at: "2026-11-30T10:00:02.000Z".to_owned(),
                assurance: Assurance::terminal(),
                trace_id: None,
            },
            &reader,
        )
        .expect("mark d2");

    // Two declared records with keys, terms, vectors, evidence, decisions, and charges.
    let w1 = LaneWrite {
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
    h.docs
        .put_declared_record(
            "ideas",
            &decl,
            "id-1",
            json!({
                "title": "quantum lattice routing",
                "body": "deterministic packet forwarding across shards",
                "status": "active",
                "tags": ["net", "core"]
            }),
            env_ada,
            Expect::Absent,
            w1,
            &reader,
        )
        .expect("put id-1");
    h.docs
        .put_record_vector(
            "ideas",
            &decl,
            "id-1",
            &match_digest("quantum lattice routing").expect("digest"),
            &model,
            vec![1.0, 0.0, 0.0],
        )
        .expect("vec id-1");

    let w2 = LaneWrite {
        evidence: Some(Evidence {
            doc: "notes/spec".to_owned(),
            doc_hash: d2_meta.content_hash,
            units: vec![1],
            rule: "quotes/1".to_owned(),
            speaker: Some("human:ada".to_owned()),
            verbatim: true,
        }),
        ..LaneWrite::default()
    };
    h.docs
        .put_declared_record(
            "ideas",
            &decl,
            "id-2",
            json!({
                "title": "quantum mesh consensus",
                "body": "distributed quorum agreement",
                "status": "draft",
                "tags": ["consensus"]
            }),
            env_for(
                "lane-rot",
                &["group:eng"],
                "human:bo",
                "2026-11-30T10:00:03.000Z",
            ),
            Expect::Absent,
            w2,
            &reader,
        )
        .expect("put id-2");
    h.docs
        .put_record_vector(
            "ideas",
            &decl,
            "id-2",
            &match_digest("quantum mesh consensus").expect("digest"),
            &model,
            vec![0.8, 0.6, 0.0],
        )
        .expect("vec id-2");
    h.docs
        .decide_record(
            "ideas",
            &decl,
            "id-2",
            RecordDecision {
                decision: Decision::Affirm,
                by: "human:ada".to_owned(),
                at: "2026-11-30T10:00:04.000Z".to_owned(),
                assurance: Assurance::terminal(),
                trace_id: None,
            },
            &view,
            &reader,
        )
        .expect("affirm id-2");

    // Capture baseline reads before epoch switch.
    let rank_q = RecordFind {
        kind: "idea".to_owned(),
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        text: Some(TextQuery {
            query: "quantum".to_owned(),
            fields: Vec::new(),
        }),
        order: FindOrder::Rank,
        after: None,
        limit: 10,
        total: true,
    };
    let key_q = RecordFind {
        kind: "idea".to_owned(),
        keys: vec![KeyFilter {
            key: ptr("/status"),
            any: vec!["active".to_owned()],
        }],
        standings: Vec::new(),
        verified_only: false,
        text: None,
        order: FindOrder::Id,
        after: None,
        limit: 10,
        total: true,
    };
    let match_q = RecordMatch {
        kind: "idea".to_owned(),
        texts: vec!["quantum lattice routing".to_owned()],
        k: 5,
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        exclude: Vec::new(),
    };
    let match_vecs = MatchVectors {
        model: model.clone(),
        weight: 0.5,
        vectors: vec![vec![1.0, 0.0, 0.0]],
    };

    let base_r1 = h
        .docs
        .read_record("ideas", &decl, "id-1", &view, &reader)
        .expect("base r1");
    let base_r2 = h
        .docs
        .read_record("ideas", &decl, "id-2", &view, &reader)
        .expect("base r2");
    let base_rank = h
        .docs
        .find_records("ideas", &decl, &rank_q, &view, &reader)
        .expect("base rank");
    let base_key = h
        .docs
        .find_records("ideas", &decl, &key_q, &view, &reader)
        .expect("base key");
    let base_match = h
        .docs
        .match_records("ideas", &decl, &match_q, Some(&match_vecs), &view, &reader)
        .expect("base match");
    let base_status = h.docs.lane_status("ideas", &decl).expect("base status");

    // Begin epoch 2; epoch 1 cannot be destroyed while any lane table holds epoch 1 rows.
    let ep2 = h.ctx.key_admin().begin_epoch_now().expect("begin epoch 2");
    assert_eq!(ep2, 2);
    assert!(matches!(
        h.ctx.key_admin().destroy_epoch(1),
        Err(StoreError::EpochInUse { .. })
    ));

    // Rotate incrementally 1 row/unit at a time, verifying reads stay identical at every step
    // and destroy_epoch(1) continues refusing until remaining_rows == 0.
    let mut steps = 0usize;
    loop {
        assert_eq!(
            h.docs
                .read_record("ideas", &decl, "id-1", &view, &reader)
                .expect("mid r1"),
            base_r1
        );
        assert_eq!(
            h.docs
                .read_record("ideas", &decl, "id-2", &view, &reader)
                .expect("mid r2"),
            base_r2
        );
        assert_eq!(
            h.docs
                .find_records("ideas", &decl, &rank_q, &view, &reader)
                .expect("mid rank"),
            base_rank
        );
        assert_eq!(
            h.docs
                .find_records("ideas", &decl, &key_q, &view, &reader)
                .expect("mid key"),
            base_key
        );
        assert_eq!(
            h.docs
                .match_records("ideas", &decl, &match_q, Some(&match_vecs), &view, &reader)
                .expect("mid match"),
            base_match
        );
        assert_eq!(
            h.docs.lane_status("ideas", &decl).expect("mid status"),
            base_status
        );

        let prog = h.ctx.key_admin().rotate_step(1).expect("rotate_step(1)");
        steps += 1;
        assert!(steps < 200, "rotation did not converge");
        if prog.remaining_rows == 0 {
            break;
        }
        assert!(matches!(
            h.ctx.key_admin().destroy_epoch(1),
            Err(StoreError::EpochInUse { .. })
        ));
    }

    // Epoch 1 is now fully unreferenced and destroys cleanly.
    h.ctx
        .key_admin()
        .destroy_epoch(1)
        .expect("destroy epoch 1 after rotation");

    // Reads, matches, status, and check() remain exact after epoch 1 destruction.
    assert_eq!(
        h.docs
            .read_record("ideas", &decl, "id-1", &view, &reader)
            .expect("post r1"),
        base_r1
    );
    assert_eq!(
        h.docs
            .find_records("ideas", &decl, &rank_q, &view, &reader)
            .expect("post rank"),
        base_rank
    );
    assert_eq!(
        h.docs
            .match_records("ideas", &decl, &match_q, Some(&match_vecs), &view, &reader)
            .expect("post match"),
        base_match
    );
    assert!(
        h.check_ok(),
        "check() must report zero Fail findings after lane rotation"
    );

    // Mid-rotation mutation: start epoch 3, withdraw id-2's decision before rotating, then
    // verify rotation finishes and epoch 2 destroys cleanly.
    let ep3 = h.ctx.key_admin().begin_epoch_now().expect("begin epoch 3");
    assert_eq!(ep3, 3);
    h.docs
        .decide_record(
            "ideas",
            &decl,
            "id-2",
            RecordDecision {
                decision: Decision::Withdraw,
                by: "human:ada".to_owned(),
                at: "2026-11-30T10:05:00.000Z".to_owned(),
                assurance: Assurance::terminal(),
                trace_id: None,
            },
            &view,
            &reader,
        )
        .expect("withdraw mid-rotation");
    while h
        .ctx
        .key_admin()
        .rotate_step(64)
        .expect("rotate to ep3")
        .remaining_rows
        > 0
    {}
    h.ctx.key_admin().destroy_epoch(2).expect("destroy epoch 2");
    assert!(h.check_ok());
}

#[test]
fn lane_tamper_fails_closed_on_reads_and_check() {
    let h = LaneHarness::new("lane-tamper");
    let decl = idea_decl();
    let view = standing_view();
    let model = test_model();
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");
    let env = env_for(
        "lane-tamper",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );

    let mut d1 = samples::document("own/doc", &["space"], "source text", "tr-t1");
    d1.space = "lane-tamper".to_owned();
    d1.envelope = env.clone();
    let d1_meta = h.docs.put_document_held(d1, Expect::Absent).expect("doc");

    let lane_write = LaneWrite {
        evidence: Some(Evidence {
            doc: "own/doc".to_owned(),
            doc_hash: d1_meta.content_hash,
            units: vec![1],
            rule: "sentences/1".to_owned(),
            speaker: None,
            verbatim: true,
        }),
        ..LaneWrite::default()
    };
    h.docs
        .put_declared_record(
            "ideas",
            &decl,
            "rec-1",
            json!({
                "title": "tamper proof title",
                "body": "tamper proof body",
                "status": "open",
                "tags": ["sec"]
            }),
            env,
            Expect::Absent,
            lane_write,
            &reader,
        )
        .expect("put rec-1");
    h.docs
        .put_record_vector(
            "ideas",
            &decl,
            "rec-1",
            &match_digest("tamper proof title").expect("digest"),
            &model,
            vec![0.5, 0.5, std::f32::consts::FRAC_1_SQRT_2],
        )
        .expect("put vector");
    h.docs
        .decide_record(
            "ideas",
            &decl,
            "rec-1",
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
    assert!(h.check_ok(), "clean check");

    let s = h.schema.as_str();
    let match_q = RecordMatch {
        kind: "idea".to_owned(),
        texts: vec!["tamper proof title".to_owned()],
        k: 5,
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        exclude: Vec::new(),
    };
    let match_vecs = MatchVectors {
        model,
        weight: 0.5,
        vectors: vec![vec![0.5, 0.5, std::f32::consts::FRAC_1_SQRT_2]],
    };

    // 1. Widened `record_lane.access` -> read fails Corrupt, check() flags failure.
    h.exec_superuser(&format!(
        "UPDATE {s}.record_lane SET access = pg_catalog.array_append(access, E'\\\\xdeadbeef'::bytea);"
    ));
    assert!(matches!(
        h.docs.read_record("ideas", &decl, "rec-1", &view, &reader),
        Err(StoreError::Corrupt(_))
    ));
    assert!(!h.check_ok(), "check widened access");
    h.exec_superuser(&format!(
        "UPDATE {s}.record_lane SET access = pg_catalog.array_remove(access, E'\\\\xdeadbeef'::bytea);"
    ));
    assert!(h.check_ok(), "restored 1");

    // 2. Forged `record_lane.affirmed_seq` -> read fails Corrupt, check() flags failure.
    h.exec_superuser(&format!("UPDATE {s}.record_lane SET affirmed_seq = 999;"));
    assert!(matches!(
        h.docs.read_record("ideas", &decl, "rec-1", &view, &reader),
        Err(StoreError::Corrupt(_))
    ));
    assert!(!h.check_ok(), "check forged affirmed_seq");
    h.exec_superuser(&format!(
        "UPDATE {s}.record_lane SET affirmed_seq = (SELECT seq FROM {s}.record_decisions LIMIT 1);"
    ));
    assert!(h.check_ok(), "restored 2");

    // 3. Tampered `record_terms.tf` -> check() flags derived term mismatch.
    h.exec_superuser(&format!("UPDATE {s}.record_terms SET tf = tf + 1;"));
    assert!(!h.check_ok(), "check tampered tf");
    h.exec_superuser(&format!("UPDATE {s}.record_terms SET tf = tf - 1;"));
    assert!(h.check_ok(), "restored 3");

    // 4. Tampered `record_keys.value_lookup` -> check() flags derived key mismatch.
    h.exec_superuser(&format!(
        "UPDATE {s}.record_keys SET value_lookup = pg_catalog.set_byte(value_lookup, 0, \
            pg_catalog.get_byte(value_lookup, 0) OPERATOR(pg_catalog.#) 255);"
    ));
    assert!(!h.check_ok(), "check tampered keys");
    h.exec_superuser(&format!(
        "UPDATE {s}.record_keys SET value_lookup = pg_catalog.set_byte(value_lookup, 0, \
            pg_catalog.get_byte(value_lookup, 0) OPERATOR(pg_catalog.#) 255);"
    ));
    assert!(h.check_ok(), "restored 4");

    // 5. Tampered `record_vectors.sealed_vector` -> match_records fails Corrupt, check() flags.
    h.exec_superuser(&format!(
        "UPDATE {s}.record_vectors SET sealed_vector = pg_catalog.set_byte(sealed_vector, 0, \
            pg_catalog.get_byte(sealed_vector, 0) OPERATOR(pg_catalog.#) 255);"
    ));
    assert!(matches!(
        h.docs
            .match_records("ideas", &decl, &match_q, Some(&match_vecs), &view, &reader),
        Err(StoreError::Corrupt(_))
    ));
    assert!(!h.check_ok(), "check tampered vector");
    h.exec_superuser(&format!(
        "UPDATE {s}.record_vectors SET sealed_vector = pg_catalog.set_byte(sealed_vector, 0, \
            pg_catalog.get_byte(sealed_vector, 0) OPERATOR(pg_catalog.#) 255);"
    ));
    assert!(h.check_ok(), "restored 5");

    // 6. Tampered `record_evidence.verbatim` -> read fails Corrupt, check() flags.
    h.exec_superuser(&format!("UPDATE {s}.record_evidence SET verbatim = false;"));
    assert!(matches!(
        h.docs.read_record("ideas", &decl, "rec-1", &view, &reader),
        Err(StoreError::Corrupt(_))
    ));
    assert!(!h.check_ok(), "check tampered evidence");
    h.exec_superuser(&format!("UPDATE {s}.record_evidence SET verbatim = true;"));
    assert!(h.check_ok(), "restored 6");

    // 7. Tampered `record_decisions.decision` -> read fails Corrupt, check() flags.
    h.exec_superuser(&format!(
        "UPDATE {s}.record_decisions SET decision = 'withdraw';"
    ));
    assert!(matches!(
        h.docs.read_record("ideas", &decl, "rec-1", &view, &reader),
        Err(StoreError::Corrupt(_))
    ));
    assert!(!h.check_ok(), "check tampered decision");
    h.exec_superuser(&format!(
        "UPDATE {s}.record_decisions SET decision = 'affirm';"
    ));
    assert!(h.check_ok(), "restored 7");

    // 8. Tampered `record_charges.postings` and `record_kinds.postings` -> check() flags.
    h.exec_superuser(&format!(
        "UPDATE {s}.record_charges SET postings = postings + 7;"
    ));
    assert!(!h.check_ok(), "check tampered charge");
    h.exec_superuser(&format!(
        "UPDATE {s}.record_charges SET postings = postings - 7;"
    ));
    h.exec_superuser(&format!(
        "UPDATE {s}.record_kinds SET postings = postings + 5;"
    ));
    assert!(!h.check_ok(), "check tampered kind postings");
    h.exec_superuser(&format!(
        "UPDATE {s}.record_kinds SET postings = postings - 5;"
    ));
    assert!(h.check_ok(), "restored 8");

    // 9. Tampered `doc_standing.sealed_attest` -> read fails Corrupt, check() flags.
    h.exec_superuser(&format!(
        "UPDATE {s}.doc_standing SET sealed_attest = pg_catalog.set_byte(sealed_attest, 0, \
            pg_catalog.get_byte(sealed_attest, 0) OPERATOR(pg_catalog.#) 255);"
    ));
    assert!(matches!(
        h.docs.read_record("ideas", &decl, "rec-1", &view, &reader),
        Err(StoreError::Corrupt(_))
    ));
    assert!(!h.check_ok(), "check tampered doc_standing");
}

#[test]
fn lane_archive_export_import_roundtrip_and_check() {
    let h = LaneHarness::new("lane-arc-src");
    let decl = idea_decl();
    let view = standing_view();
    let model = test_model();
    let reader =
        ReaderFilter::tokens(vec!["space".to_owned(), "group:eng".to_owned()]).expect("reader");
    let env = env_for(
        "lane-arc-src",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );

    // Seed held doc + marked doc + declared standing record (with affirm/withdraw/affirm history,
    // evidence, vector) + undeclared record in another kind.
    let mut d1 = samples::document("own/charter", &["space"], "charter text", "tr-a1");
    d1.space = "lane-arc-src".to_owned();
    d1.envelope = env.clone();
    let d1_meta = h.docs.put_document_held(d1, Expect::Absent).expect("d1");

    let mut d2 = samples::document("notes/memo", &["space"], "memo text", "tr-a2");
    d2.space = "lane-arc-src".to_owned();
    d2.envelope = env.clone();
    let d2_meta = h.docs.put_document(d2, Expect::Absent).expect("d2");
    h.docs
        .mark_document_own(
            OwnMark {
                doc: "notes/memo".to_owned(),
                doc_hash: d2_meta.content_hash.clone(),
                speaker: Some("human:ada".to_owned()),
                by: "human:ada".to_owned(),
                at: "2026-11-30T10:00:05.000Z".to_owned(),
                assurance: Assurance::terminal(),
                trace_id: None,
            },
            &reader,
        )
        .expect("mark d2");

    let w1 = LaneWrite {
        evidence: Some(Evidence {
            doc: "own/charter".to_owned(),
            doc_hash: d1_meta.content_hash,
            units: vec![1],
            rule: "sentences/1".to_owned(),
            speaker: None,
            verbatim: true,
        }),
        ..LaneWrite::default()
    };
    h.docs
        .put_declared_record(
            "ideas",
            &decl,
            "a-1",
            json!({
                "title": "archive roundtrip alpha",
                "body": "preserving standing evidence vectors and decisions",
                "status": "active",
                "tags": ["arc", "v2"]
            }),
            env.clone(),
            Expect::Absent,
            w1,
            &reader,
        )
        .expect("put a-1");
    h.docs
        .put_record_vector(
            "ideas",
            &decl,
            "a-1",
            &match_digest("archive roundtrip alpha").expect("digest"),
            &model,
            vec![0.6, 0.8, 0.0],
        )
        .expect("vec a-1");
    for (dec, at) in [
        (Decision::Affirm, "2026-11-30T10:01:00.000Z"),
        (Decision::Withdraw, "2026-11-30T10:02:00.000Z"),
        (Decision::Affirm, "2026-11-30T10:03:00.000Z"),
    ] {
        h.docs
            .decide_record(
                "ideas",
                &decl,
                "a-1",
                RecordDecision {
                    decision: dec,
                    by: "human:ada".to_owned(),
                    at: at.to_owned(),
                    assurance: Assurance::terminal(),
                    trace_id: None,
                },
                &view,
                &reader,
            )
            .expect("decide a-1");
    }
    h.docs
        .put_record(
            "other",
            "raw",
            "u-1",
            json!({ "plain": true }),
            env,
            Expect::Absent,
        )
        .expect("undeclared u-1");

    // Export from source snapshot.
    let snap = h.admin.snapshot().expect("snapshot");
    let src_arc_digest = snap.archive_digest().expect("src archive digest");
    let src_content_digest = snap.content_digest().expect("src content digest");
    let mut items = Vec::new();
    snap.export(&mut |item| {
        items.push(item);
        Ok(())
    })
    .expect("export");
    drop(snap);

    // Import into fresh target PostgreSQL space (separate schema, matching space_id).
    let (_dst_ctx, dst_docs, dst_admin) =
        h.open_second_space("lane-arc-dst-schema", "lane-arc-src");
    let mut iter = items.clone().into_iter().map(Ok);
    dst_admin.import(&mut iter).expect("import into dst");

    // Compare digests, reads, ranked find, vector matching, status, own-mark, and check().
    let dst_snap = dst_admin.snapshot().expect("dst snapshot");
    assert_eq!(
        dst_snap.archive_digest().expect("dst archive digest"),
        src_arc_digest
    );
    assert_eq!(
        dst_snap.content_digest().expect("dst content digest"),
        src_content_digest
    );
    drop(dst_snap);

    assert_eq!(
        dst_docs
            .read_record("ideas", &decl, "a-1", &view, &reader)
            .expect("dst read a-1"),
        h.docs
            .read_record("ideas", &decl, "a-1", &view, &reader)
            .expect("src read a-1")
    );
    let rq = RecordFind {
        kind: "idea".to_owned(),
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        text: Some(TextQuery {
            query: "standing vectors".to_owned(),
            fields: Vec::new(),
        }),
        order: FindOrder::Rank,
        after: None,
        limit: 10,
        total: true,
    };
    assert_eq!(
        dst_docs
            .find_records("ideas", &decl, &rq, &view, &reader)
            .expect("dst find"),
        h.docs
            .find_records("ideas", &decl, &rq, &view, &reader)
            .expect("src find")
    );
    let mq = RecordMatch {
        kind: "idea".to_owned(),
        texts: vec!["archive roundtrip alpha".to_owned()],
        k: 5,
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        exclude: Vec::new(),
    };
    let mvecs = MatchVectors {
        model,
        weight: 0.5,
        vectors: vec![vec![0.6, 0.8, 0.0]],
    };
    assert_eq!(
        dst_docs
            .match_records("ideas", &decl, &mq, Some(&mvecs), &view, &reader)
            .expect("dst match"),
        h.docs
            .match_records("ideas", &decl, &mq, Some(&mvecs), &view, &reader)
            .expect("src match")
    );
    assert_eq!(
        dst_docs.lane_status("ideas", &decl).expect("dst status"),
        h.docs.lane_status("ideas", &decl).expect("src status")
    );
    assert_eq!(
        dst_docs
            .document_own("notes/memo", &view, &reader)
            .expect("dst own"),
        h.docs
            .document_own("notes/memo", &view, &reader)
            .expect("src own")
    );
    assert!(
        check_has_no_failures(&dst_admin),
        "imported space must pass check() cleanly"
    );

    // Corrupting a standing item in the archive fails closed without writing anything.
    let (_bad_ctx, _bad_docs, bad_admin) =
        h.open_second_space("lane-arc-bad-schema", "lane-arc-src");
    let mut bad_items = items;
    for item in &mut bad_items {
        if let ArchiveItem::Record { standing, .. } = item
            && standing.is_some()
        {
            *standing = Some(json!({ "not": "a valid standing payload" }));
        }
    }
    let mut bad_iter = bad_items.into_iter().map(Ok);
    assert!(matches!(
        bad_admin.import(&mut bad_iter),
        Err(StoreError::Invalid(_))
    ));
    // Space stayed empty so check() stays clean.
    assert!(check_has_no_failures(&bad_admin));
}

#[test]
fn lane_reindex_generation_fence_leaves_kind_stale_on_concurrent_undeclared_put() {
    let h = LaneHarness::new("lane-fence");
    let decl = idea_decl();
    let view = standing_view();
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");
    let env = env_for(
        "lane-fence",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );

    for idx in 0..6 {
        h.docs
            .put_record(
                "ideas",
                "idea",
                &format!("r-{idx:02}"),
                json!({
                    "title": format!("chunked record {idx}"),
                    "body": "reindex fence test",
                    "status": "open",
                    "tags": ["fence"]
                }),
                env.clone(),
                Expect::Absent,
            )
            .expect("put undeclared");
    }

    // Use chunk size 2 so reindex spans multiple transactions; inject an undeclared put from the
    // `scan` callback on chunk 2 (before its write tx runs), superseding the rebuild's generation.
    let chunked_docs = PgDocumentStore::new(h.ctx.clone()).with_lane_limits(LaneLimits {
        reindex_chunk: 2,
        ..LaneLimits::default()
    });
    let injected = AtomicBool::new(false);
    let scan_calls = std::sync::atomic::AtomicUsize::new(0);
    let docs_for_cb = h.docs.clone();
    let env_for_cb = env;
    let report = chunked_docs
        .reindex_records(
            "ideas",
            &decl,
            &|_| {
                let n = scan_calls.fetch_add(1, Ordering::SeqCst);
                // 2 text fields per record, 2 records per chunk -> call 4 is chunk 2.
                if n >= 4 && !injected.swap(true, Ordering::SeqCst) {
                    docs_for_cb
                        .put_record(
                            "ideas",
                            "idea",
                            "r-late",
                            json!({
                                "title": "concurrent undeclared put",
                                "body": "must leave kind stale",
                                "status": "open",
                                "tags": ["late"]
                            }),
                            env_for_cb.clone(),
                            Expect::Absent,
                        )
                        .expect("inject concurrent undeclared put");
                }
                Vec::new()
            },
            None,
            false,
        )
        .expect("fenced reindex");
    assert!(
        report.superseded,
        "reindex must report superseded when an undeclared put advanced generation"
    );

    let status_mid = h
        .docs
        .lane_status("ideas", &decl)
        .expect("status after concurrent put");
    assert_eq!(
        status_mid.state,
        LaneState::Stale,
        "kind must remain stale when an undeclared put superseded reindex generation"
    );

    // A follow-up reindex finishes cleanly and marks the kind Ready with all 7 records.
    let report2 = chunked_docs
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("second reindex");
    assert!(!report2.superseded);
    assert_eq!(report2.records, 7);
    let status_final = h.docs.lane_status("ideas", &decl).expect("final status");
    assert_eq!(status_final.state, LaneState::Ready);
    assert_eq!(status_final.records, 7);
    let find = RecordFind {
        kind: "idea".to_owned(),
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        text: None,
        order: FindOrder::Id,
        after: None,
        limit: 20,
        total: true,
    };
    assert_eq!(
        h.docs
            .find_records("ideas", &decl, &find, &view, &reader)
            .expect("find all 7")
            .total,
        Some(7)
    );
    assert!(h.check_ok(), "final check must pass with zero failures");
}
