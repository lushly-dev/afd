//! Cross-backend behavior and edge-case fixture for memory ranking, receipt JSON round-trips,
//! and stored format rules across `umbel-store-embedded` and `umbel-store-postgres` (#4540, D245).
//!
//! Also compares list windows, scope, tied cursors and purge cutoffs on both stores.
//!
//! Pins the pure memory rules shared in `umbel_store::memory`:
//! - BM25 scoring with FTS5 parameters (`k1 = 1.2`, `b = 0.75`, column weights `[3.0, 2.0, 1.0]`,
//!   IDF floor `1e-6`), column weights (`subject > tags > text`), length normalization, multi-word
//!   phrases, short and `> 6`-char prefixes, field scoping, stemming, and reader-scoped IDF (D125);
//! - recall tie-breaking order: rounded BM25 (4 decimal places) desc, `Authority::tier()` asc,
//!   `recorded_at` desc, record `id` asc;
//! - receipt JSON round-trips through idempotency replay (mixed created/observed entries, renewed
//!   `expires_at`, non-empty `superseded`, `from_rev`/`to_rev`, and `(owner, authority, key)` scope);
//! - stored format round-trips for body JSON (Unicode/JSON characters, tags, content hash),
//!   version sealed envelope split/merge (both all-null and fully populated sealed fields plus
//!   invalidation notes), `Sensitivity`, `MemoryFlag`, `InvalidationReason`, `MemoryChangeKind`,
//!   `Renew` expiry cap, and `Quota` refusals (`StoredRecords`, `WritesPerHour`).

use umbel_store::conformance::samples;
use umbel_store::memory::{
    AsOf, Confirm, DAY_MS, EntryState, Forget, ForgetSelector, HOUR_MS, Invalidate,
    InvalidationReason, MemoryBatch, MemoryChangeKind, MemoryList, MemoryOrder, MemoryQuery,
    MemoryReceipt, MemoryStore, MemoryWrite, Millis, Quota, QuotaLimit, ReadFlags, RecallHit,
    RecallPage, RecallQuery, Renew, Retention, Sweep, memory_content_hash,
};
use umbel_store::{
    Assurance, Authority, ByAt, DerivedFrom, MemoryClass, MemoryFlag, Origin, ReaderFilter,
    ScopeQuery, Sensitivity, Source, StoreError,
};
use umbel_store_embedded::{SqliteMemoryStore, StoreOptions};
use umbel_store_postgres::PgMemoryStore;

use crate::pair::PgTestEnv;

const T0: Millis = 1_760_000_000_000;
const OWNER: &str = "human:ada";
const OTHER_OWNER: &str = "human:bo";

fn reader(tokens: &[&str]) -> ReaderFilter {
    ReaderFilter::tokens(tokens.iter().copied()).expect("reader")
}

struct BothMemory {
    _dir: tempfile::TempDir,
    space_id: String,
    embedded: SqliteMemoryStore,
    pg: PgMemoryStore,
}

impl BothMemory {
    fn open(pg_env: &PgTestEnv, space_id: &str) -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        let embedded = SqliteMemoryStore::open(
            &dir.path().join("embedded"),
            space_id,
            StoreOptions::default(),
        )
        .expect("open embedded memory");
        let ctx = pg_env.provision_space(space_id, &dir.path().join("pg-cache"));
        let pg = PgMemoryStore::new(ctx);
        Self {
            _dir: dir,
            space_id: space_id.to_owned(),
            embedded,
            pg,
        }
    }

    fn make_entry(
        &self,
        n: u64,
        owner: &str,
        access: &[&str],
        subject: &str,
        text: &str,
    ) -> MemoryWrite {
        let mut e = samples::memory_entry(n, owner, access, subject, text);
        e.scope.space = self.space_id.clone();
        e.envelope.space = self.space_id.clone();
        e.valid_from = T0;
        e.expires_at = T0 + 180 * DAY_MS;
        samples::agree(&mut e);
        e
    }

    fn write_both(&self, batch: MemoryBatch) -> MemoryReceipt {
        let emb = self
            .embedded
            .write(batch.clone())
            .expect("embedded memory write");
        let pg = self.pg.write(batch).expect("pg memory write");
        assert_eq!(emb, pg, "memory write receipts must match across backends");
        emb
    }

    fn recall_both(&self, query_text: &str, at: Millis, rdr: &ReaderFilter) -> RecallPage {
        let q = RecallQuery {
            query: MemoryQuery::parse(query_text).expect("parse query"),
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            push: None,
            as_of: AsOf::at(at),
            flags: ReadFlags {
                include_flagged: true,
                include_expired: false,
                now: at,
            },
            limit: 50,
        };
        let emb = self.embedded.recall(&q, rdr).expect("embedded recall");
        let pg = self.pg.recall(&q, rdr).expect("pg recall");
        assert_eq!(
            emb.unreadable, pg.unreadable,
            "recall unreadable count must match for query `{query_text}`"
        );
        let emb_summary = hit_summary(&emb.hits);
        let pg_summary = hit_summary(&pg.hits);
        assert_eq!(
            emb_summary, pg_summary,
            "recall order/snippets must match across backends for query `{query_text}`"
        );
        emb
    }
}

