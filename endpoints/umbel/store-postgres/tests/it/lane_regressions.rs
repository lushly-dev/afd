//! Regression tests for every schema-v2 PostgreSQL record-lane review blocker (#3655):
//! 1. `lane_state` / `lane_status` / `match_records` do not decrypt or fail on corrupt hidden rows;
//! 2. `reindex_records` after an undeclared `put_record` access change resyncs `record_evidence`,
//!    `record_vectors`, and `record_decisions` access, and `check()` passes both while stale and
//!    after reindex;
//! 3. tampered `record_terms` rows fail closed on `find_records` (`Id` + `Rank`) and `match_records`;
//! 4. tampered `record_charges.postings` fails closed during D212 `check_quota`;
//! 5. mid-rotation `put_record_vector`, `reindex_records(vectors_only)`, `mark_document_own`,
//!    `unmark_document_own_by`, and `hold_document` move modified units onto `current_epoch`;
//! 6. deleting a logical `records` row cascades all derived lane tables while overwrites/rotations
//!    preserve `rec_uid` and the lane;
//! 7. keys carried by `carry_memory_keys_after_import` before the import (D251) let `doc_standing`,
//!    every lane table and memory import readable and check clean together.

use std::sync::Arc;

use serde_json::json;
use umbel_store::admin::{CheckSeverity, KeyAdmin, StoreAdmin};
use umbel_store::conformance::samples;
use umbel_store::lane::{
    Decision, Evidence, FindOrder, LaneState, LaneWrite, MatchVectors, MeaningState, OwnCollection,
    OwnMark, Pointer, RecordDecision, RecordDecl, RecordFind, RecordMatch, RecordQuota, Standing,
    StandingView, TextQuery, match_digest,
};
use umbel_store::memory::{AsOf, ReadFlags};
use umbel_store::{
    Assurance, DocumentStore, EmbedError, Embedder, Envelope, Expect, MemoryStore, ModelId,
    ReaderFilter, StoreError,
};
use umbel_store_postgres::{
    DEFAULT_ROTATE_HOURS, Keyring, KeyringBackend, PgAdminConnection, PgDocumentStore,
    PgMemoryStore, PgSpaceAdmin, PgSpaceContext, PostgresKeyring, SchemaName, TestKeyService,
    carry_memory_keys_after_import, migrate_keyring, migrate_meta, migrate_space,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, test_schema};

struct RegHarness {
    content_cluster: PgCluster,
    _keyring_cluster: PgCluster,
    content_admin: PgAdminConnection,
    content_pool: umbel_store_postgres::PgPool,
    pg_kr: Arc<PostgresKeyring>,
    keyring: Arc<Keyring>,
    runtime_user: String,
    schema: SchemaName,
    ctx: PgSpaceContext,
    docs: PgDocumentStore,
    memory: PgMemoryStore,
    admin: PgSpaceAdmin,
}

impl RegHarness {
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
        let keyring = Arc::new(Keyring::new(Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>));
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
        let memory = PgMemoryStore::new(ctx.clone());
        let admin = PgSpaceAdmin::new(ctx.clone());
        let runtime_user = content_cluster.runtime().user().to_owned();
        Self {
            content_cluster,
            _keyring_cluster: keyring_cluster,
            content_admin,
            content_pool,
            pg_kr,
            keyring,
            runtime_user,
            schema,
            ctx,
            docs,
            memory,
            admin,
        }
    }

    fn open_second_space(
        &self,
        schema_key: &str,
        space_id: &str,
    ) -> (PgSpaceContext, PgDocumentStore, PgMemoryStore, PgSpaceAdmin) {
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
        let memory = PgMemoryStore::new(ctx.clone());
        let admin = PgSpaceAdmin::new(ctx.clone());
        (ctx, docs, memory, admin)
    }

    fn check_ok(&self) -> bool {
        check_no_fail(&self.admin)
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

    fn query_i64(&self, sql: &str) -> i64 {
        let out = self
            .content_cluster
            .run_sql_socket(
                self.content_cluster.superuser(),
                self.content_cluster.database(),
                sql,
            )
            .expect("superuser query");
        out.trim()
            .parse::<i64>()
            .unwrap_or_else(|e| panic!("parse i64 from `{out}`: {e}"))
    }
}

fn check_no_fail(admin: &PgSpaceAdmin) -> bool {
    let rep = admin.check().expect("admin check");
    let fails: Vec<_> = rep
        .findings
        .iter()
        .filter(|f| f.severity == CheckSeverity::Fail)
        .collect();
    if !fails.is_empty() {
        eprintln!("check_no_fail findings: {fails:?}");
        return false;
    }
    true
}

fn ptr(s: &str) -> Pointer {
    Pointer::parse(s).expect("pointer")
}