fn hit_summary(hits: &[RecallHit]) -> Vec<(u32, String, u32, String)> {
    hits.iter()
        .map(|h| {
            (
                h.rank,
                h.record.id.clone(),
                h.record.record_version,
                h.snippet.clone(),
            )
        })
        .collect()
}

fn plain_batch(at: Millis, entries: Vec<MemoryWrite>) -> MemoryBatch {
    MemoryBatch {
        idempotency: None,
        capture_key: None,
        at,
        quota: Quota::unlimited(),
        retention: Retention::default(),
        entries,
    }
}

#[test]
fn memory_bm25_column_weights_phrases_prefixes_and_reader_scoped_idf() {
    let pg_env = PgTestEnv::start();
    let both = BothMemory::open(&pg_env, "mem-rank");
    let rdr = reader(&["space"]);

    // Equal-length records putting "quartz" in subject (weight 3), tags (weight 2), or body (1).
    let mut in_subject = both.make_entry(1, OWNER, &["space"], "quartz alpha", "beta gamma");
    in_subject.tags = vec!["delta".to_owned()];
    let mut in_tags = both.make_entry(2, OWNER, &["space"], "alpha beta", "gamma delta");
    in_tags.tags = vec!["quartz".to_owned()];
    let mut in_body = both.make_entry(3, OWNER, &["space"], "alpha beta", "quartz delta");
    in_body.tags = vec!["gamma".to_owned()];

    // Shorter vs longer body with same single occurrence of "amber" in text.
    let short_amber = both.make_entry(4, OWNER, &["space"], "note", "amber");
    let long_amber = both.make_entry(
        5,
        OWNER,
        &["space"],
        "note",
        "amber one two three four five six seven eight nine ten eleven twelve",
    );

    // Rare vs common term in an OR query, plus multi-word phrase, stemming, and >6-char prefix.
    let rare_hit = both.make_entry(
        6,
        OWNER,
        &["space"],
        "deployment",
        "cobalt rollback plan for cluster",
    );
    let common_hit = both.make_entry(
        7,
        OWNER,
        &["space"],
        "deployment",
        "obsidian rollbacks and obsidian rollback guide",
    );
    let common_filler_a = both.make_entry(8, OWNER, &["space"], "notes", "obsidian one");
    let common_filler_b = both.make_entry(9, OWNER, &["space"], "notes", "obsidian two");
    let common_filler_c = both.make_entry(10, OWNER, &["space"], "notes", "obsidian three");
    // Shares the 6-char indexed prefix "rollba" with "rollback*", testing host-side rejection.
    let prefix_distractor = both.make_entry(17, OWNER, &["space"], "errors", "rollbar alert");

    // Unreadable records holding "cobalt" owned by another reader (must NOT alter `space`'s IDF).
    for i in 11..=16 {
        let hidden = both.make_entry(
            i,
            OTHER_OWNER,
            &["principal:human:bo"],
            "hidden",
            "cobalt secret record",
        );
        both.write_both(plain_batch(T0 + 1_000, vec![hidden]));
    }

    both.write_both(plain_batch(
        T0 + 2_000,
        vec![
            in_body,
            in_tags,
            in_subject,
            long_amber,
            short_amber,
            common_hit,
            rare_hit,
            common_filler_a,
            common_filler_b,
            common_filler_c,
            prefix_distractor,
        ],
    ));

    let at = T0 + 5_000;

    // 1. Column weights: subject (1) > tags (2) > body (3).
    let weights = both.recall_both("quartz", at, &rdr);
    let ids: Vec<&str> = weights.hits.iter().map(|h| h.record.id.as_str()).collect();
    assert_eq!(
        ids,
        vec![
            samples::memory_id(1),
            samples::memory_id(2),
            samples::memory_id(3),
        ]
    );

    // 2. Length normalization: shorter record (4) outranks longer record (5).
    let lengths = both.recall_both("amber", at, &rdr);
    let ids: Vec<&str> = lengths.hits.iter().map(|h| h.record.id.as_str()).collect();
    assert_eq!(ids, vec![samples::memory_id(4), samples::memory_id(5)]);

    // 3. Reader-scoped IDF: for `space`, "cobalt" appears in 1 readable record while "obsidian"
    //    appears in 4, so record 6 outranks record 7 even though 6 hidden records hold "cobalt".
    let idf_page = both.recall_both("cobalt obsidian", at, &rdr);
    assert_eq!(idf_page.hits[0].record.id, samples::memory_id(6));

    // 4. Multi-word phrase, stemming, >6-char prefix, field scoping, and exclusion.
    let phrase_page = both.recall_both("\"rollback plan\"", at, &rdr);
    assert_eq!(phrase_page.hits.len(), 1);
    assert_eq!(phrase_page.hits[0].record.id, samples::memory_id(6));

    // Short (<=6-char, SQL-only on PG) prefix matches records 6, 7, and distractor 17.
    let short_prefix = both.recall_both("roll*", at, &rdr);
    assert_eq!(short_prefix.hits.len(), 3);
    assert!(
        short_prefix
            .hits
            .iter()
            .any(|h| h.record.id == samples::memory_id(17)),
        "short prefix `roll*` must include the `rollbar` distractor on both backends"
    );

    // Long (>6-char, host-confirmed on PG) prefix must reject `rollbar` (shares 6-char "rollba").
    let long_prefix = both.recall_both("rollback*", at, &rdr);
    assert_eq!(long_prefix.hits.len(), 2);
    assert!(
        long_prefix
            .hits
            .iter()
            .all(|h| h.record.id != samples::memory_id(17)),
        "long prefix `rollback*` must reject `rollbar` distractor on both backends"
    );

    let field_tags = both.recall_both("tags:quartz", at, &rdr);
    assert_eq!(field_tags.hits.len(), 1);
    assert_eq!(field_tags.hits[0].record.id, samples::memory_id(2));

    let excl = both.recall_both("obsidian -guide", at, &rdr);
    assert!(
        excl.hits
            .iter()
            .all(|h| h.record.id != samples::memory_id(7)),
        "excluded term must filter out record 7 on both backends"
    );
}

#[test]
fn memory_recall_tie_breakers_follow_tier_recency_and_id() {
    let pg_env = PgTestEnv::start();
    let both = BothMemory::open(&pg_env, "mem-ties");
    let rdr = reader(&["space"]);

    // Build records with identical BM25 score (same column lengths, same single occurrence of
    // "verbena" in body, distinct non-matching fillers so content hashes differ).
    // Tier order: Person (0) < Tool (1) < Agent (2) < Import (3) < Transcript (4).
    let authorities = [
        (
            1u64,
            Authority::Transcript,
            Origin::AgentInferred,
            T0 + 9_000,
        ),
        (2u64, Authority::Import, Origin::DocumentDerived, T0 + 8_000),
        (3u64, Authority::Agent, Origin::AgentInferred, T0 + 7_000),
        (4u64, Authority::Tool, Origin::AgentInferred, T0 + 6_000),
        (5u64, Authority::Person, Origin::UserStated, T0 + 5_000),
    ];
    for (n, auth, origin, at) in authorities {
        let mut e = both.make_entry(n, OWNER, &["space"], "topic", &format!("verbena f{n}"));
        samples::set_authority(&mut e, auth);
        e.envelope.origin = origin;
        samples::agree(&mut e);
        both.write_both(plain_batch(at, vec![e]));
    }

    // Same score AND same authority (Agent), different recorded_at: newer (7) before older (6).
    let older_agent = both.make_entry(6, OWNER, &["space"], "topic", "saffron older");
    let newer_agent = both.make_entry(7, OWNER, &["space"], "topic", "saffron newer");
    both.write_both(plain_batch(T0 + 10_000, vec![older_agent]));
    both.write_both(plain_batch(T0 + 20_000, vec![newer_agent]));

    // Same score, same authority (Agent), AND same recorded_at: id ascending (20 before 21).
    let id_high = both.make_entry(21, OWNER, &["space"], "topic", "cardamom bbb");
    let id_low = both.make_entry(20, OWNER, &["space"], "topic", "cardamom aaa");
    // Insert higher id first in the same batch to verify sort does not depend on insert order.
    both.write_both(plain_batch(T0 + 30_000, vec![id_high, id_low]));

    let at = T0 + 40_000;

    // 1. Authority tier breaks score ties even when lower-tier records are newer.
    let by_tier = both.recall_both("verbena", at, &rdr);
    let tier_ids: Vec<&str> = by_tier.hits.iter().map(|h| h.record.id.as_str()).collect();
    assert_eq!(
        tier_ids,
        vec![
            samples::memory_id(5), // Person (tier 0)
            samples::memory_id(4), // Tool (tier 1)
            samples::memory_id(3), // Agent (tier 2)
            samples::memory_id(2), // Import (tier 3)
            samples::memory_id(1), // Transcript (tier 4)
        ]
    );

    // 2. recorded_at desc breaks (score, authority) ties.
    let by_recency = both.recall_both("saffron", at, &rdr);
    let recency_ids: Vec<&str> = by_recency
        .hits
        .iter()
        .map(|h| h.record.id.as_str())
        .collect();
    assert_eq!(
        recency_ids,
        vec![samples::memory_id(7), samples::memory_id(6)]
    );

    // 3. id asc breaks (score, authority, recorded_at) ties.
    let by_id = both.recall_both("cardamom", at, &rdr);
    let id_order: Vec<&str> = by_id.hits.iter().map(|h| h.record.id.as_str()).collect();
    assert_eq!(
        id_order,
        vec![samples::memory_id(20), samples::memory_id(21)]
    );

    // 4. Four-decimal rounding tie under IDF floor: every readable record in a fresh space holds
    //    "commonword" once, so IDF hits the 1e-6 floor and both records round to 0 at 4 decimal
    //    places despite different lengths (unrounded score favors the shorter Agent record,
    //    while rounded tie-breaking favors the higher-authority Person record).
    let floored = BothMemory::open(&pg_env, "mem-floor-tie");
    let shorter_agent = floored.make_entry(30, OWNER, &["space"], "s", "commonword");
    let mut longer_person = floored.make_entry(
        31,
        OWNER,
        &["space"],
        "s",
        "commonword filler one two three four five six seven eight nine ten",
    );
    samples::set_authority(&mut longer_person, Authority::Person);
    longer_person.envelope.origin = Origin::UserStated;
    samples::agree(&mut longer_person);
    floored.write_both(plain_batch(T0 + 1_000, vec![shorter_agent]));
    floored.write_both(plain_batch(T0 + 1_000, vec![longer_person]));
    let floor_page = floored.recall_both("commonword", T0 + 2_000, &rdr);
    let floor_ids: Vec<&str> = floor_page
        .hits
        .iter()
        .map(|h| h.record.id.as_str())
        .collect();
    assert_eq!(
        floor_ids,
        vec![samples::memory_id(31), samples::memory_id(30)]
    );
}