fn idea_decl() -> RecordDecl {
    RecordDecl {
        kind: "idea".to_owned(),
        standing: true,
        text: vec![ptr("/title"), ptr("/body")],
        keys: vec![ptr("/status")],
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

fn test_model() -> ModelId {
    ModelId::parse("reg-embed@0123456789abcdef").expect("model id")
}

fn env_for(space: &str, access: &[&str], principal: &str, at: &str) -> Envelope {
    let mut env = samples::envelope(access, "tr-reg", at);
    env.space = space.to_owned();
    env.principal = Some(principal.to_owned());
    env
}

struct StubEmbedder {
    model: ModelId,
}

impl Embedder for StubEmbedder {
    fn model(&self) -> &ModelId {
        &self.model
    }

    fn dimensions(&self) -> usize {
        3
    }

    fn embed(&self, texts: &[&str]) -> Result<Vec<Vec<f32>>, EmbedError> {
        Ok(texts.iter().map(|_| vec![0.6, 0.8, 0.0]).collect())
    }
}

#[test]
fn lane_state_and_status_ignore_corrupt_hidden_record() {
    let h = RegHarness::new("reg-hidden");
    let decl = idea_decl();
    let view = standing_view();
    let pub_reader = ReaderFilter::tokens(vec!["group:pub".to_owned()]).expect("pub");
    let sec_reader = ReaderFilter::tokens(vec!["group:secret".to_owned()]).expect("sec");

    h.docs
        .put_declared_record(
            "ideas",
            &decl,
            "pub-1",
            json!({ "title": "public solar grid", "body": "clean power", "status": "open" }),
            env_for(
                "reg-hidden",
                &["group:pub"],
                "human:ada",
                "2026-11-30T10:00:00.000Z",
            ),
            Expect::Absent,
            LaneWrite::default(),
            &pub_reader,
        )
        .expect("put pub-1");
    h.docs
        .put_declared_record(
            "ideas",
            &decl,
            "sec-1",
            json!({ "title": "secret vault plan", "body": "hidden", "status": "open" }),
            env_for(
                "reg-hidden",
                &["group:secret"],
                "human:ada",
                "2026-11-30T10:00:01.000Z",
            ),
            Expect::Absent,
            LaneWrite::default(),
            &sec_reader,
        )
        .expect("put sec-1");

    // Corrupt `sec-1`'s `record_lane.sealed_lane` and `records.sealed_body` (lane 2).
    let s = h.schema.as_str();
    h.exec_superuser(&format!(
        "UPDATE {s}.record_lane \
         SET sealed_lane = pg_catalog.set_byte(sealed_lane, 0, \
             pg_catalog.get_byte(sealed_lane, 0) OPERATOR(pg_catalog.#) 255) \
         WHERE lane = 2; \
         UPDATE {s}.records \
         SET sealed_body = pg_catalog.set_byte(sealed_body, 0, \
             pg_catalog.get_byte(sealed_body, 0) OPERATOR(pg_catalog.#) 255) \
         WHERE rec_uid = (SELECT rec_uid FROM {s}.record_lane WHERE lane = 2);"
    ));

    // Readiness (`lane_state`), diagnostic `lane_status`, and a `pub_reader` match must NOT fail
    // on the unreadable corrupt record.
    assert_eq!(
        h.docs.lane_state("ideas", &decl).expect("lane_state"),
        LaneState::Ready
    );
    let status = h.docs.lane_status("ideas", &decl).expect("lane_status");
    assert_eq!(status.state, LaneState::Ready);
    assert_eq!(status.records, 2);

    let mq = RecordMatch {
        kind: "idea".to_owned(),
        texts: vec!["public solar grid".to_owned()],
        k: 5,
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        exclude: Vec::new(),
    };
    let page = h
        .docs
        .match_records("ideas", &decl, &mq, None, &view, &pub_reader)
        .expect("pub match succeeds despite corrupt hidden record");
    let identical_ids: Vec<&str> = page.results[0]
        .identical
        .iter()
        .map(|h| h.id.as_str())
        .collect();
    assert_eq!(identical_ids, vec!["pub-1"]);
}

#[test]
fn lane_reindex_resyncs_access_on_evidence_vectors_and_decisions() {
    let h = RegHarness::new("reg-resync");
    let decl = idea_decl();
    let view = standing_view();
    let model = test_model();
    let a1 = ReaderFilter::tokens(vec!["group:a1".to_owned()]).expect("a1");
    let a2 = ReaderFilter::tokens(vec!["group:a2".to_owned()]).expect("a2");

    let mut d1 = samples::document("own/src", &["group:a1", "group:a2"], "source", "tr-d1");
    d1.space = "reg-resync".to_owned();
    d1.envelope = env_for(
        "reg-resync",
        &["group:a1", "group:a2"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );
    let d1_meta = h.docs.put_document_held(d1, Expect::Absent).expect("doc");

    let body = json!({
        "title": "access resync title",
        "body": "unchanged wording body",
        "status": "active"
    });
    let lw = LaneWrite {
        evidence: Some(Evidence {
            doc: "own/src".to_owned(),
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
            "r-1",
            body.clone(),
            env_for(
                "reg-resync",
                &["group:a1"],
                "human:ada",
                "2026-11-30T10:00:01.000Z",
            ),
            Expect::Absent,
            lw,
            &a1,
        )
        .expect("put declared a1");
    h.docs
        .put_record_vector(
            "ideas",
            &decl,
            "r-1",
            &match_digest("access resync title").expect("digest"),
            &model,
            vec![1.0, 0.0, 0.0],
        )
        .expect("put vector");
    h.docs
        .decide_record(
            "ideas",
            &decl,
            "r-1",
            RecordDecision {
                decision: Decision::Affirm,
                by: "human:ada".to_owned(),
                at: "2026-11-30T10:00:02.000Z".to_owned(),
                assurance: Assurance::terminal(),
                trace_id: None,
            },
            &view,
            &a1,
        )
        .expect("affirm");

    // Undeclared put changes access from a1 -> a2 while keeping exact same wording.
    h.docs
        .put_record(
            "ideas",
            "idea",
            "r-1",
            body,
            env_for(
                "reg-resync",
                &["group:a2"],
                "human:ada",
                "2026-11-30T10:00:03.000Z",
            ),
            Expect::Any,
        )
        .expect("undeclared put with a2");

    // While stale, check() must NOT report spurious access_mismatch.
    assert_eq!(
        h.docs.lane_state("ideas", &decl).expect("stale"),
        LaneState::Stale
    );
    assert!(
        h.check_ok(),
        "check() must pass cleanly while kind is legitimately stale"
    );

    // Reindex rebuilds the lane and must resync evidence, vectors, and decisions to a2.
    h.docs
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("reindex");

    let rec = h
        .docs
        .read_record("ideas", &decl, "r-1", &view, &a2)
        .expect("a2 read")
        .expect("present");
    let label = rec.label.expect("standing label");
    assert_eq!(label.standing, Standing::Affirmed);
    assert!(label.source.is_some(), "evidence must remain visible to a2");

    let mq = RecordMatch {
        kind: "idea".to_owned(),
        texts: vec!["access resync title".to_owned()],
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
    let page = h
        .docs
        .match_records("ideas", &decl, &mq, Some(&mv), &view, &a2)
        .expect("a2 match");
    assert_eq!(page.meaning, MeaningState::Served(model));
    assert!(
        h.check_ok(),
        "check() must pass cleanly after access resync reindex"
    );
}

#[test]
fn lane_tampered_record_terms_fails_closed_on_find_and_match() {
    let h = RegHarness::new("reg-terms");
    let decl = idea_decl();
    let view = standing_view();
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");

    h.docs
        .put_declared_record(
            "ideas",
            &decl,
            "r-1",
            json!({ "title": "alpha beta", "body": "one", "status": "open" }),
            env_for(
                "reg-terms",
                &["space"],
                "human:ada",
                "2026-11-30T10:00:00.000Z",
            ),
            Expect::Absent,
            LaneWrite::default(),
            &reader,
        )
        .expect("put r-1");
    h.docs
        .put_declared_record(
            "ideas",
            &decl,
            "r-2",
            json!({ "title": "gamma delta", "body": "two", "status": "open" }),
            env_for(
                "reg-terms",
                &["space"],
                "human:ada",
                "2026-11-30T10:00:01.000Z",
            ),
            Expect::Absent,
            LaneWrite::default(),
            &reader,
        )
        .expect("put r-2");

    // Copy lane 1's postings onto lane 2 so lane 2 falsely claims to contain "alpha"/"beta".
    let s = h.schema.as_str();
    h.exec_superuser(&format!(
        "INSERT INTO {s}.record_terms (ns, kind, field, term_lookup, lane, tf, epoch, access) \
         SELECT ns, kind, field, term_lookup, 2, tf, epoch, access \
         FROM {s}.record_terms WHERE lane = 1 AND field = 0 \
         ON CONFLICT DO NOTHING;"
    ));

    let find_id = RecordFind {
        kind: "idea".to_owned(),
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        text: Some(TextQuery {
            query: "alpha".to_owned(),
            fields: vec![ptr("/title")],
        }),
        order: FindOrder::Id,
        after: None,
        limit: 10,
        total: true,
    };
    assert!(matches!(
        h.docs
            .find_records("ideas", &decl, &find_id, &view, &reader),
        Err(StoreError::Corrupt(_))
    ));

    let find_rank = RecordFind {
        order: FindOrder::Rank,
        ..find_id.clone()
    };
    assert!(matches!(
        h.docs
            .find_records("ideas", &decl, &find_rank, &view, &reader),
        Err(StoreError::Corrupt(_))
    ));

    let mq = RecordMatch {
        kind: "idea".to_owned(),
        texts: vec!["alpha".to_owned()],
        k: 5,
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        exclude: Vec::new(),
    };
    assert!(matches!(
        h.docs
            .match_records("ideas", &decl, &mq, None, &view, &reader),
        Err(StoreError::Corrupt(_))
    ));

    // Remove the bogus lane-2 copy and verify subtle posting tampering on a genuinely matching lane:
    // 1. A genuine match on "alpha" must NOT mask a bogus "gamma" posting on lane 1 in listed find.
    h.exec_superuser(&format!(
        "DELETE FROM {s}.record_terms WHERE lane = 2 AND term_lookup IN \
         (SELECT term_lookup FROM {s}.record_terms WHERE lane = 1 AND field = 0);"
    ));
    h.exec_superuser(&format!(
        "INSERT INTO {s}.record_terms (ns, kind, field, term_lookup, lane, tf, epoch, access) \
         SELECT ns, kind, field, term_lookup, 1, tf, epoch, access \
         FROM {s}.record_terms WHERE lane = 2 AND field = 0 \
         ON CONFLICT DO NOTHING;"
    ));
    let multi_find = RecordFind {
        kind: "idea".to_owned(),
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        text: Some(TextQuery {
            query: "alpha gamma".to_owned(),
            fields: vec![ptr("/title")],
        }),
        order: FindOrder::Id,
        after: None,
        limit: 10,
        total: true,
    };
    assert!(matches!(
        h.docs
            .find_records("ideas", &decl, &multi_find, &view, &reader),
        Err(StoreError::Corrupt(_))
    ));
    h.exec_superuser(&format!(
        "DELETE FROM {s}.record_terms WHERE lane = 1 AND term_lookup IN \
         (SELECT term_lookup FROM {s}.record_terms WHERE lane = 2 AND field = 0);"
    ));

    // 2. Tampering `tf` on a genuine posting must fail closed in listed find, ranked find, and match.
    h.exec_superuser(&format!(
        "UPDATE {s}.record_terms SET tf = tf + 1 WHERE lane = 1 AND field = 0;"
    ));
    assert!(matches!(
        h.docs
            .find_records("ideas", &decl, &find_id, &view, &reader),
        Err(StoreError::Corrupt(_))
    ));
    assert!(matches!(
        h.docs
            .find_records("ideas", &decl, &find_rank, &view, &reader),
        Err(StoreError::Corrupt(_))
    ));
    assert!(matches!(
        h.docs
            .match_records("ideas", &decl, &mq, None, &view, &reader),
        Err(StoreError::Corrupt(_))
    ));
    h.exec_superuser(&format!(
        "UPDATE {s}.record_terms SET tf = tf - 1 WHERE lane = 1 AND field = 0;"
    ));

    // 3. Moving a posting from field 0 to field 1 on lane 1 must fail closed across all-fields queries.
    h.exec_superuser(&format!(
        "UPDATE {s}.record_terms SET field = 1 WHERE lane = 1 AND field = 0;"
    ));
    let all_fields_rank = RecordFind {
        kind: "idea".to_owned(),
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        text: Some(TextQuery {
            query: "alpha".to_owned(),
            fields: Vec::new(),
        }),
        order: FindOrder::Rank,
        after: None,
        limit: 10,
        total: true,
    };
    assert!(matches!(
        h.docs
            .find_records("ideas", &decl, &all_fields_rank, &view, &reader),
        Err(StoreError::Corrupt(_))
    ));
}

#[test]
fn lane_quota_check_fails_closed_on_tampered_record_charges() {
    let h = RegHarness::new("reg-quota");
    let decl = idea_decl();
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");

    h.docs
        .put_declared_record(
            "ideas",
            &decl,
            "r-1",
            json!({ "title": "one two three", "body": "four five", "status": "open" }),
            env_for(
                "reg-quota",
                &["space"],
                "human:ada",
                "2026-11-30T10:00:00.000Z",
            ),
            Expect::Absent,
            LaneWrite::default(),
            &reader,
        )
        .expect("put r-1");

    // Tamper `record_charges.postings` down to 0 without updating its sealed mirror.
    let s = h.schema.as_str();
    h.exec_superuser(&format!(
        "UPDATE {s}.record_charges SET postings = 0 WHERE lane = 1;"
    ));

    let lw = LaneWrite {
        quota: Some(RecordQuota {
            records: 10,
            postings: 100,
        }),
        ..LaneWrite::default()
    };
    assert!(matches!(
        h.docs.put_declared_record(
            "ideas",
            &decl,
            "r-2",
            json!({ "title": "second", "body": "entry", "status": "open" }),
            env_for(
                "reg-quota",
                &["space"],
                "human:ada",
                "2026-11-30T10:00:01.000Z"
            ),
            Expect::Absent,
            lw.clone(),
            &reader,
        ),
        Err(StoreError::Corrupt(_))
    ));

    // Restore postings, then tamper `principal_lookup` on existing lane 1 to try hiding it from
    // `human:ada`'s fresh put under a tight cap of 1 record: must fail closed with `Corrupt`.
    h.exec_superuser(&format!(
        "UPDATE {s}.record_charges SET postings = 5, principal_lookup = E'\\\\xdeadbeef'::bytea \
         WHERE lane = 1;"
    ));
    let tight = LaneWrite {
        quota: Some(RecordQuota {
            records: 1,
            postings: 100,
        }),
        ..LaneWrite::default()
    };
    assert!(matches!(
        h.docs.put_declared_record(
            "ideas",
            &decl,
            "r-2",
            json!({ "title": "second", "body": "entry", "status": "open" }),
            env_for(
                "reg-quota",
                &["space"],
                "human:ada",
                "2026-11-30T10:00:02.000Z"
            ),
            Expect::Absent,
            tight,
            &reader,
        ),
        Err(StoreError::Corrupt(_))
    ));
}

#[test]
fn lane_mid_rotation_vector_and_document_mutations_move_to_current_epoch() {
    let h = RegHarness::new("reg-midrot");
    let decl = idea_decl();
    let model = test_model();
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");
    let env = env_for(
        "reg-midrot",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );

    let mut d1 = samples::document("notes/own-target", &["space"], "own body", "tr-d1");
    d1.space = "reg-midrot".to_owned();
    d1.envelope = env.clone();
    let d1_meta = h.docs.put_document(d1, Expect::Absent).expect("d1");

    let mut d2 = samples::document("notes/hold-target", &["space"], "hold body", "tr-d2");
    d2.space = "reg-midrot".to_owned();
    d2.envelope = env.clone();
    let d2_meta = h.docs.put_document(d2, Expect::Absent).expect("d2");

    for id in ["r-1", "r-2"] {
        h.docs
            .put_declared_record(
                "ideas",
                &decl,
                id,
                json!({ "title": format!("mid rotation {id}"), "body": "content", "status": "open" }),
                env.clone(),
                Expect::Absent,
                LaneWrite::default(),
                &reader,
            )
            .expect("put rec");
    }

    // Switch to epoch 2 without rotating anything yet.
    assert_eq!(h.ctx.key_admin().begin_epoch_now().expect("ep2"), 2);
    let s = h.schema.as_str();

    // 1. `put_record_vector` on epoch-1 lane 1 must move all lane-1 tables onto epoch 2.
    h.docs
        .put_record_vector(
            "ideas",
            &decl,
            "r-1",
            &match_digest("mid rotation r-1").expect("digest"),
            &model,
            vec![1.0, 0.0, 0.0],
        )
        .expect("put vector on ep2");
    for tbl in [
        "record_lane",
        "record_terms",
        "record_keys",
        "record_vectors",
        "record_charges",
    ] {
        assert_eq!(
            h.query_i64(&format!(
                "SELECT count(*) FROM {s}.{tbl} WHERE lane = 1 AND epoch <> 2;"
            )),
            0,
            "{tbl} for lane 1 must be on epoch 2 immediately after put_record_vector"
        );
    }

    // 2. `reindex_records(vectors_only = true)` embedding lane 2 must move lane 2 onto epoch 2.
    let emb = StubEmbedder { model };
    let rep = h
        .docs
        .reindex_records("ideas", &decl, &|_| Vec::new(), Some(&emb), true)
        .expect("vectors_only reindex");
    assert_eq!(rep.vectors_written, 1);
    for tbl in [
        "record_lane",
        "record_terms",
        "record_keys",
        "record_vectors",
        "record_charges",
    ] {
        assert_eq!(
            h.query_i64(&format!(
                "SELECT count(*) FROM {s}.{tbl} WHERE lane = 2 AND epoch <> 2;"
            )),
            0,
            "{tbl} for lane 2 must be on epoch 2 immediately after reindex_records(vectors_only)"
        );
    }

    // 3. `mark_document_own` on epoch-1 `d1` must move `d1`'s `documents` and `doc_standing` to ep2.
    h.docs
        .mark_document_own(
            OwnMark {
                doc: "notes/own-target".to_owned(),
                doc_hash: d1_meta.content_hash,
                speaker: None,
                by: "human:ada".to_owned(),
                at: "2026-11-30T10:01:00.000Z".to_owned(),
                assurance: Assurance::terminal(),
                trace_id: None,
            },
            &reader,
        )
        .expect("mark own");
    assert_eq!(
        h.query_i64(&format!(
            "SELECT count(*) FROM {s}.documents WHERE epoch = 2;"
        )),
        1,
        "mark_document_own must move documents row to epoch 2"
    );

    // 4. Switch to epoch 3; `unmark_document_own_by` on `d1` and `hold_document` on `d2` must
    //    both move their `documents` and `doc_standing` rows onto epoch 3.
    assert_eq!(h.ctx.key_admin().begin_epoch_now().expect("ep3"), 3);
    h.docs
        .unmark_document_own_by(
            "notes/own-target",
            "2026-11-30T10:02:00.000Z",
            None,
            Some("human:ada"),
            &reader,
        )
        .expect("unmark own");
    assert!(
        h.docs
            .hold_document("notes/hold-target", &d2_meta.content_hash)
            .expect("hold d2")
    );
    assert_eq!(
        h.query_i64(&format!(
            "SELECT count(*) FROM {s}.documents WHERE epoch <> 3;"
        )),
        0,
        "both mutated documents must now be on epoch 3"
    );
    assert_eq!(
        h.query_i64(&format!(
            "SELECT count(*) FROM {s}.doc_standing WHERE epoch <> 3;"
        )),
        0,
        "both doc_standing rows must now be on epoch 3"
    );
    assert!(h.check_ok(), "check() must pass cleanly");
}

#[test]
fn lane_delete_record_cascades_derived_rows_while_rewrites_preserve_lane() {
    let h = RegHarness::new("reg-cascade");
    let decl = idea_decl();
    let view = standing_view();
    let model = test_model();
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");
    let env = env_for(
        "reg-cascade",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );

    let mut d1 = samples::document("own/doc", &["space"], "body", "tr-c1");
    d1.space = "reg-cascade".to_owned();
    d1.envelope = env.clone();
    let d1_meta = h.docs.put_document_held(d1, Expect::Absent).expect("doc");

    let lw = LaneWrite {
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
            "r-1",
            json!({ "title": "cascade target", "body": "cascade body", "status": "open" }),
            env.clone(),
            Expect::Absent,
            lw,
            &reader,
        )
        .expect("put r-1");
    h.docs
        .put_record_vector(
            "ideas",
            &decl,
            "r-1",
            &match_digest("cascade target").expect("digest"),
            &model,
            vec![1.0, 0.0, 0.0],
        )
        .expect("put vector");

    // Epoch switch + in-place overwrite + rotation must preserve `rec_uid` and the lane.
    assert_eq!(h.ctx.key_admin().begin_epoch_now().expect("ep2"), 2);
    h.docs
        .put_declared_record(
            "ideas",
            &decl,
            "r-1",
            json!({ "title": "cascade target", "body": "cascade body", "status": "closed" }),
            env,
            Expect::Any,
            LaneWrite::default(),
            &reader,
        )
        .expect("overwrite r-1 on ep2");
    while h
        .ctx
        .key_admin()
        .rotate_step(64)
        .expect("rotate")
        .remaining_rows
        > 0
    {}
    let s = h.schema.as_str();
    assert_eq!(
        h.query_i64(&format!("SELECT count(*) FROM {s}.record_lane;")),
        1
    );
    assert_eq!(
        h.query_i64(&format!("SELECT count(*) FROM {s}.record_evidence;")),
        1
    );
    assert_eq!(
        h.query_i64(&format!("SELECT count(*) FROM {s}.record_vectors;")),
        1
    );

    // Deleting the logical `records` row must immediately cascade every derived lane table.
    h.exec_superuser(&format!("DELETE FROM {s}.records;"));
    for tbl in [
        "record_lane",
        "record_terms",
        "record_keys",
        "record_vectors",
        "record_evidence",
        "record_charges",
    ] {
        assert_eq!(
            h.query_i64(&format!("SELECT count(*) FROM {s}.{tbl};")),
            0,
            "{tbl} must cascade-delete when parent records row is deleted"
        );
    }

    let mq = RecordMatch {
        kind: "idea".to_owned(),
        texts: vec!["cascade target".to_owned()],
        k: 5,
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        exclude: Vec::new(),
    };
    let page = h
        .docs
        .match_records("ideas", &decl, &mq, None, &view, &reader)
        .expect("match after delete");
    assert!(page.results[0].identical.is_empty());
    assert!(page.results[0].nearest.is_empty());
}

#[test]
fn lane_archive_carry_keys_rewraps_standing_and_memory_together() {
    let h = RegHarness::new("reg-carry");
    let decl = idea_decl();
    let view = standing_view();
    let model = test_model();
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");
    let env = env_for(
        "reg-carry",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );

    let mut d1 = samples::document("own/src", &["space"], "charter", "tr-k1");
    d1.space = "reg-carry".to_owned();
    d1.envelope = env.clone();
    let d1_meta = h.docs.put_document_held(d1, Expect::Absent).expect("d1");
    h.docs
        .mark_document_own(
            OwnMark {
                doc: "own/src".to_owned(),
                doc_hash: d1_meta.content_hash.clone(),
                speaker: Some("human:ada".to_owned()),
                by: "human:ada".to_owned(),
                at: "2026-11-30T10:00:02.000Z".to_owned(),
                assurance: Assurance::terminal(),
                trace_id: None,
            },
            &reader,
        )
        .expect("mark own");

    let lw = LaneWrite {
        evidence: Some(Evidence {
            doc: "own/src".to_owned(),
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
            "r-1",
            json!({ "title": "carry keys standing", "body": "with memory", "status": "open" }),
            env.clone(),
            Expect::Absent,
            lw,
            &reader,
        )
        .expect("put r-1");
    h.docs
        .put_record_vector(
            "ideas",
            &decl,
            "r-1",
            &match_digest("carry keys standing").expect("digest"),
            &model,
            vec![0.6, 0.8, 0.0],
        )
        .expect("put vector");
    h.docs
        .decide_record(
            "ideas",
            &decl,
            "r-1",
            RecordDecision {
                decision: Decision::Affirm,
                by: "human:ada".to_owned(),
                at: "2026-11-30T10:00:03.000Z".to_owned(),
                assurance: Assurance::terminal(),
                trace_id: None,
            },
            &view,
            &reader,
        )
        .expect("affirm");

    // Also seed a memory record so `carry_memory_keys_after_import` exercises both subsystems.
    let mut mem_entry = samples::memory_entry(
        1,
        "human:ada",
        &["space"],
        "Carry standing memory",
        "remembered fact alongside standing lane",
    );
    mem_entry.scope.space = "reg-carry".to_owned();
    mem_entry.envelope.space = "reg-carry".to_owned();
    samples::agree(&mut mem_entry);
    let mem_id = mem_entry.id.clone();
    let batch = samples::memory_batch(samples::MEMORY_AT, vec![mem_entry]);
    h.memory.write(batch).expect("write memory");

    let snap = h.admin.snapshot().expect("src snap");
    let src_arc = snap.archive_digest().expect("src arc");
    let src_content = snap.content_digest().expect("src content");
    let mut items = Vec::new();
    snap.export(&mut |item| {
        items.push(item);
        Ok(())
    })
    .expect("export");
    drop(snap);

    // The keys are carried before the import (#4539 row 26, D251: an import without them is
    // refused), then the target is reopened with a fresh Keyring cache (as conformance does).
    let (dst_ctx, _dst_docs, _dst_mem, _dst_admin) =
        h.open_second_space("reg-carry-dst", "reg-carry");
    carry_memory_keys_after_import(&h.pg_kr, &h.ctx, &dst_ctx)
        .expect("carry_memory_keys_after_import");

    let fresh_kr = Arc::new(Keyring::new(Arc::clone(&h.pg_kr) as Arc<dyn KeyringBackend>));
    let dst_ctx = PgSpaceContext::new(
        h.content_pool.clone(),
        fresh_kr,
        "main",
        "reg-carry",
        dst_ctx.schema().clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let dst_docs = PgDocumentStore::new(dst_ctx.clone());
    let dst_mem = PgMemoryStore::new(dst_ctx.clone());
    let dst_admin = PgSpaceAdmin::new(dst_ctx);
    let mut iter = items.into_iter().map(Ok);
    dst_admin.import(&mut iter).expect("import dst");

    assert!(
        check_no_fail(&dst_admin),
        "check() must pass cleanly after carry_memory_keys_after_import"
    );
    assert_eq!(
        dst_docs
            .read_record("ideas", &decl, "r-1", &view, &reader)
            .expect("dst read"),
        h.docs
            .read_record("ideas", &decl, "r-1", &view, &reader)
            .expect("src read")
    );
    assert_eq!(
        dst_docs
            .document_own("own/src", &view, &reader)
            .expect("dst own"),
        h.docs
            .document_own("own/src", &view, &reader)
            .expect("src own")
    );
    let got_mem = dst_mem
        .get(
            &mem_id,
            AsOf::at(samples::MEMORY_AT),
            ReadFlags::at(samples::MEMORY_AT),
            &reader,
        )
        .expect("dst get memory")
        .expect("memory present");
    assert_eq!(got_mem.text, "remembered fact alongside standing lane");

    let dst_snap = dst_admin.snapshot().expect("dst snap");
    assert_eq!(dst_snap.archive_digest().expect("dst arc"), src_arc);
    assert_eq!(dst_snap.content_digest().expect("dst content"), src_content);
}

#[test]
fn lane_stale_archive_restore_preserves_bindings_and_allows_unindexable() {
    let h = RegHarness::new("reg-stale-arc");
    let decl = idea_decl();
    let view = standing_view();
    let model = test_model();
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");
    let env = env_for(
        "reg-stale-arc",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );

    let mut d1 = samples::document("own/src", &["space"], "source text", "tr-s1");
    d1.space = "reg-stale-arc".to_owned();
    d1.envelope = env.clone();
    let d1_meta = h.docs.put_document_held(d1, Expect::Absent).expect("doc");

    let lw = LaneWrite {
        evidence: Some(Evidence {
            doc: "own/src".to_owned(),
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
            "r-changed",
            json!({ "title": "original wording", "body": "body", "status": "open" }),
            env.clone(),
            Expect::Absent,
            lw,
            &reader,
        )
        .expect("put r-changed");
    h.docs
        .put_record_vector(
            "ideas",
            &decl,
            "r-changed",
            &match_digest("original wording").expect("digest"),
            &model,
            vec![1.0, 0.0, 0.0],
        )
        .expect("put vec");
    h.docs
        .decide_record(
            "ideas",
            &decl,
            "r-changed",
            RecordDecision {
                decision: Decision::Affirm,
                by: "human:ada".to_owned(),
                at: "2026-11-30T10:00:01.000Z".to_owned(),
                assurance: Assurance::terminal(),
                trace_id: None,
            },
            &view,
            &reader,
        )
        .expect("affirm r-changed");

    h.docs
        .put_declared_record(
            "ideas",
            &decl,
            "r-bad",
            json!({ "title": "will break", "body": "body", "status": "open" }),
            env.clone(),
            Expect::Absent,
            LaneWrite::default(),
            &reader,
        )
        .expect("put r-bad");

    // Undeclared puts change `r-changed`'s wording and make `r-bad` unindexable (non-string title).
    h.docs
        .put_record(
            "ideas",
            "idea",
            "r-changed",
            json!({ "title": "completely altered wording", "body": "body", "status": "open" }),
            env_for(
                "reg-stale-arc",
                &["space"],
                "human:ada",
                "2026-11-30T10:00:02.000Z",
            ),
            Expect::Any,
        )
        .expect("undeclared wording change");
    h.docs
        .put_record(
            "ideas",
            "idea",
            "r-bad",
            json!({ "title": 12345, "body": "body", "status": "open" }),
            env_for(
                "reg-stale-arc",
                &["space"],
                "human:ada",
                "2026-11-30T10:00:03.000Z",
            ),
            Expect::Any,
        )
        .expect("undeclared unindexable body");

    // Export stale archive and restore into BOTH a fresh PostgreSQL space AND an embedded
    // `SqliteStore` space (cross-backend PG -> Embedded parity).
    let snap = h.admin.snapshot().expect("snap");
    let mut items = Vec::new();
    snap.export(&mut |item| {
        items.push(item);
        Ok(())
    })
    .expect("export stale");
    drop(snap);

    let (_dst_ctx, dst_docs, _dst_mem, dst_admin) =
        h.open_second_space("reg-stale-arc-dst", "reg-stale-arc");
    let mut iter = items.clone().into_iter().map(Ok);
    dst_admin.import(&mut iter).expect("import stale archive");
    assert!(
        check_no_fail(&dst_admin),
        "stale imported space must pass check()"
    );
    assert_eq!(
        dst_docs.lane_state("ideas", &decl).expect("stale state"),
        LaneState::Stale
    );

    // Reindex must drop old affirmation, evidence, and vector for `r-changed`, and unindex `r-bad`.
    let rep = dst_docs
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("reindex restored stale");
    assert_eq!(rep.unindexed, 1);
    assert_eq!(rep.wordings_changed, 1);

    let rec = dst_docs
        .read_record("ideas", &decl, "r-changed", &view, &reader)
        .expect("read r-changed")
        .expect("present");
    let label = rec.label.expect("label");
    assert_eq!(
        label.standing,
        Standing::Unverified,
        "changed wording must NOT remain Affirmed or Attested after stale archive restore"
    );
    assert!(label.source.is_none(), "stale evidence must be dropped");

    let mq = RecordMatch {
        kind: "idea".to_owned(),
        texts: vec!["completely altered wording".to_owned()],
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
    let page = dst_docs
        .match_records("ideas", &decl, &mq, Some(&mv), &view, &reader)
        .expect("match");
    assert_eq!(
        page.meaning,
        MeaningState::Incomplete,
        "stale vector must be dropped when match field changed before export"
    );
    assert!(check_no_fail(&dst_admin));

    // Cross-backend PG -> Embedded restore of the exact same stale archive:
    let emb_dir = tempfile::tempdir().expect("emb dir");
    let emb_space = umbel_store_embedded::EmbeddedBackend::new(
        emb_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    )
    .open_space_concrete("reg-stale-arc")
    .expect("open embedded");
    let emb_store = emb_space.sqlite;
    let emb_admin = emb_space.admin;
    let mut emb_iter = items.into_iter().map(Ok);
    emb_admin
        .import(&mut emb_iter)
        .expect("embedded must import PostgreSQL stale archive including unindexable body");
    let emb_rep = emb_store
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("embedded reindex");
    assert_eq!(emb_rep.unindexed, 1);
    assert_eq!(emb_rep.wordings_changed, 1);
    let emb_rec = emb_store
        .read_record("ideas", &decl, "r-changed", &view, &reader)
        .expect("emb read")
        .expect("present");
    let emb_lbl = emb_rec.label.expect("emb label");
    assert_eq!(emb_lbl.standing, Standing::Unverified);
    assert!(emb_lbl.source.is_none());
    let emb_page = emb_store
        .match_records("ideas", &decl, &mq, Some(&mv), &view, &reader)
        .expect("emb match");
    assert_eq!(
        emb_page.meaning,
        MeaningState::Incomplete,
        "embedded must drop stale vector on restored wording edit"
    );

    // Cross-backend Embedded -> PG stale archive restore:
    let emb_src_dir = tempfile::tempdir().expect("emb src dir");
    let emb_src_space = umbel_store_embedded::EmbeddedBackend::new(
        emb_src_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    )
    .open_space_concrete("reg-stale-emb-src")
    .expect("open emb src");
    let emb_src = emb_src_space.sqlite;
    let emb_src_admin = emb_src_space.admin;
    let emb_env = env_for(
        "reg-stale-emb-src",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );
    let mut ed1 = samples::document("own/src", &["space"], "source text", "tr-e1");
    ed1.space = "reg-stale-emb-src".to_owned();
    ed1.envelope = emb_env.clone();
    let ed1_meta = emb_src.put_document_held(ed1, Expect::Absent).expect("ed1");
    emb_src
        .put_declared_record(
            "ideas",
            &decl,
            "e-changed",
            json!({ "title": "embedded original", "body": "body", "status": "open" }),
            emb_env.clone(),
            Expect::Absent,
            LaneWrite {
                evidence: Some(Evidence {
                    doc: "own/src".to_owned(),
                    doc_hash: ed1_meta.content_hash,
                    units: vec![1],
                    rule: "sentences/1".to_owned(),
                    speaker: None,
                    verbatim: true,
                }),
                ..LaneWrite::default()
            },
            &reader,
        )
        .expect("emb put e-changed");
    emb_src
        .put_record_vector(
            "ideas",
            &decl,
            "e-changed",
            &match_digest("embedded original").expect("digest"),
            &model,
            vec![1.0, 0.0, 0.0],
        )
        .expect("emb vec");
    emb_src
        .put_declared_record(
            "ideas",
            &decl,
            "e-bad",
            json!({ "title": "emb valid", "body": "body", "status": "open" }),
            emb_env.clone(),
            Expect::Absent,
            LaneWrite::default(),
            &reader,
        )
        .expect("emb put e-bad");
    emb_src
        .put_record(
            "ideas",
            "idea",
            "e-changed",
            json!({ "title": "embedded altered", "body": "body", "status": "open" }),
            emb_env.clone(),
            Expect::Any,
        )
        .expect("emb wording change");
    emb_src
        .put_record(
            "ideas",
            "idea",
            "e-bad",
            json!({ "title": 777, "body": "body", "status": "open" }),
            emb_env,
            Expect::Any,
        )
        .expect("emb unindexable");

    let emb_snap = emb_src_admin.snapshot().expect("emb snap");
    let mut emb_items = Vec::new();
    emb_snap
        .export(&mut |item| {
            emb_items.push(item);
            Ok(())
        })
        .expect("emb export");
    drop(emb_snap);

    let (_pg_dst_ctx, pg_dst_docs, _pg_dst_mem, pg_dst_admin) =
        h.open_second_space("reg-stale-emb-to-pg", "reg-stale-emb-src");
    let mut pg_iter = emb_items.into_iter().map(Ok);
    pg_dst_admin
        .import(&mut pg_iter)
        .expect("PG must import embedded stale archive");
    let pg_rep = pg_dst_docs
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("PG reindex");
    assert_eq!(pg_rep.unindexed, 1);
    assert_eq!(pg_rep.wordings_changed, 1);
    let pg_rec = pg_dst_docs
        .read_record("ideas", &decl, "e-changed", &view, &reader)
        .expect("pg read")
        .expect("present");
    let pg_lbl = pg_rec.label.expect("pg label");
    assert_eq!(pg_lbl.standing, Standing::Unverified);
    assert!(pg_lbl.source.is_none());
    let pg_match = pg_dst_docs
        .match_records(
            "ideas",
            &decl,
            &RecordMatch {
                kind: "idea".to_owned(),
                texts: vec!["embedded altered".to_owned()],
                k: 5,
                keys: Vec::new(),
                standings: Vec::new(),
                verified_only: false,
                exclude: Vec::new(),
            },
            Some(&mv),
            &view,
            &reader,
        )
        .expect("pg match");
    assert_eq!(pg_match.meaning, MeaningState::Incomplete);
    assert!(check_no_fail(&pg_dst_admin));
}

#[test]
fn lane_reindex_resyncs_decision_access_on_unindexable_body() {
    let h = RegHarness::new("reg-unidx-dec");
    let decl = idea_decl();
    let view = standing_view();
    let a1 = ReaderFilter::tokens(vec!["group:a1".to_owned()]).expect("a1");
    let a2 = ReaderFilter::tokens(vec!["group:a2".to_owned()]).expect("a2");

    h.docs
        .put_declared_record(
            "ideas",
            &decl,
            "r-1",
            json!({ "title": "original title", "body": "body", "status": "open" }),
            env_for(
                "reg-unidx-dec",
                &["group:a1"],
                "human:ada",
                "2026-11-30T10:00:00.000Z",
            ),
            Expect::Absent,
            LaneWrite::default(),
            &a1,
        )
        .expect("put r-1");
    h.docs
        .decide_record(
            "ideas",
            &decl,
            "r-1",
            RecordDecision {
                decision: Decision::Affirm,
                by: "human:ada".to_owned(),
                at: "2026-11-30T10:00:01.000Z".to_owned(),
                assurance: Assurance::terminal(),
                trace_id: None,
            },
            &view,
            &a1,
        )
        .expect("affirm");

    // Undeclared put changes access a1 -> a2 AND makes body unindexable.
    h.docs
        .put_record(
            "ideas",
            "idea",
            "r-1",
            json!({ "title": 999, "body": "body", "status": "open" }),
            env_for(
                "reg-unidx-dec",
                &["group:a2"],
                "human:ada",
                "2026-11-30T10:00:02.000Z",
            ),
            Expect::Any,
        )
        .expect("undeclared unindexable a2");

    let rep = h
        .docs
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("reindex");
    assert_eq!(rep.unindexed, 1);

    // Retained `record_decisions` row must now match `records.access` (`group:a2`), not `group:a1`.
    let s = h.schema.as_str();
    let matching_access = h.query_i64(&format!(
        "SELECT count(*) FROM {s}.record_decisions d \
         JOIN {s}.records r ON r.ns = d.ns AND r.kind = d.kind AND r.id_lookup = d.id_lookup \
         WHERE d.access = r.access;"
    ));
    assert_eq!(
        matching_access, 1,
        "retained decision must resync access to group:a2 even on unindexable body"
    );
    assert!(
        h.docs
            .read_record("ideas", &decl, "r-1", &view, &a2)
            .expect("a2 read")
            .is_none()
    );
    assert!(h.check_ok());

    // Round 3 Blocker #5: export & restore must preserve retained decision history for unindexed
    // records (both PG -> PG and PG -> Embedded) without fabricating a lane row.
    let snap = h.admin.snapshot().expect("snap unindexed");
    let src_arc = snap.archive_digest().expect("src arc");
    let mut items = Vec::new();
    snap.export(&mut |item| {
        items.push(item);
        Ok(())
    })
    .expect("export unindexed");
    drop(snap);

    let (dst_ctx, dst_docs, _dst_mem, dst_admin) =
        h.open_second_space("reg-unidx-dec-dst", "reg-unidx-dec");
    let mut iter = items.clone().into_iter().map(Ok);
    dst_admin.import(&mut iter).expect("import unindexed");
    assert!(check_no_fail(&dst_admin));
    let dst_s = dst_ctx.schema().as_str();
    assert_eq!(
        h.query_i64(&format!("SELECT count(*) FROM {dst_s}.record_lane;")),
        0,
        "restored unindexed record must NOT have a record_lane row"
    );
    assert_eq!(
        h.query_i64(&format!(
            "SELECT count(*) FROM {dst_s}.record_decisions d \
             JOIN {dst_s}.records r ON r.ns = d.ns AND r.kind = d.kind AND r.id_lookup = d.id_lookup \
             WHERE d.access = r.access;"
        )),
        1,
        "restored unindexed record must preserve its decision history with a2 access"
    );
    let dst_snap = dst_admin.snapshot().expect("dst snap");
    assert_eq!(dst_snap.archive_digest().expect("dst arc"), src_arc);
    drop(dst_snap);
    assert!(
        dst_docs
            .read_record("ideas", &decl, "r-1", &view, &a2)
            .expect("dst a2 read")
            .is_none()
    );

    // Also verify PG -> Embedded preserves the unindexed decision history with identical digest.
    let emb_dir = tempfile::tempdir().expect("emb dir");
    let emb_space = umbel_store_embedded::EmbeddedBackend::new(
        emb_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    )
    .open_space_concrete("reg-unidx-dec")
    .expect("open emb");
    let emb_store = emb_space.sqlite;
    let emb_admin = emb_space.admin;
    let mut emb_iter = items.into_iter().map(Ok);
    emb_admin
        .import(&mut emb_iter)
        .expect("emb import unindexed");
    let emb_snap = emb_admin.snapshot().expect("emb snap");
    assert_eq!(
        emb_snap.archive_digest().expect("emb arc"),
        src_arc,
        "embedded and PG must produce identical archive_digest for unindexed retained decisions"
    );
    assert!(
        emb_store
            .read_record("ideas", &decl, "r-1", &view, &a2)
            .expect("emb a2 read")
            .is_none()
    );
}

#[test]
fn lane_ready_unindexed_zero_decisions_and_unbound_stale_archive() {
    let h = RegHarness::new("reg-r4-par");
    let decl = idea_decl();
    let reader = ReaderFilter::tokens(["space"]).expect("reader");
    let view = standing_view();
    let model = test_model();
    let env = env_for(
        "reg-r4-par",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );

    // R4 Blocker #5: a completed rebuild that leaves one invalid record, zero lanes, and zero
    // decisions is `Ready`; restoring it into PG and Embedded must preserve `LaneState::Ready`
    // and identical `archive_digest`.
    h.docs
        .put_record(
            "ideas",
            "idea",
            "only-bad",
            json!({ "title": 42, "status": "open" }),
            env,
            Expect::Absent,
        )
        .expect("put invalid");
    let rep = h
        .docs
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("reindex invalid-only kind");
    assert_eq!(rep.unindexed, 1);
    assert_eq!(
        h.docs.lane_state("ideas", &decl).expect("src state"),
        LaneState::Ready,
        "completed rebuild with 1 invalid record must be Ready"
    );

    let snap = h.admin.snapshot().expect("src snap");
    let src_digest = snap.archive_digest().expect("src digest");
    let mut items = Vec::new();
    snap.export(&mut |item| {
        items.push(item);
        Ok(())
    })
    .expect("export ready unindexed");
    drop(snap);

    let (_dst_ctx, dst_docs, _dst_mem, dst_admin) =
        h.open_second_space("reg-r4-par-dst", "reg-r4-par");
    let mut pg_iter = items.clone().into_iter().map(Ok);
    dst_admin.import(&mut pg_iter).expect("pg import");
    assert_eq!(
        dst_docs.lane_state("ideas", &decl).expect("pg dst state"),
        LaneState::Ready,
        "PG restore must keep Ready state for unindexed-only kind with zero decisions (R4 Blocker #5)"
    );
    let dst_snap = dst_admin.snapshot().expect("dst snap");
    assert_eq!(dst_snap.archive_digest().expect("dst digest"), src_digest);
    drop(dst_snap);

    let emb_dir = tempfile::tempdir().expect("emb dir");
    let emb_space = umbel_store_embedded::EmbeddedBackend::new(
        emb_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    )
    .open_space_concrete("reg-r4-par")
    .expect("open emb");
    let mut emb_iter = items.into_iter().map(Ok);
    emb_space.admin.import(&mut emb_iter).expect("emb import");
    assert_eq!(
        emb_space
            .sqlite
            .lane_state("ideas", &decl)
            .expect("emb dst state"),
        LaneState::Ready,
        "Embedded restore must keep Ready state for unindexed-only kind with zero decisions (R4 Blocker #5)"
    );
    let emb_snap = emb_space.admin.snapshot().expect("emb snap");
    assert_eq!(emb_snap.archive_digest().expect("emb digest"), src_digest);
    drop(emb_snap);

    // R4 Blocker #1: older stale archive lacking `laneWordingHash`/`laneMatchDigest` for an
    // un-affirmed edited record must clear unproven evidence and vectors on import in BOTH PG
    // and Embedded.
    let (_s2_ctx, s2_docs, _s2_mem, s2_admin) =
        h.open_second_space("reg-r4-old-stale-src", "reg-r4-old-stale");
    let env2 = env_for(
        "reg-r4-old-stale",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );
    let mut doc = samples::document("own/src", &["space"], "source text", "tr-r4-d");
    doc.space = "reg-r4-old-stale".to_owned();
    doc.envelope = env2.clone();
    let doc_meta = s2_docs.put_document_held(doc, Expect::Absent).expect("doc");
    s2_docs
        .put_declared_record(
            "ideas",
            &decl,
            "old-stale-1",
            json!({ "title": "original wording", "body": "body", "status": "open" }),
            env2.clone(),
            Expect::Absent,
            LaneWrite {
                evidence: Some(Evidence {
                    doc: "own/src".to_owned(),
                    doc_hash: doc_meta.content_hash,
                    units: vec![1],
                    rule: "sentences/1".to_owned(),
                    speaker: None,
                    verbatim: true,
                }),
                ..LaneWrite::default()
            },
            &reader,
        )
        .expect("put old-stale-1");
    s2_docs
        .put_record_vector(
            "ideas",
            &decl,
            "old-stale-1",
            &match_digest("original wording").expect("orig digest"),
            &model,
            vec![1.0, 0.0, 0.0],
        )
        .expect("vec old-stale-1");
    s2_docs
        .put_record(
            "ideas",
            "idea",
            "old-stale-1",
            json!({ "title": "edited wording", "body": "body", "status": "open" }),
            env2,
            Expect::Any,
        )
        .expect("edit old-stale-1");
    let snap2 = s2_admin.snapshot().expect("snap2");
    let mut legacy_stale_items = Vec::new();
    snap2
        .export(&mut |mut item| {
            // Strip `laneWordingHash` and `laneMatchDigest` to simulate an older stale archive.
            if let umbel_store::archive::ArchiveItem::Record {
                standing: Some(serde_json::Value::Object(ref mut map)),
                ..
            } = item
            {
                map.remove("laneWordingHash");
                map.remove("laneMatchDigest");
            }
            legacy_stale_items.push(item);
            Ok(())
        })
        .expect("export legacy stale");
    drop(snap2);

    let mq = RecordMatch {
        kind: "idea".to_owned(),
        texts: vec!["edited wording".to_owned()],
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

    let (_pg_old_ctx, pg_old_docs, _pg_old_mem, pg_old_admin) =
        h.open_second_space("reg-r4-old-stale-pg", "reg-r4-old-stale");
    let mut pg_old_iter = legacy_stale_items.clone().into_iter().map(Ok);
    pg_old_admin
        .import(&mut pg_old_iter)
        .expect("pg old import");
    pg_old_docs
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("pg old reindex");
    let pg_rec = pg_old_docs
        .read_record("ideas", &decl, "old-stale-1", &view, &reader)
        .expect("pg read")
        .expect("present");
    assert_eq!(
        pg_rec.label.as_ref().unwrap().standing,
        Standing::Unverified
    );
    assert!(pg_rec.label.as_ref().unwrap().source.is_none());
    let pg_page = pg_old_docs
        .match_records("ideas", &decl, &mq, Some(&mv), &view, &reader)
        .expect("pg match");
    assert_eq!(pg_page.meaning, MeaningState::Incomplete);

    let emb_old_dir = tempfile::tempdir().expect("emb old dir");
    let emb_old = umbel_store_embedded::EmbeddedBackend::new(
        emb_old_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    )
    .open_space_concrete("reg-r4-old-stale")
    .expect("open emb old");
    let mut emb_old_iter = legacy_stale_items.into_iter().map(Ok);
    emb_old
        .admin
        .import(&mut emb_old_iter)
        .expect("emb old import");
    emb_old
        .sqlite
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("emb old reindex");
    let emb_rec = emb_old
        .sqlite
        .read_record("ideas", &decl, "old-stale-1", &view, &reader)
        .expect("emb read")
        .expect("present");
    assert_eq!(
        emb_rec.label.as_ref().unwrap().standing,
        Standing::Unverified
    );
    assert!(emb_rec.label.as_ref().unwrap().source.is_none());
    let emb_page = emb_old
        .sqlite
        .match_records("ideas", &decl, &mq, Some(&mv), &view, &reader)
        .expect("emb match");
    assert_eq!(emb_page.meaning, MeaningState::Incomplete);

    // R5 Blocker #3: both PG and Embedded importers must atomically reject an archive containing
    // conflicting declarations for the same `(ns, kind)`, leaving the target store empty.
    let (_c_ctx, c_docs, _c_mem, c_admin) =
        h.open_second_space("reg-r5-conflict-src", "reg-r5-conflict");
    let env_c = env_for(
        "reg-r5-conflict",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );
    for (rid, title) in [("c-1", "first record"), ("c-2", "second record")] {
        c_docs
            .put_declared_record(
                "ideas",
                &decl,
                rid,
                json!({ "title": title, "body": "body", "status": "open" }),
                env_c.clone(),
                Expect::Absent,
                LaneWrite::default(),
                &reader,
            )
            .expect("put c record");
    }
    let alt_decl = RecordDecl {
        text: vec![ptr("/title")],
        ..decl.clone()
    };
    let c_snap = c_admin.snapshot().expect("c snap");
    let mut conflict_items = Vec::new();
    c_snap
        .export(&mut |mut item| {
            if let umbel_store::archive::ArchiveItem::Record {
                ref id,
                standing: Some(serde_json::Value::Object(ref mut map)),
                ..
            } = item
                && id == "c-2"
            {
                map.insert("decl".to_owned(), alt_decl.to_json());
            }
            conflict_items.push(item);
            Ok(())
        })
        .expect("export conflict");
    drop(c_snap);

    let (pg_c_ctx, _pg_c_docs, _pg_c_mem, pg_c_admin) =
        h.open_second_space("reg-r5-conflict-pg", "reg-r5-conflict");
    let mut pg_c_iter = conflict_items.clone().into_iter().map(Ok);
    let pg_c_err = pg_c_admin
        .import(&mut pg_c_iter)
        .expect_err("PG must reject conflicting declarations for one kind (R5 Blocker #3)");
    assert!(
        matches!(pg_c_err, StoreError::Invalid(_)),
        "expected Invalid, got {pg_c_err:?}"
    );
    let pg_c_s = pg_c_ctx.schema().as_str();
    assert_eq!(
        h.query_i64(&format!("SELECT count(*) FROM {pg_c_s}.records;")),
        0,
        "PG conflicting-declaration rejection must be atomic"
    );

    let emb_c_dir = tempfile::tempdir().expect("emb conflict dir");
    let emb_c = umbel_store_embedded::EmbeddedBackend::new(
        emb_c_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    )
    .open_space_concrete("reg-r5-conflict")
    .expect("open emb conflict");
    let mut emb_c_iter = conflict_items.into_iter().map(Ok);
    let emb_c_err = emb_c
        .admin
        .import(&mut emb_c_iter)
        .expect_err("Embedded must reject conflicting declarations for one kind (R5 Blocker #3)");
    assert!(
        matches!(emb_c_err, StoreError::Invalid(_)),
        "expected Invalid, got {emb_c_err:?}"
    );
    assert_eq!(
        emb_c
            .sqlite
            .list_records("ideas", "idea", None, 10, &reader)
            .expect("emb list")
            .items
            .len(),
        0,
        "Embedded conflicting-declaration rejection must be atomic"
    );
}

#[test]
fn lane_direct_v1_restore_handles_numeric_title_and_plain_sibling() {
    let h = RegHarness::new("reg-r6-v1dir");
    let decl = idea_decl();
    let reader = ReaderFilter::tokens(["space"]).expect("reader");
    let view = standing_view();
    let env = env_for(
        "reg-r6-v1dir",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );

    // Build a realistic schema-v1 backup containing:
    // 1. `v1-num`: originally declared + affirmed, later overwritten on v1 with a numeric title
    //    (999) while its archived `standing` kept `kindStale: false` and no binding fields
    //    (R6 Blocker #1).
    // 2. `v1-plain`: a plain sibling record of the same `(ns, kind)` written on v1 with
    //    `standing: None` (R6 Blocker #2).
    h.docs
        .put_declared_record(
            "ideas",
            &decl,
            "v1-num",
            json!({ "title": "original title", "body": "body", "status": "open" }),
            env.clone(),
            Expect::Absent,
            LaneWrite::default(),
            &reader,
        )
        .expect("put v1-num");
    h.docs
        .decide_record(
            "ideas",
            &decl,
            "v1-num",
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
        .expect("affirm v1-num");
    let snap_orig = h.admin.snapshot().expect("snap orig");
    let mut orig_v1_standing = None;
    snap_orig
        .export(&mut |item| {
            if let umbel_store::archive::ArchiveItem::Record { id, standing, .. } = item
                && id == "v1-num"
            {
                orig_v1_standing = standing;
            }
            Ok(())
        })
        .expect("export orig");
    drop(snap_orig);
    let mut v1_st = orig_v1_standing.expect("orig standing");
    if let serde_json::Value::Object(ref mut map) = v1_st {
        map.remove("laneWordingHash");
        map.remove("laneMatchDigest");
    }
    assert_eq!(v1_st["kindStale"], json!(false));

    // Overwrite `v1-num` with numeric title (isolated single-record fixture — no sibling!).
    h.docs
        .put_record(
            "ideas",
            "idea",
            "v1-num",
            json!({ "title": 999, "body": "body", "status": "open" }),
            env,
            Expect::Any,
        )
        .expect("overwrite v1-num with numeric title");

    // Produce the exact schema-v1 backup item shape: `v1-num` alone carrying `v1_st`
    // (`kindStale: false`, no binding fields).
    let snap_cur = h.admin.snapshot().expect("snap cur");
    let mut v1_items = Vec::new();
    snap_cur
        .export(&mut |mut item| {
            if let umbel_store::archive::ArchiveItem::Record {
                ref id,
                ref mut standing,
                ..
            } = item
                && id == "v1-num"
            {
                *standing = Some(v1_st.clone());
            }
            v1_items.push(item);
            Ok(())
        })
        .expect("export v1 shape");
    drop(snap_cur);

    // 1. Direct restore into PostgreSQL must NOT abort on numeric title, must independently keep
    //    kind Stale (refusing reads with LaneStale), and preserve `v1-num`'s body & decisions.
    let (_pg_ctx, pg_docs, _pg_mem, pg_admin) =
        h.open_second_space("reg-r6-v1dir-pg", "reg-r6-v1dir");
    let mut pg_iter = v1_items.clone().into_iter().map(Ok);
    pg_admin
        .import(&mut pg_iter)
        .expect("PG direct v1 restore must succeed with numeric title");
    assert_eq!(
        pg_docs.lane_state("ideas", &decl).expect("pg state"),
        LaneState::Stale,
        "PG must independently stay Stale for single numeric-title v1 record (R6 #1)"
    );
    assert!(matches!(
        pg_docs.read_record("ideas", &decl, "v1-num", &view, &reader),
        Err(StoreError::LaneStale)
    ));
    let pg_rep = pg_docs
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("pg reindex");
    assert_eq!(pg_rep.unindexed, 1);
    assert_eq!(
        pg_docs.lane_state("ideas", &decl).expect("pg ready"),
        LaneState::Ready
    );
    let pg_raw_num = pg_docs
        .get_record("ideas", "idea", "v1-num", &reader)
        .expect("pg get v1-num")
        .expect("v1-num body preserved");
    assert_eq!(pg_raw_num.body["title"], json!(999));
    let pg_snap = pg_admin.snapshot().expect("pg snap");
    let mut pg_num_decs = 0usize;
    pg_snap
        .export(&mut |item| {
            if let umbel_store::archive::ArchiveItem::Record {
                id,
                standing: Some(st),
                ..
            } = item
                && id == "v1-num"
            {
                pg_num_decs = st["decisions"].as_array().map_or(0, Vec::len);
            }
            Ok(())
        })
        .expect("pg export");
    drop(pg_snap);
    assert_eq!(
        pg_num_decs, 1,
        "PG must preserve v1-num decision history (R6 #1)"
    );

    // 2. Direct restore into Embedded must behave identically!
    let emb_dir = tempfile::tempdir().expect("emb dir");
    let emb = umbel_store_embedded::EmbeddedBackend::new(
        emb_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    )
    .open_space_concrete("reg-r6-v1dir")
    .expect("open emb");
    let mut emb_iter = v1_items.into_iter().map(Ok);
    emb.admin
        .import(&mut emb_iter)
        .expect("Embedded direct v1 restore must succeed with numeric title");
    assert_eq!(
        emb.sqlite.lane_state("ideas", &decl).expect("emb state"),
        LaneState::Stale,
        "Embedded must independently stay Stale for single numeric-title v1 record (R6 #1)"
    );
    assert!(matches!(
        emb.sqlite
            .read_record("ideas", &decl, "v1-num", &view, &reader),
        Err(StoreError::LaneStale)
    ));
    let emb_rep = emb
        .sqlite
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("emb reindex");
    assert_eq!(emb_rep.unindexed, 1);
    assert_eq!(
        emb.sqlite.lane_state("ideas", &decl).expect("emb ready"),
        LaneState::Ready
    );
    let emb_raw_num = emb
        .sqlite
        .get_record("ideas", "idea", "v1-num", &reader)
        .expect("emb get v1-num")
        .expect("v1-num body preserved");
    assert_eq!(emb_raw_num.body["title"], json!(999));
    let emb_snap = emb.admin.snapshot().expect("emb snap");
    let mut emb_num_decs = 0usize;
    emb_snap
        .export(&mut |item| {
            if let umbel_store::archive::ArchiveItem::Record {
                id,
                standing: Some(st),
                ..
            } = item
                && id == "v1-num"
            {
                emb_num_decs = st["decisions"].as_array().map_or(0, Vec::len);
            }
            Ok(())
        })
        .expect("emb export");
    drop(emb_snap);
    assert_eq!(
        emb_num_decs, 1,
        "Embedded must preserve v1-num decision history (R6 #1)"
    );

    // 3. Isolated R6 Blocker #2 check: one CLEAN indexable record with explicit bindings +
    //    `kindStale: false` alongside one plain sibling with `standing: None` must STILL stay
    //    `Stale` on both PG and Embedded until reindex makes the plain sibling readable!
    let (_s2_ctx, s2_docs, _s2_mem, s2_admin) = h.open_second_space("reg-r6-sib-src", "reg-r6-sib");
    let env2 = env_for(
        "reg-r6-sib",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );
    s2_docs
        .put_declared_record(
            "ideas",
            &decl,
            "s-decl",
            json!({ "title": "declared record", "body": "body", "status": "open" }),
            env2.clone(),
            Expect::Absent,
            LaneWrite::default(),
            &reader,
        )
        .expect("put s-decl");
    s2_docs
        .put_record(
            "ideas",
            "idea",
            "s-plain",
            json!({ "title": "plain sibling only", "body": "body", "status": "open" }),
            env2,
            Expect::Absent,
        )
        .expect("put s-plain");
    let s2_snap = s2_admin.snapshot().expect("s2 snap");
    let mut sib_items = Vec::new();
    s2_snap
        .export(&mut |mut item| {
            if let umbel_store::archive::ArchiveItem::Record {
                ref id,
                ref mut standing,
                ..
            } = item
            {
                if id == "s-decl"
                    && let Some(serde_json::Value::Object(map)) = standing.as_mut()
                {
                    map.insert("kindStale".to_owned(), json!(false));
                } else if id == "s-plain" {
                    *standing = None;
                }
            }
            sib_items.push(item);
            Ok(())
        })
        .expect("export sib");
    drop(s2_snap);

    let (_pg_s2_ctx, pg_s2_docs, _pg_s2_mem, pg_s2_admin) =
        h.open_second_space("reg-r6-sib-pg", "reg-r6-sib");
    let mut pg_s2_iter = sib_items.clone().into_iter().map(Ok);
    pg_s2_admin.import(&mut pg_s2_iter).expect("pg s2 import");
    assert_eq!(
        pg_s2_docs.lane_state("ideas", &decl).expect("pg s2 stale"),
        LaneState::Stale,
        "PG must mark kind Stale when a plain sibling lacks standing (R6 Blocker #2)"
    );
    assert!(matches!(
        pg_s2_docs.read_record("ideas", &decl, "s-plain", &view, &reader),
        Err(StoreError::LaneStale)
    ));
    pg_s2_docs
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("pg s2 reindex");
    assert!(
        pg_s2_docs
            .read_record("ideas", &decl, "s-plain", &view, &reader)
            .expect("pg s2 read")
            .is_some()
    );

    let emb_s2_dir = tempfile::tempdir().expect("emb s2 dir");
    let emb_s2 = umbel_store_embedded::EmbeddedBackend::new(
        emb_s2_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    )
    .open_space_concrete("reg-r6-sib")
    .expect("open emb s2");
    let mut emb_s2_iter = sib_items.into_iter().map(Ok);
    emb_s2
        .admin
        .import(&mut emb_s2_iter)
        .expect("emb s2 import");
    assert_eq!(
        emb_s2
            .sqlite
            .lane_state("ideas", &decl)
            .expect("emb s2 stale"),
        LaneState::Stale,
        "Embedded must mark kind Stale when a plain sibling lacks standing (R6 Blocker #2)"
    );
    assert!(matches!(
        emb_s2
            .sqlite
            .read_record("ideas", &decl, "s-plain", &view, &reader),
        Err(StoreError::LaneStale)
    ));
    emb_s2
        .sqlite
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("emb s2 reindex");
    assert!(
        emb_s2
            .sqlite
            .read_record("ideas", &decl, "s-plain", &view, &reader)
            .expect("emb s2 read")
            .is_some()
    );

    // 4. R7 Blocker: an `unindexed: true, kindStale: false` record whose body was later edited
    //    on v1 to become indexable (numeric title -> string title) MUST promote the kind to
    //    `Stale` on direct restore (refusing reads with LaneStale) so `reindex_records` indexes
    //    it, while a body that STILL fails extraction remains `Ready`!
    let (_s3_ctx, s3_docs, _s3_mem, s3_admin) =
        h.open_second_space("reg-r7-unidx-src", "reg-r7-unidx");
    let env3 = env_for(
        "reg-r7-unidx",
        &["space"],
        "human:ada",
        "2026-11-30T10:00:00.000Z",
    );
    s3_docs
        .put_record(
            "ideas",
            "idea",
            "u-1",
            json!({ "title": 999, "body": "body", "status": "open" }),
            env3.clone(),
            Expect::Absent,
        )
        .expect("put invalid u-1");
    s3_docs
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("reindex invalid u-1");
    let s3_unidx_snap = s3_admin.snapshot().expect("s3 unidx snap");
    let mut unidx_ready_standing = None;
    s3_unidx_snap
        .export(&mut |item| {
            if let umbel_store::archive::ArchiveItem::Record { id, standing, .. } = item
                && id == "u-1"
            {
                unidx_ready_standing = standing;
            }
            Ok(())
        })
        .expect("export u-1 unindexed");
    drop(s3_unidx_snap);
    let unidx_st = unidx_ready_standing.expect("unindexed standing");
    assert_eq!(unidx_st["unindexed"], json!(true));
    assert_eq!(unidx_st["kindStale"], json!(false));

    // Simulate v1 editing `u-1` to a valid string title while keeping `unindexed: true,
    // kindStale: false` untouched.
    s3_docs
        .put_record(
            "ideas",
            "idea",
            "u-1",
            json!({ "title": "now indexable title", "body": "body", "status": "open" }),
            env3,
            Expect::Any,
        )
        .expect("edit u-1 to valid title");
    let s3_edited_snap = s3_admin.snapshot().expect("s3 edited snap");
    let mut edited_unidx_items = Vec::new();
    s3_edited_snap
        .export(&mut |mut item| {
            if let umbel_store::archive::ArchiveItem::Record {
                ref id,
                ref mut standing,
                ..
            } = item
                && id == "u-1"
            {
                *standing = Some(unidx_st.clone());
            }
            edited_unidx_items.push(item);
            Ok(())
        })
        .expect("export edited unidx");
    drop(s3_edited_snap);

    let (_pg_s3_ctx, pg_s3_docs, _pg_s3_mem, pg_s3_admin) =
        h.open_second_space("reg-r7-unidx-pg", "reg-r7-unidx");
    let mut pg_s3_iter = edited_unidx_items.clone().into_iter().map(Ok);
    pg_s3_admin.import(&mut pg_s3_iter).expect("pg s3 import");
    assert_eq!(
        pg_s3_docs.lane_state("ideas", &decl).expect("pg s3 stale"),
        LaneState::Stale,
        "PG must promote unindexed:true record to Stale when body now extracts cleanly (R7 Blocker)"
    );
    assert!(matches!(
        pg_s3_docs.read_record("ideas", &decl, "u-1", &view, &reader),
        Err(StoreError::LaneStale)
    ));
    pg_s3_docs
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("pg s3 reindex");
    let pg_u1 = pg_s3_docs
        .read_record("ideas", &decl, "u-1", &view, &reader)
        .expect("pg s3 read")
        .expect("u-1 readable after reindex on PG");
    assert_eq!(pg_u1.record.body["title"], json!("now indexable title"));

    let emb_s3_dir = tempfile::tempdir().expect("emb s3 dir");
    let emb_s3 = umbel_store_embedded::EmbeddedBackend::new(
        emb_s3_dir.path(),
        umbel_store_embedded::StoreOptions::default(),
    )
    .open_space_concrete("reg-r7-unidx")
    .expect("open emb s3");
    let mut emb_s3_iter = edited_unidx_items.into_iter().map(Ok);
    emb_s3
        .admin
        .import(&mut emb_s3_iter)
        .expect("emb s3 import");
    assert_eq!(
        emb_s3
            .sqlite
            .lane_state("ideas", &decl)
            .expect("emb s3 stale"),
        LaneState::Stale,
        "Embedded must promote unindexed:true record to Stale when body now extracts cleanly (R7 Blocker)"
    );
    assert!(matches!(
        emb_s3
            .sqlite
            .read_record("ideas", &decl, "u-1", &view, &reader),
        Err(StoreError::LaneStale)
    ));
    emb_s3
        .sqlite
        .reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("emb s3 reindex");
    let emb_u1 = emb_s3
        .sqlite
        .read_record("ideas", &decl, "u-1", &view, &reader)
        .expect("emb s3 read")
        .expect("u-1 readable after reindex on Embedded");
    assert_eq!(emb_u1.record.body["title"], json!("now indexable title"));
}