#[test]
fn memory_receipt_json_round_trip_and_stored_formats_match() {
    let pg_env = PgTestEnv::start();
    let both = BothMemory::open(&pg_env, "mem-formats");
    let rdr = reader(&["space"]);

    // Seed two initial records: one to observe (and renew) and one to supersede.
    let mut observable = both.make_entry(1, OWNER, &["space"], "watch", "same body text");
    observable.expires_at = T0 + 10 * DAY_MS;
    samples::agree(&mut observable);

    let to_supersede = both.make_entry(2, OWNER, &["space"], "old fact", "will be replaced");

    let seed_receipt = both.write_both(plain_batch(T0 + 1_000, vec![observable, to_supersede]));
    assert_eq!(seed_receipt.entries.len(), 2);
    assert!(!seed_receipt.replayed);

    // Write a batch with idempotency key that mixes:
    // - Entry 1: Observed with renewal (capped by max_ttl_ms = 20 days from T0 + 1_000);
    // - Entry 2: Created superseding record 2, with populated sealed envelope fields and Unicode.
    let mut re_observe = both.make_entry(99, OWNER, &["space"], "watch", "same body text");
    re_observe.scope.session = Some("sess-2".to_owned());
    re_observe.renew = Some(Renew {
        ttl_ms: 30 * DAY_MS,
        max_ttl_ms: 20 * DAY_MS,
    });
    samples::agree(&mut re_observe);

    let mut replacement = both.make_entry(
        3,
        OWNER,
        &["space"],
        "naïve café — \"quotes\" & \\slashes\\",
        "updated body with café and 日本語",
    );
    replacement.class = MemoryClass::Procedural;
    replacement.sensitivity = Sensitivity::Confidential;
    replacement.tags = vec!["alpha-tag".to_owned(), "beta-tag".to_owned()];
    replacement.flags = vec![MemoryFlag::HiddenText, MemoryFlag::InstructionLike];
    replacement.supersedes = vec![samples::memory_id(2)];
    replacement.envelope.sources = Some(vec![Source {
        resource: "doc:spec-1".to_owned(),
        id: Some("sec-4".to_owned()),
        title: Some("Spec".to_owned()),
        author: None,
        last_modified: None,
    }]);
    replacement.envelope.derived_from = Some(vec![DerivedFrom {
        kind: "memory".to_owned(),
        id: samples::memory_id(2),
        content_hash: format!("sha256:{}", "a".repeat(64)),
    }]);
    replacement.envelope.constraints = Some(vec!["no-pii".to_owned()]);
    replacement.envelope.generated = Some(ByAt {
        by: "agent:writer".to_owned(),
        at: "2026-12-14T10:00:00.000Z".to_owned(),
    });
    replacement.envelope.content_hash = Some(
        memory_content_hash(&replacement.subject, &replacement.text)
            .as_str()
            .to_owned(),
    );
    samples::agree(&mut replacement);

    let idem_batch = MemoryBatch {
        idempotency: Some("idem-roundtrip-1".to_owned()),
        capture_key: None,
        at: T0 + 5 * DAY_MS,
        quota: Quota::unlimited(),
        retention: Retention::default(),
        entries: vec![re_observe, replacement],
    };

    let first = both.write_both(idem_batch.clone());
    assert!(!first.replayed);
    assert_eq!(first.entries.len(), 2);
    assert_eq!(first.entries[0].id, samples::memory_id(1));
    assert_eq!(first.entries[0].state, EntryState::Observed);
    assert_eq!(first.entries[0].expires_at, (T0 + 1_000) + 20 * DAY_MS);
    assert_eq!(first.entries[1].id, samples::memory_id(3));
    assert_eq!(first.entries[1].state, EntryState::Created);
    assert_eq!(first.superseded, vec![samples::memory_id(2)]);
    assert!(first.from_rev.is_some() && first.to_rev.is_some());

    // Replay the exact same idempotency key: stored receipt JSON must round-trip identically on
    // both backends with `replayed == true` and all fields preserved.
    let replay = both.write_both(idem_batch);
    assert!(replay.replayed);
    assert_eq!(replay.entries, first.entries);
    assert_eq!(replay.superseded, first.superseded);
    assert_eq!(replay.from_rev, first.from_rev);
    assert_eq!(replay.to_rev, first.to_rev);
    assert_eq!(replay.refused, None);

    // Same idempotency key under a different authority (Person vs Agent) must NOT replay.
    let mut person_entry = both.make_entry(4, OWNER, &["space"], "distinct auth", "person body");
    person_entry.class = MemoryClass::Episodic;
    person_entry.sensitivity = Sensitivity::Restricted;
    samples::set_authority(&mut person_entry, Authority::Person);
    person_entry.envelope.origin = Origin::UserStated;
    samples::agree(&mut person_entry);
    let diff_auth_batch = MemoryBatch {
        idempotency: Some("idem-roundtrip-1".to_owned()),
        capture_key: None,
        at: T0 + 5 * DAY_MS + 1_000,
        quota: Quota::unlimited(),
        retention: Retention::default(),
        entries: vec![person_entry],
    };
    let diff_auth = both.write_both(diff_auth_batch);
    assert!(!diff_auth.replayed);
    assert_eq!(diff_auth.entries[0].id, samples::memory_id(4));

    // Also test a record with Public sensitivity and all-null sealed envelope fields (clear-only
    // version path), plus all four InvalidationReason variants (with and without notes), confirm,
    // forget, and sweep so every stored format enum & round-trip path is verified on both backends.
    let mut clear_only = both.make_entry(5, OWNER, &["space"], "clear env", "plain text");
    clear_only.sensitivity = Sensitivity::Public;
    clear_only.envelope.sources = None;
    clear_only.envelope.derived_from = None;
    clear_only.envelope.constraints = None;
    clear_only.envelope.generated = None;
    clear_only.envelope.content_hash = None;
    samples::agree(&mut clear_only);

    let inv_wrong = both.make_entry(6, OWNER, &["space"], "inv wrong", "wrong body");
    let inv_outdated = both.make_entry(7, OWNER, &["space"], "inv outdated", "outdated body");
    let inv_dup = both.make_entry(8, OWNER, &["space"], "inv dup", "dup body");
    let mut to_purge = both.make_entry(9, OWNER, &["space"], "short ttl", "expiring soon");
    to_purge.class = MemoryClass::Episodic;
    to_purge.expires_at = T0 + 2_000;
    samples::agree(&mut to_purge);
    let to_forget = both.make_entry(10, OWNER, &["space"], "forget me", "gone soon");

    both.write_both(plain_batch(
        T0 + 6 * DAY_MS,
        vec![
            clear_only,
            inv_wrong,
            inv_outdated,
            inv_dup,
            to_purge,
            to_forget,
        ],
    ));

    // Confirm record 5 (Agent -> Person with Assurance).
    let rec5 = both
        .embedded
        .get(
            &samples::memory_id(5),
            AsOf::at(T0 + 6 * DAY_MS),
            ReadFlags::at(T0 + 6 * DAY_MS),
            &rdr,
        )
        .expect("get rec5")
        .expect("rec5 present");
    let confirm_req = Confirm {
        id: samples::memory_id(5),
        at: T0 + 6 * DAY_MS + 1_000,
        by: OWNER.to_owned(),
        equivalents: Vec::new(),
        content_hash: rec5.content_hash.as_str().to_owned(),
        trace_id: Some("tr-confirm".to_owned()),
        assurance: Some(Assurance::terminal()),
    };
    let emb_conf = both
        .embedded
        .confirm(confirm_req.clone(), &rdr)
        .expect("embedded confirm");
    let pg_conf = both.pg.confirm(confirm_req, &rdr).expect("pg confirm");
    assert_eq!(emb_conf, pg_conf);

    // Invalidate records 6, 7, 8 with Wrong (with note), Outdated (no note), Duplicate (Unicode note).
    // Record 2 already has InvalidationReason::Other from supersede.
    for (n, reason, note) in [
        (6u64, InvalidationReason::Wrong, Some("bad fact".to_owned())),
        (7u64, InvalidationReason::Outdated, None),
        (
            8u64,
            InvalidationReason::Duplicate,
            Some("dup of naïve café".to_owned()),
        ),
    ] {
        let inv = Invalidate {
            id: samples::memory_id(n),
            at: T0 + 6 * DAY_MS + 2_000,
            valid_until: T0 + 6 * DAY_MS + 1_000,
            by: OWNER.to_owned(),
            reason,
            note,
            expect_version: Some(1),
            trace_id: Some(format!("tr-inv-{n}")),
        };
        let emb_inv = both
            .embedded
            .invalidate(inv.clone(), &rdr)
            .expect("embedded invalidate");
        let pg_inv = both.pg.invalidate(inv, &rdr).expect("pg invalidate");
        assert_eq!(emb_inv, pg_inv);
    }

    // Forget record 10 (`MemoryChangeKind::Erased`).
    let forget_req = Forget {
        owner: OWNER.to_owned(),
        equivalents: Vec::new(),
        selector: ForgetSelector::Ids(vec![samples::memory_id(10)]),
        at: T0 + 6 * DAY_MS + 3_000,
        trace_id: Some("tr-forget".to_owned()),
    };
    let emb_f = both
        .embedded
        .forget(forget_req.clone())
        .expect("embedded forget");
    let pg_f = both.pg.forget(forget_req).expect("pg forget");
    assert_eq!(emb_f, pg_f);

    // Sweep past episodic retention (`MemoryChangeKind::Purged` on record 9).
    let sweep_req = Sweep {
        now: T0 + 40 * DAY_MS,
        limit: 10,
        retention: Retention::default(),
    };
    let emb_s = both.embedded.sweep(sweep_req).expect("embedded sweep");
    let pg_s = both.pg.sweep(sweep_req).expect("pg sweep");
    assert_eq!(emb_s, pg_s);
    assert_eq!(emb_s.purged, 1);

    // Compare full `history` (including sealed body, sealed envelope fields, invalidation notes,
    // flags, sensitivity, observations, and confirmation) across both backends for records 1..=8.
    for n in 1..=8 {
        let id = samples::memory_id(n);
        let emb_hist = both.embedded.history(&id, &rdr).expect("embedded history");
        let pg_hist = both.pg.history(&id, &rdr).expect("pg history");
        assert_eq!(
            emb_hist, pg_hist,
            "history must match identically across backends for record {n}"
        );
    }

    // Compare `list` (MemoryMeta) and `changes` (all 6 MemoryChangeKind variants) across both backends.
    let list_q = MemoryList {
        scope: ScopeQuery::default(),
        classes: Vec::new(),
        tags: Vec::new(),
        authorities: Vec::new(),
        push: None,
        as_of: AsOf::at(T0 + 6 * DAY_MS + 5_000),
        flags: ReadFlags {
            include_flagged: true,
            include_expired: true,
            now: T0 + 6 * DAY_MS + 5_000,
        },
        order: MemoryOrder::Recorded,
        after: None,
        limit: 50,
    };
    let emb_list = both.embedded.list(&list_q, &rdr).expect("embedded list");
    let pg_list = both.pg.list(&list_q, &rdr).expect("pg list");
    assert_eq!(emb_list, pg_list, "list pages must match across backends");

    let emb_changes = both
        .embedded
        .changes(0, 100, &rdr, None)
        .expect("embedded changes");
    let pg_changes = both.pg.changes(0, 100, &rdr, None).expect("pg changes");
    assert_eq!(
        emb_changes, pg_changes,
        "change logs must match across backends"
    );
    for kind in [
        MemoryChangeKind::Created,
        MemoryChangeKind::Observed,
        MemoryChangeKind::Invalidated,
        MemoryChangeKind::Confirmed,
        MemoryChangeKind::Erased,
        MemoryChangeKind::Purged,
    ] {
        assert!(
            emb_changes.iter().any(|c| c.kind == kind),
            "expected change kind {kind:?} in shared history"
        );
    }

    // Quota checks: StoredRecords and WritesPerHour (with exact retry_after_ms).
    let over_records = both.make_entry(50, OWNER, &["space"], "over cap", "body");
    let quota_rec_batch = MemoryBatch {
        idempotency: None,
        capture_key: None,
        at: T0 + 7 * DAY_MS,
        quota: Quota {
            stored_records: 1,
            ..Quota::unlimited()
        },
        retention: Retention::default(),
        entries: vec![over_records],
    };
    let emb_err = both.embedded.write(quota_rec_batch.clone()).unwrap_err();
    let pg_err = both.pg.write(quota_rec_batch).unwrap_err();
    assert_eq!(
        emb_err,
        StoreError::QuotaExceeded {
            limit: QuotaLimit::StoredRecords,
            retry_after_ms: None,
        }
    );
    assert_eq!(emb_err, pg_err);

    // WritesPerHour: write 1 record for a fresh owner at T0 + 7d, then exceed limit=1 at +10_000 ms.
    let rate_owner = "human:rate-test";
    let first_rate = both.make_entry(51, rate_owner, &["space"], "r1", "first write");
    both.write_both(plain_batch(T0 + 7 * DAY_MS, vec![first_rate]));
    let second_rate = both.make_entry(52, rate_owner, &["space"], "r2", "second write");
    let quota_rate_batch = MemoryBatch {
        idempotency: None,
        capture_key: None,
        at: T0 + 7 * DAY_MS + 10_000,
        quota: Quota {
            writes_per_hour: 1,
            ..Quota::unlimited()
        },
        retention: Retention::default(),
        entries: vec![second_rate],
    };
    let emb_rate = both.embedded.write(quota_rate_batch.clone()).unwrap_err();
    let pg_rate = both.pg.write(quota_rate_batch).unwrap_err();
    let expected_retry = u64::try_from(HOUR_MS - 10_000).expect("positive retry");
    assert_eq!(
        emb_rate,
        StoreError::QuotaExceeded {
            limit: QuotaLimit::WritesPerHour,
            retry_after_ms: Some(expected_retry),
        }
    );
    assert_eq!(emb_rate, pg_rate);
}

#[test]
fn memory_selection_windows_projects_pages_and_purge_boundaries() {
    use umbel_store::memory::ProjectMatch;

    let pg_env = PgTestEnv::start();
    let both = BothMemory::open(&pg_env, "mem-selection");
    let rdr = reader(&["space"]);
    let recorded = T0 + 1000;
    let end = T0 + DAY_MS;
    let entries = [(3, Some("blue")), (2, None), (1, Some("red"))]
        .into_iter()
        .map(|(n, project)| {
            let mut entry = both.make_entry(n, OWNER, &["space"], &format!("item {n}"), "note");
            entry.scope.project = project.map(str::to_owned);
            if n == 2 {
                entry.expires_at = end;
            }
            samples::agree(&mut entry);
            entry
        })
        .collect();
    both.write_both(plain_batch(recorded, entries));
    let inv = Invalidate {
        id: samples::memory_id(1),
        at: end,
        valid_until: end - 100,
        by: OWNER.to_owned(),
        reason: InvalidationReason::Outdated,
        note: None,
        expect_version: Some(1),
        trace_id: None,
    };
    assert_eq!(
        both.embedded
            .invalidate(inv.clone(), &rdr)
            .expect("invalidate"),
        both.pg.invalidate(inv, &rdr).expect("invalidate")
    );

    let check = |q: &MemoryList, expected: &[(u64, u32)]| {
        let page = both.embedded.list(q, &rdr).expect("list");
        assert_eq!(page, both.pg.list(q, &rdr).expect("list"));
        assert_eq!(page.unreadable, 0);
        assert_eq!(
            page.items
                .iter()
                .map(|m| (m.id.clone(), m.record_version))
                .collect::<Vec<_>>(),
            expected
                .iter()
                .map(|&(n, v)| (samples::memory_id(n), v))
                .collect::<Vec<_>>()
        );
        page.next
    };
    let mut q = MemoryList {
        scope: ScopeQuery::default(),
        classes: vec![],
        tags: vec![],
        authorities: vec![],
        push: None,
        as_of: AsOf {
            valid: T0,
            recorded: recorded - 1,
        },
        flags: ReadFlags {
            include_flagged: true,
            include_expired: true,
            now: end,
        },
        order: MemoryOrder::Recorded,
        after: None,
        limit: 1,
    };
    assert!(check(&q, &[]).is_none());
    q.as_of.recorded = recorded;
    for n in 1..=3 {
        q.after = check(&q, &[(n, 1)]);
        assert_eq!(q.after.is_some(), n < 3);
    }
    q.limit = 10;
    q.as_of.valid = T0 - 1;
    check(&q, &[]);
    q.scope.project = ProjectMatch::ExactOrUnset("red".into());
    q.as_of = AsOf::at(end - 1);
    check(&q, &[(1, 1), (2, 1)]);
    q.scope.project = ProjectMatch::Exact("red".into());
    q.as_of = AsOf {
        valid: end - 101,
        recorded: end,
    };
    check(&q, &[(1, 2)]);
    q.as_of.valid += 1;
    check(&q, &[]);

    // Expiry and the recording of the invalidation coincide. Neither is due at equality.
    for (offset, purged) in [(0, 0), (1, 2)] {
        let sweep = Sweep {
            now: end + 90 * DAY_MS + offset,
            limit: 10,
            retention: Retention::default(),
        };
        let result = both.embedded.sweep(sweep).expect("sweep");
        assert_eq!(result, both.pg.sweep(sweep).expect("sweep"));
        assert_eq!((result.purged, result.remaining), (purged, 0));
    }
    q.scope = ScopeQuery::default();
    q.as_of = AsOf::at(recorded);
    check(&q, &[(3, 1)]);
}

#[test]
fn write_cleanup_survives_refusal_replay_and_mid_batch_failure() {
    use umbel_store::memory::{EraseDryRun, EraseRequest, WriteRefusal, erase_plan};

    let env = PgTestEnv::start();
    let both = BothMemory::open(&env, "mem-cleanup");
    let rdr = reader(&["space"]);
    let note = |n| both.make_entry(n, OWNER, &["space"], "note", &format!("note {n}"));
    let plan = erase_plan(&[]);
    let request = "x-00000000000000000001";
    for store in [&both.embedded as &dyn MemoryStore, &both.pg] {
        let mut capture = plain_batch(T0, vec![note(1)]);
        capture.capture_key = Some("h:s:w".into());
        store.write(capture.clone()).unwrap();
        store
            .forget(Forget {
                owner: OWNER.into(),
                equivalents: vec![],
                selector: ForgetSelector::Ids(vec![samples::memory_id(1)]),
                at: T0 + 1,
                trace_id: None,
            })
            .unwrap();

        let mut original = plain_batch(T0 + 2, vec![note(2)]);
        original.idempotency = Some("original".into());
        store.write(original.clone()).unwrap();

        // Exercise each outcome once with only an expiry due, then once with
        // only an invalidation due. Neither predicate can mask a missing one.
        let cutoff = |n: u64| T0 + n as i64 * DAY_MS;
        let mut entries = (3..9).map(note).collect::<Vec<_>>();
        for (n, entry) in (3..6).zip(&mut entries) {
            entry.expires_at = cutoff(n);
        }
        store.write(plain_batch(T0 + 3, entries)).unwrap();
        for n in 6..9 {
            let at = cutoff(n);
            store
                .invalidate(
                    Invalidate {
                        id: samples::memory_id(n),
                        at,
                        valid_until: at,
                        by: OWNER.into(),
                        reason: InvalidationReason::Outdated,
                        note: None,
                        expect_version: Some(1),
                        trace_id: None,
                    },
                    &rdr,
                )
                .unwrap();
        }
        for n in 3..9 {
            let now = cutoff(n) + 90 * DAY_MS + 1;
            store
                .erase_request_create(
                    EraseRequest {
                        id: request.into(),
                        target: OWNER.into(),
                        plan: plan.clone(),
                        first: OTHER_OWNER.into(),
                        at: now - 10,
                        expires_at: now,
                    },
                    now - 10,
                )
                .unwrap();
            let head = store.head().unwrap();
            match n {
                3 | 6 => {
                    capture.at = now;
                    capture.entries = vec![note(20)];
                    assert_eq!(
                        store.write(capture.clone()).unwrap().refused,
                        Some(WriteRefusal::Erased)
                    );
                }
                4 | 7 => {
                    original.at = now;
                    assert!(store.write(original.clone()).unwrap().replayed);
                }
                _ => {
                    // The first insert succeeds before the existing id rejects the second.
                    let mut reused = note(2);
                    reused.text = "different".into();
                    let batch = plain_batch(now, vec![note(20), reused]);
                    assert!(matches!(store.write(batch), Err(StoreError::Invalid(_))));
                }
            }
            let changes = store.changes(head, 10, &rdr, None).unwrap();
            assert_eq!(changes.len(), 1);
            assert_eq!(changes[0].kind, MemoryChangeKind::Purged);
            assert_eq!(changes[0].id, samples::memory_id(n));
            assert!(store.history(&changes[0].id, &rdr).unwrap().is_empty());
            // Reading at expiry would perform cleanup itself.
            assert!(store.erase_request(request, now - 1).unwrap().is_none());
            assert!(
                store
                    .history(&samples::memory_id(20), &rdr)
                    .unwrap()
                    .is_empty()
            );
            let keys = store.key_status().unwrap();
            assert_eq!((keys.absent, keys.orphans), (0, 0));
        }

        let now = original.at + 2 * DAY_MS;
        store
            .erase_dry_run_record(EraseDryRun {
                eraser: OTHER_OWNER.into(),
                target: OWNER.into(),
                plan: plan.clone(),
                at: now - 10,
                expires_at: now,
            })
            .unwrap();
        original.at = now;
        assert!(store.write(original.clone()).unwrap().replayed);
        assert!(
            !store
                .erase_dry_run(OTHER_OWNER, OWNER, &plan, now - 1, false)
                .unwrap()
        );

        // Even with no record due, sweep must retire the old receipt.
        let swept = store
            .sweep(Sweep {
                now,
                limit: 10,
                retention: Retention::default(),
            })
            .unwrap();
        assert_eq!((swept.purged, swept.remaining), (0, 0));
        original.entries = vec![note(20)];
        assert!(!store.write(original).unwrap().replayed);
    }
}

#[test]
fn write_cleanup_competing_writers_purge_each_record_once() {
    let env = PgTestEnv::start();
    let both = BothMemory::open(&env, "mem-race");
    let note = |n| both.make_entry(n, OWNER, &["space"], "note", &format!("note {n}"));
    let mut entries = vec![note(1), note(2)];
    for entry in &mut entries {
        entry.expires_at = T0 + DAY_MS;
    }
    both.write_both(plain_batch(T0, entries));
    for store in [&both.embedded as &dyn MemoryStore, &both.pg] {
        let start = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            for n in [3, 4] {
                let start = &start;
                let batch = plain_batch(T0 + 92 * DAY_MS, vec![note(n)]);
                scope.spawn(move || {
                    start.wait();
                    store.write(batch).unwrap();
                });
            }
        });
        let changes = store.changes(2, 10, &reader(&["space"]), None).unwrap();
        assert_eq!(changes.len(), 4);
        let mut purged: Vec<_> = changes
            .into_iter()
            .filter(|c| c.kind == MemoryChangeKind::Purged)
            .map(|c| c.id)
            .collect();
        purged.sort();
        assert_eq!(purged, [samples::memory_id(1), samples::memory_id(2)]);
    }
}
